import ts from "typescript";

import { hasBody, unwrap, type FunctionBody, type FunctionId, type Numeric } from "./ast.ts";
import { at, type Allocation, type FunctionIR, type ModuleIR, type Program, type Span, type Summary } from "./ir.ts";
import { returnLeaf, type createVirtualObjects } from "./virtual-objects.ts";

interface Edge {
  target: FunctionIR;
  declaration: FunctionBody;
  index: number;
  call: ts.CallExpression;
  argument: ts.Expression;
}

export interface UseInfo {
  reads: Set<string>;
  writes: Set<string>;
  effects: Set<string>;
  edges: Edge[];
  uses: ts.Expression[];
  aliases: ts.Identifier[];
}

function immutable(node: ts.Node): node is ts.VariableDeclaration & { name: ts.Identifier } {
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
    !!(node.parent.flags & ts.NodeFlags.Const);
}

function singleReturn(decl: FunctionBody) {
  const [statement] = decl.body.statements;
  if (decl.asteriskToken || decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
      decl.body.statements.length !== 1 || !statement || !ts.isReturnStatement(statement)) return;
  return statement.expression;
}

// Summaries describe uses of an object identity, not of values read from it.
// Calls are conditional on the lexical target. Only a guarded edge can justify
// changing generated code. Unsupported uses keep the original object.
export function analyzeEscapes(source: ts.SourceFile, checker: ts.TypeChecker, ir: ModuleIR,
                               id: FunctionId, numeric: Numeric, objects: ReturnType<typeof createVirtualObjects>) {
  const functions = new Map(ir.functions.map(f => [f.id, f]));
  const declarations = new Map<FunctionBody, FunctionIR>();
  const references = new Map<ts.Symbol, ts.Identifier[]>();
  const literals: ts.ObjectLiteralExpression[] = [];
  const span = (n: ts.Node): Span => [n.getStart(source), n.end];
  const owner = (n: ts.Node) => ts.findAncestor(n, ts.isFunctionLike);
  const symbol = (n: ts.Node) => ts.isShorthandPropertyAssignment(n.parent)
    ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
  let dynamicScope = false;

  function collect(node: ts.Node) {
    if (ts.isTypeNode(node)) return;
    if (hasBody(node)) {
      const fn = functions.get(id(node));
      if (fn) declarations.set(node, fn);
    }
    if (ts.isObjectLiteralExpression(node)) literals.push(node);
    if (ts.isIdentifier(node)) {
      if (node.text === "eval") dynamicScope = true;
      const s = symbol(node);
      if (s && (!("name" in node.parent) || node.parent.name !== node || ts.isShorthandPropertyAssignment(node.parent))) {
        const refs = references.get(s);
        if (refs) refs.push(node);
        else references.set(s, [node]);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);

  const all: UseInfo[] = [];
  function describe(root: ts.ParameterDeclaration | ts.ObjectLiteralExpression, fn: ts.Node | undefined) {
    const info: UseInfo = {
      reads: new Set(), writes: new Set(), effects: new Set(), edges: [], uses: [], aliases: [],
    };
    all.push(info);
    if (dynamicScope) info.effects.add("dynamic-scope");
    const seen = new Set<ts.Symbol>();
    function binding(name: ts.Identifier): void {
      const key = symbol(name);
      if (!key) { info.effects.add("unknown"); return; }
      if (seen.has(key)) return;
      seen.add(key);
      info.aliases.push(name);
      for (const use of references.get(key) ?? []) visit(use);
    }
    function visit(use: ts.Expression): void {
      const p = use.parent;
      if (owner(use) !== fn) { info.effects.add("capture"); return; }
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
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        if (assign || update || ts.isDeleteExpression(parent)) info.writes.add(p.name.text);
        if (!(assign && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
            !ts.isDeleteExpression(parent)) info.reads.add(p.name.text);
        if ((ts.isCallExpression(parent) && parent.expression === p) ||
            (ts.isTaggedTemplateExpression(parent) && parent.tag === p))
          info.effects.add("unknown-receiver");
      } else if (ts.isCallExpression(p) && p.arguments.includes(use)) {
        const decl = ts.isIdentifier(p.expression) ? symbol(p.expression)?.valueDeclaration : undefined;
        if (!hasBody(decl)) { info.effects.add("unknown-call"); return; }
        const target = declarations.get(decl);
        // An explicit TypeScript "this" parameter is erased in JS.
        const index = p.arguments.indexOf(use) +
          (decl.parameters[0]?.name.getText(source) === "this" ? 1 : 0);
        const parameter = decl.parameters[index];
        if (target && parameter && !p.arguments.some(ts.isSpreadElement) && !parameter.dotDotDotToken) {
          info.edges.push({ target, declaration: decl, index, call: p, argument: use });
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

  const params = new Map<FunctionIR, UseInfo[]>();
  for (const [decl, fn] of declarations) {
    const summaries = decl.parameters.map(p => describe(p, decl));
    // The implicit arguments object can expose every parameter.
    function scan(n: ts.Node) {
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
  const reverse = new Map<UseInfo, { info: UseInfo; call: ts.CallExpression }[]>();
  for (const info of all) {
    for (const edge of info.edges) {
      const callee = at(params.get(edge.target) ?? [], edge.index);
      const callers = reverse.get(callee);
      const caller = { info, call: edge.call };
      if (callers) callers.push(caller);
      else reverse.set(callee, [caller]);
    }
  }
  const queue = [...all];
  for (const from of queue) {
    for (const { info, call } of reverse.get(from) ?? []) {
      let changed = false;
      for (const kind of ["reads", "writes", "effects"] as const) {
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
  const report = (info: UseInfo): Summary => ({
    reads: [...info.reads].sort(), writes: [...info.writes].sort(),
    effects: [...info.effects].sort(),
    targets: info.edges.map(({ target, index }) => ({ id: target.id, parameter: index })),
  });
  for (const [fn, summaries] of params) fn.parameters = summaries.map(report);

  const exported = new Set(ir.exports.map(e => e.id));
  // Only parameter reads, literals and arithmetic can run in a leaf.
  function arithmetic(root: ts.Expression, indexOf: (n: ts.Expression) => number, wide = false) {
    // Emit a postfix sequence alongside the tagged sibling expression.
    // 0..7 select fields, 8 carries a binary64 constant, 9..12 combine two values.
    const program: Program = [];
    let depth = 0, peak = 0;
    function operand(op: number | string, text: string) {
      program.push(op);
      peak = Math.max(peak, ++depth);
      return text;
    }
    function expression(n: ts.Expression): string | undefined {
      if (ts.isParenthesizedExpression(n)) return expression(n.expression);
      if (ts.isNumericLiteral(n)) {
        const bits = Buffer.alloc(8);
        bits.writeDoubleLE(Number(n.text));
        return operand(bits.toString("hex"), n.getText(source));
      }
      const index = indexOf(n);
      if (index >= 0) return operand(index + (wide ? 16 : 0), "$" + index);
      if (ts.isBinaryExpression(n) && ["+", "-", "*", "/"].includes(n.operatorToken.getText(source))) {
        const left = expression(n.left), right = expression(n.right);
        if (left && right) {
          const op = n.operatorToken.getText(source);
          program.push(9 + "+-*/".indexOf(op));
          --depth;
          return "(" + left + " " + op + " " + right + ")";
        }
      }
      return undefined;
    }
    const body = expression(root);
    const fits = wide ? program.length < 32768 : peak <= 6 && program.length <= 128;
    return { body, program: body && fits ? program : undefined };
  }

  for (const [decl, fn] of declarations) {
    const params = decl.parameters;
    const expression = singleReturn(decl);
    if (dynamicScope || !exported.has(fn.id) || !expression ||
        !params.length || params.length > 252 || !params.every(p =>
          ts.isIdentifier(p.name) && p.name.text !== "this" && !p.initializer &&
          !p.dotDotDotToken && !p.questionToken)) continue;
    const inputs = params.map(p => numeric(p.name) ? "D" : "T").join("");
    const bindings = params.map(p => symbol(p.name));
    const indexOf = (n: ts.Expression) => ts.isIdentifier(n) ? bindings.indexOf(symbol(n)) : -1;
    const value = unwrap(expression);
    if (ts.isObjectLiteralExpression(value)) {
      const leaf = returnLeaf(ir, objects.lookup(value), inputs);
      if (leaf?.inputs !== undefined) fn.aggregateLeaf = leaf;
      else if (leaf) fn.numericLeaf = { arity: params.length, ...leaf };
    } else if (inputs.length <= 8 && !inputs.includes("T")) {
      const { program } = arithmetic(value, indexOf);
      if (program) fn.numericLeaf = { arity: params.length, program };
    }
  }

  ir.allocations = allocations.map(({ node, fn, info }): Allocation => {
    const object = objects.lookup(node);
    objects.recordUses(node, info);
    const result = { span: span(node), ...(object && { object: object.id }), ...report(info) };
    const skip = (reason: string) => ({ ...result, reason });
    if (info.effects.size) return skip([...info.effects].join(","));
    if (info.writes.size) return skip("mutation");
    if (info.edges.length !== 1 || info.uses.length !== 1) return skip("not-single-call");
    const { call, target, declaration: decl } = at(info.edges, 0);
    const caller = hasBody(fn) && declarations.get(fn);
    if (!caller || !exported.has(caller.id) || !exported.has(target.id) ||
        caller === target || call.arguments.length !== 1 || call.questionDotToken)
      return skip("unsupported-boundary");
    const expression = singleReturn(decl);
    const [arg] = decl.parameters;
    if (decl.parameters.length !== 1 || !arg || !expression)
      return skip("unsupported-helper");
    if (!object) return skip("unsupported-fields");
    const layout = objects.fields(object);
    const inputs = layout.map(f => f.value.type === "number" ? "D" : "T").join("");
    const wide = inputs.length > 8 || inputs.includes("T");
    const fields = layout.map(f => f.name);
    if (!fields.length || fields.length > 252 || [...info.reads].some(k => !fields.includes(k)))
      return skip("unsupported-fields");

    const parameter = symbol(arg.name);
    const field = (n: ts.Expression) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) &&
      symbol(n.expression) === parameter ? fields.indexOf(n.name.text) : -1;
    const direct = field(unwrap(expression));
    if (inputs[direct] === "T") {
      return { ...result, caller: caller.id, target: target.id, fields, call: span(call),
        inputs, outputs: "T", program: [16 + direct, 13] };
    }
    const { body, program } = arithmetic(expression, n => {
      const index = field(n);
      return inputs[index] === "D" && numeric(n) ? index : -1;
    }, wide);
    if (!body || !info.reads.size) return skip("unsupported-expression");
    const boundary = { caller: caller.id, target: target.id, fields, body, call: span(call) };
    if (wide) {
      if (!program) return skip("unsupported-expression");
      program.push(13);
      return { ...result, inputs, outputs: "D", program, ...boundary };
    }
    return { ...result, ...(program && { program }), ...boundary };
  });
}
