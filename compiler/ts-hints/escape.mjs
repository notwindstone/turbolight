import ts from "typescript";

// Only own, statically named data properties have an ordered numeric layout.
export function numericField(p, numeric) {
  if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return;
  if (!ts.isIdentifier(p.name) || p.name.text === "__proto__") return;
  const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;
  if (numeric(value)) return value;
}

// Summaries describe uses of an object identity, not of values read from it.
// Calls are conditional on the lexical target. Only a guarded edge can justify
// changing generated code. Unsupported uses keep the original object.
export function analyzeEscapes(source, checker, ir, id, numeric) {
  const functions = new Map(ir.functions.map(f => [f.id, f]));
  const declarations = new Map();
  const references = new Map();
  const literals = [];
  const span = n => [n.getStart(source), n.end];
  const owner = n => ts.findAncestor(n, ts.isFunctionLike);
  const immutable = d => ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) &&
    (d.parent.flags & ts.NodeFlags.Const);
  const symbol = n => ts.isShorthandPropertyAssignment(n.parent)
    ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
  let dynamicScope = false;

  function collect(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionDeclaration(node) && node.name && node.body)
      declarations.set(node, functions.get(id(node)));
    if (ts.isObjectLiteralExpression(node)) literals.push(node);
    if (ts.isIdentifier(node)) {
      if (node.text === "eval") dynamicScope = true;
      const s = symbol(node);
      if (s && (node.parent.name !== node || ts.isShorthandPropertyAssignment(node.parent))) {
        if (!references.has(s)) references.set(s, []);
        references.get(s).push(node);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);

  const all = [];
  function describe(root, fn) {
    const info = {
      reads: new Set(), writes: new Set(), effects: new Set(), edges: [], uses: [],
    };
    all.push(info);
    if (dynamicScope) info.effects.add("dynamic-scope");
    const seen = new Set();
    function binding(name) {
      const key = symbol(name);
      if (!key) return info.effects.add("unknown");
      if (seen.has(key)) return;
      seen.add(key);
      for (const use of references.get(key) ?? []) visit(use);
    }
    function visit(use) {
      const p = use.parent;
      if (owner(use) !== fn) return info.effects.add("capture");
      if (immutable(p) && p.initializer === use) {
        binding(p.name);
        return;
      }
      info.uses.push(use);
      if (ts.isPropertyAccessExpression(p) && p.expression === use) {
        const parent = p.parent;
        const update = ts.isPostfixUnaryExpression(parent) ||
          ts.isPrefixUnaryExpression(parent) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator);
        const assign = ts.isBinaryExpression(parent) && parent.left === p &&
          ts.isAssignmentOperator(parent.operatorToken.kind);
        if (assign || update || ts.isDeleteExpression(parent)) info.writes.add(p.name.text);
        if (!(assign && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
            !ts.isDeleteExpression(parent)) info.reads.add(p.name.text);
        if ((ts.isCallExpression(parent) && parent.expression === p) ||
            (ts.isTaggedTemplateExpression(parent) && parent.tag === p))
          info.effects.add("unknown-receiver");
      } else if (ts.isCallExpression(p) && p.arguments.includes(use)) {
        const decl = ts.isIdentifier(p.expression) && symbol(p.expression)?.valueDeclaration;
        const target = declarations.get(decl);
        // An explicit TypeScript "this" parameter is erased in JS.
        const index = p.arguments.indexOf(use) +
          (target && decl.parameters[0]?.name.getText(source) === "this" ? 1 : 0);
        if (target && index < decl.parameters.length &&
            !p.arguments.some(ts.isSpreadElement) && !decl.parameters[index].dotDotDotToken) {
          info.edges.push({ target, index, call: p });
        } else info.effects.add("unknown-call");
      } else if (ts.isReturnStatement(p)) info.effects.add("return");
      else if (ts.isThrowStatement(p)) info.effects.add("throw");
      else if (ts.isBinaryExpression(p) &&
          [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
            .includes(p.operatorToken.kind)) info.effects.add("identity");
      else if (ts.isBinaryExpression(p) && p.right === use &&
               p.operatorToken.kind === ts.SyntaxKind.EqualsToken) info.effects.add("publish");
      else info.effects.add("unknown");
    }
    if (ts.isParameter(root)) {
      if (ts.isIdentifier(root.name) && !root.dotDotDotToken && !root.initializer)
        binding(root.name);
      else info.effects.add("unknown");
    } else visit(root);
    return info;
  }

  const params = new Map();
  for (const [decl, fn] of declarations) {
    const summaries = decl.parameters.map(p => describe(p, decl));
    // The implicit arguments object can expose every parameter.
    function scan(n) {
      if (ts.isIdentifier(n) && n.text === "arguments")
        for (const summary of summaries) summary.effects.add("arguments");
      ts.forEachChild(n, scan);
    }
    for (const p of decl.parameters) scan(p);
    scan(decl.body);
    params.set(fn, summaries);
  }
  const allocations = literals.map(node => ({ node, fn: owner(node), info: describe(node, owner(node)) }));
  // Propagate effects across direct calls to a fixed point, including cycles.
  const reverse = new Map();
  for (const info of all) {
    for (const edge of info.edges) {
      const callee = params.get(edge.target)[edge.index];
      if (!reverse.has(callee)) reverse.set(callee, []);
      reverse.get(callee).push({ info, call: edge.call });
    }
  }
  const queue = [...all];
  for (const from of queue) {
    for (const { info, call } of reverse.get(from) ?? []) {
      let changed = false;
      for (const kind of ["reads", "writes", "effects"]) {
        for (let value of from[kind]) {
          if (kind === "effects" && value === "return") {
            if (ts.isExpressionStatement(call.parent)) continue;
            if (!ts.isReturnStatement(call.parent)) value = "returned-alias";
          }
          if (!info[kind].has(value)) {
            info[kind].add(value);
            changed = true;
          }
        }
      }
      if (changed) queue.push(info);
    }
  }
  const report = info => ({
    reads: [...info.reads].sort(), writes: [...info.writes].sort(),
    effects: [...info.effects].sort(),
    targets: info.edges.map(({ target, index }) => ({ id: target.id, parameter: index })),
  });
  for (const [fn, summaries] of params) fn.parameters = summaries.map(report);

  const exported = new Set(ir.exports.map(e => e.id));
  // Only parameter reads, literals and arithmetic can run in a leaf.
  function arithmetic(root, indexOf) {
    // Emit a postfix sequence alongside the tagged sibling expression.
    // 0..7 select fields, 8 carries a binary64 constant, 9..12 combine two values.
    const program = [];
    let depth = 0, peak = 0;
    function operand(op, text) {
      program.push(op);
      peak = Math.max(peak, ++depth);
      return text;
    }
    function expression(n) {
      if (!n) return;
      if (ts.isParenthesizedExpression(n)) return expression(n.expression);
      if (ts.isNumericLiteral(n)) {
        const bits = Buffer.alloc(8);
        bits.writeDoubleLE(Number(n.text));
        return operand(bits.toString("hex"), n.getText(source));
      }
      const index = indexOf(n);
      if (index >= 0) return operand(index, "$" + index);
      if (ts.isBinaryExpression(n) && ["+", "-", "*", "/"].includes(n.operatorToken.getText(source))) {
        const left = expression(n.left), right = expression(n.right);
        if (left && right) {
          const op = n.operatorToken.getText(source);
          program.push(9 + "+-*/".indexOf(op));
          --depth;
          return "(" + left + " " + op + " " + right + ")";
        }
      }
    }
    const body = expression(root);
    return { body, peak, program: body && peak <= 6 && program.length <= 128 ? program : undefined };
  }

  function singleReturn(decl) {
    return !decl.asteriskToken && !decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) &&
      decl.body.statements.length === 1 && ts.isReturnStatement(decl.body.statements[0]);
  }

  for (const [decl, fn] of declarations) {
    const params = decl.parameters;
    if (dynamicScope || !exported.has(fn.id) || !singleReturn(decl) ||
        !params.length || params.length > 8 || !params.every(p =>
          ts.isIdentifier(p.name) && p.name.text !== "this" && !p.initializer &&
          !p.dotDotDotToken && !p.questionToken && numeric(p.name))) continue;
    const bindings = params.map(p => symbol(p.name));
    const indexOf = n => ts.isIdentifier(n) ? bindings.indexOf(symbol(n)) : -1;
    const expression = decl.body.statements[0].expression;
    const value = expression && ts.skipParentheses(expression);
    if (value && ts.isObjectLiteralExpression(value)) {
      if (value.properties.length !== 2) continue;
      const initializers = value.properties.map(p => numericField(p, numeric));
      if (initializers.some(v => !v)) continue;
      const fields = value.properties.map(p => p.name.text);
      if (fields[0] === fields[1]) continue;
      // Leave the first value on the expression stack until both results
      // are ready. The second expression can still read every input.
      const [a, b] = initializers.map(v => arithmetic(v, indexOf));
      if (!a.program || !b.program || b.peak + 1 > 6 ||
          a.program.length + b.program.length > 128) continue;
      fn.numericLeaf = { arity: params.length, program: [...a.program, ...b.program],
        result: { fields, span: span(value) } };
    } else {
      const { program } = arithmetic(value, indexOf);
      if (program) fn.numericLeaf = { arity: params.length, program };
    }
  }

  ir.allocations = allocations.map(({ node, fn, info }) => {
    const result = { span: span(node), ...report(info) };
    const skip = reason => ({ ...result, reason });
    if (info.effects.size) return skip([...info.effects].join(","));
    if (info.writes.size) return skip("mutation");
    if (info.edges.length !== 1 || info.uses.length !== 1) return skip("not-single-call");
    const { call, target } = info.edges[0];
    const caller = declarations.get(fn);
    if (!caller || !exported.has(caller.id) || !exported.has(target.id) ||
        caller === target || call.arguments.length !== 1 || call.questionDotToken)
      return skip("unsupported-boundary");
    const decl = symbol(call.expression).valueDeclaration;
    if (decl.parameters.length !== 1 || !singleReturn(decl))
      return skip("unsupported-helper");
    const fields = [];
    for (const p of node.properties) {
      if (!numericField(p, numeric) || fields.includes(p.name.text))
        return skip("unsupported-fields");
      fields.push(p.name.text);
    }
    if (!fields.length || fields.length > 8 || [...info.reads].some(k => !fields.includes(k)))
      return skip("unsupported-fields");

    const parameter = symbol(decl.parameters[0].name);
    const { body, program } = arithmetic(decl.body.statements[0].expression, n =>
      ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) &&
      symbol(n.expression) === parameter && numeric(n) ? fields.indexOf(n.name.text) : -1);
    if (!body || !info.reads.size) return skip("unsupported-expression");
    if (program) result.program = program;
    return { ...result, caller: caller.id, target: target.id, fields, body, call: span(call) };
  });
}
