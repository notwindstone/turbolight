import ts from "typescript";
import { merge, SummaryGraph } from "./summaries.ts";

import { hasBody, unwrap, type FunctionBody, type FunctionId, type Numeric } from "./ast.ts";
import { at, type Allocation, type FunctionIR, type ModuleIR, type Program, type Span, type Summary } from "./ir.ts";
import { flatten, returnLeaf, type createVirtualObjects } from "./virtual-objects.ts";

interface Edge {
  target: FunctionIR;
  declaration: FunctionBody;
  index: number;
  call: ts.CallExpression;
  argument: ts.Expression;
}

export interface UseInfo {
  readPaths: Set<string>;
  writePaths: Set<string>;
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
  const calls: ts.CallExpression[] = [];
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
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node);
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
  function describe(root: ts.ParameterDeclaration | ts.ObjectLiteralExpression | ts.CallExpression, fn: ts.Node | undefined) {
    const info: UseInfo = {
      readPaths: new Set(), writePaths: new Set(),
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
        let access = p;
        let path = access.name.text;
        while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access) {
          access = access.parent;
          path += "." + access.name.text;
        }
        const parent = access.parent;
        const update = ts.isPostfixUnaryExpression(parent) ||
          ts.isPrefixUnaryExpression(parent) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator);
        const assign = ts.isBinaryExpression(parent) && parent.left === access &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        if (assign || update || ts.isDeleteExpression(parent)) {
          info.writes.add(p.name.text);
          info.writePaths.add(path);
        }
        if (!(assign && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
            !ts.isDeleteExpression(parent)) {
          info.reads.add(p.name.text);
          info.readPaths.add(path);
        }
        if ((ts.isCallExpression(parent) && parent.expression === access) ||
            (ts.isTaggedTemplateExpression(parent) && parent.tag === access))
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
  const resultUses = new Map(calls.map(call => [call, describe(call, owner(call))]));
  // Propagate effects across direct calls to a fixed point, including cycles.
  const graph = new SummaryGraph<UseInfo, ts.CallExpression>();
  for (const info of all) {
    for (const edge of info.edges) {
      graph.depend(info, at(params.get(edge.target) ?? [], edge.index), edge.call);
    }
  }
  graph.solve((info, from, call) => {
    const reads = merge(info.reads, from.reads);
    const writes = merge(info.writes, from.writes);
    const readPaths = merge(info.readPaths, from.readPaths);
    const writePaths = merge(info.writePaths, from.writePaths);
    const before = info.effects.size;
    for (let value of from.effects) {
      if (value === "return") {
        if (ts.isExpressionStatement(call.parent)) continue;
        if (!ts.isReturnStatement(call.parent)) value = "returned-alias";
      }
      info.effects.add(value);
    }
    return reads || writes || readPaths || writePaths || before !== info.effects.size;
  });
  const report = (info: UseInfo): Summary => ({
    reads: [...info.reads].sort(), writes: [...info.writes].sort(),
    ...([...info.readPaths].some(p => p.includes(".")) && { readPaths: [...info.readPaths].sort() }),
    ...([...info.writePaths].some(p => p.includes(".")) && { writePaths: [...info.writePaths].sort() }),
    effects: [...info.effects].sort(),
    targets: info.edges.map(({ target, index }) => ({ id: target.id, parameter: index })),
  });
  for (const [fn, summaries] of params) fn.parameters = summaries.map(report);

  // Combine all calls from one compiled body. Another caller can request a
  // different subset. Unresolved uses retain the entire public result.
  const demands = new Map<FunctionIR, Map<string, Set<string> | null>>();
  for (const [call, info] of resultUses) {
    const decl = symbol(call.expression)?.valueDeclaration;
    const fn = owner(call);
    if (!hasBody(decl) || !hasBody(fn)) continue;
    const target = declarations.get(decl), caller = declarations.get(fn);
    if (!target || !caller) continue;
    const uses = demands.get(target) ?? new Map<string, Set<string> | null>();
    demands.set(target, uses);
    if (uses.get(caller.id) === null) continue;
    if (info.effects.size || info.writes.size || !info.readPaths.size) {
      uses.set(caller.id, null);
    } else {
      const fields = uses.get(caller.id) ?? new Set<string>();
      merge(fields, info.readPaths);
      uses.set(caller.id, fields);
    }
  }

  const exported = new Set(ir.exports.map(e => e.id));
  // Only parameter reads, literals and arithmetic can run in a leaf.
  function arithmetic(root: ts.Expression, indexOf: (n: ts.Expression) => number,
                      mode: "registers" | "aggregate" | "paths" = "registers") {
    const wide = mode !== "registers";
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
      if (mode === "paths" && ts.isCallExpression(n) && n.arguments.length === 1 &&
          ir.builtinCalls.some(b => b.target === "Math.sqrt" && b.span[0] === n.getStart(source) && b.span[1] === n.end)) {
        const input = expression(at(n.arguments, 0));
        if (!input) return;
        program.push(14);
        return "Math.sqrt(" + input + ")";
      }
      if (mode === "paths" && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken &&
          ts.isNumericLiteral(n.right) && Number(n.right.text) === 2) {
        const field = indexOf(unwrap(n.left));
        if (field < 0) return;
        program.push(16 + field, 16 + field, 11);
        ++depth;
        return "($" + field + " ** 2)";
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
      const object = objects.lookup(value);
      if (!object) continue;
      const layout = flatten(ir, object);
      if (!layout) continue;
      for (const [caller, fields] of demands.get(fn) ?? []) {
        if (!fields) continue;
        // Reading an entire subtree keeps all its leaves. Conversely, an
        // access below an opaque reference still needs the reference.
        const reads = [...fields];
        const mask = layout.paths.map(path => reads.some(read =>
          path === read || path.startsWith(read + ".") || read.startsWith(path + ".")
        ) ? "1" : "0").join("");
        if (mask.includes("0") && mask.includes("1"))
          (fn.resultDemand ??= []).push({ caller, mask });
      }
      const leaf = returnLeaf(ir, object, inputs, layout, !!fn.resultDemand);
      if (leaf?.inputs !== undefined) fn.aggregateLeaf = leaf;
      else if (leaf) fn.numericLeaf = { arity: params.length, ...leaf };
    } else if (inputs === "T" && bindings[0]) {
      // Only a closed expression over numeric data fields can bypass the
      // public helper. The backend guards each path before the private call.
      const paths: string[][] = [];
      const { program } = arithmetic(value, n => {
        if (!numeric(n)) return -1;
        const path: string[] = [];
        while (ts.isPropertyAccessExpression(n) && !n.questionDotToken && ts.isIdentifier(n.name)) {
          path.unshift(n.name.text);
          n = unwrap(n.expression);
        }
        if (!path.length || path.length > 64 || !ts.isIdentifier(n) || symbol(n) !== bindings[0]) return -1;
        const index = paths.findIndex(p => p.join(".") === path.join("."));
        return index >= 0 ? index : paths.push(path) - 1;
      }, "paths");
      if (program && paths.length <= 252 && paths.some(path => path.length > 1)) {
        fn.pathLeaf = { paths, program: [...program, 13], inputs: "D".repeat(paths.length), outputs: "D" };
      }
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
    if (target.pathLeaf) {
      const ids = new Set<number>();
      for (const path of target.pathLeaf.paths) {
        let current = object;
        for (const [i, key] of path.entries()) {
          ids.add(current.id);
          const field = objects.fields(current).find(f => f.name === key)?.value;
          if (!field) return skip("unknown-path");
          if (i === path.length - 1) {
            if (field.type !== "number") return skip("non-numeric-path");
          } else {
            if (field.op !== "object") return skip("unknown-child");
            current = at(ir.virtualObjects.objects, field.object);
          }
        }
      }
      return { ...result, argumentObjects: [...ids], reason: "field-paths" };
    }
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
    }, wide ? "aggregate" : "registers");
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
