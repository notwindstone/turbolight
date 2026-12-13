import { conditionalPublication } from "./publication.ts";
import { pathProgram } from "./paths.ts";
import ts from "typescript";
import { merge, SummaryGraph } from "./summaries.ts";

import { hasBody, unwrap, type FunctionBody, type FunctionId, type Numeric } from "./ast.ts";
import { at, type Allocation, type FunctionIR, type ModuleIR, type Program, type Span, type Summary } from "./ir.ts";
import { aggregateInputOp, binaryOp, encodeConstant, inputOp, LeafLimit, LeafOp } from "./leaf-isa.ts";
import { flatten, returnLeaf, type createVirtualObjects } from "./virtual-objects.ts";

interface Edge {
  prefix: string;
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
    function binding(name: ts.Identifier, prefix = ""): void {
      const key = symbol(name);
      if (!key) { info.effects.add("unknown"); return; }
      if (seen.has(key)) return;
      seen.add(key);
      if (!prefix) info.aliases.push(name);
      for (const use of references.get(key) ?? []) visit(use, prefix);
    }
    function visit(use: ts.Expression, prefix = ""): void {
      const p = use.parent;
      if (owner(use) !== fn) { info.effects.add("capture"); return; }
      if (immutable(p) && p.initializer === use) {
        binding(p.name, prefix);
        return;
      }
      if (!prefix) info.uses.push(use);
      if (ts.isPropertyAccessExpression(p) && p.expression === use) {
        let access = p;
        let path = prefix + access.name.text;
        while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access) {
          access = access.parent;
          path += "." + access.name.text;
        }
        const parent = access.parent;
        // An immutable child alias refers to a subobject, not the root.
        // Transfer its uses under the original path, including call edges.
        if ((immutable(parent) && parent.initializer === access ||
             ts.isCallExpression(parent) && parent.arguments.includes(access)) &&
            checker.getTypeAtLocation(access).flags & ts.TypeFlags.Object) {
          info.reads.add(at(path.split("."), 0));
          visit(access, path + ".");
          return;
        }
        const update = ts.isPostfixUnaryExpression(parent) ||
          ts.isPrefixUnaryExpression(parent) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator);
        const assign = ts.isBinaryExpression(parent) && parent.left === access &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        if (assign || update || ts.isDeleteExpression(parent)) {
          info.writes.add(at(path.split("."), 0));
          info.writePaths.add(path);
        }
        if (!(assign && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
            !ts.isDeleteExpression(parent)) {
          info.reads.add(at(path.split("."), 0));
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
          info.edges.push({ prefix, target, declaration: decl, index, call: p, argument: use });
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
  const consumers = new Set([...resultUses.values()].flatMap(info => info.edges.map(e => e.target)));
  // Propagate effects across direct calls to a fixed point, including cycles.
  const graph = new SummaryGraph<UseInfo, Edge>();
  for (const info of all) {
    for (const edge of info.edges) {
      graph.depend(info, at(params.get(edge.target) ?? [], edge.index), edge);
    }
  }
  graph.solve((info, from, { call, prefix }) => {
    const before = info.effects.size;
    function transfer(paths: Set<string>, fields: Set<string>, source: Set<string>) {
      const size = paths.size;
      for (const suffix of source) {
        const path = prefix + suffix;
        // Recursive calls on children can otherwise grow paths indefinitely.
        if (paths.size >= 1024 || path.split(".").length > LeafLimit.MaxPathDepth) {
          info.effects.add("unknown-path");
          break;
        }
        paths.add(path);
        fields.add(at(path.split("."), 0));
      }
      return paths.size !== size;
    }
    const reads = transfer(info.readPaths, info.reads, from.readPaths);
    const writes = transfer(info.writePaths, info.writes, from.writePaths);
    for (let value of from.effects) {
      if (value === "return") {
        if (ts.isExpressionStatement(call.parent)) continue;
        if (!ts.isReturnStatement(call.parent)) value = "returned-alias";
      }
      info.effects.add(value);
    }
    return reads || writes || before !== info.effects.size;
  });
  const report = (info: UseInfo): Summary => ({
    reads: [...info.reads].sort(), writes: [...info.writes].sort(),
    ...([...info.readPaths].some(p => p.includes(".")) && { readPaths: [...info.readPaths].sort() }),
    ...([...info.writePaths].some(p => p.includes(".")) && { writePaths: [...info.writePaths].sort() }),
    effects: [...info.effects].sort(),
    targets: info.edges.map(({ target, index, prefix }) => ({ id: target.id, parameter: index,
      ...(prefix && { path: prefix.slice(0, -1) }) })),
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
                      mode: "registers" | "aggregate" = "registers") {
    const wide = mode !== "registers";
    // Emit a postfix sequence alongside the tagged sibling expression.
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
        return operand(encodeConstant(Number(n.text)), n.getText(source));
      }
      const index = indexOf(n);
      if (index >= 0) return operand(inputOp(index, !wide), "$" + index);
      if (ts.isBinaryExpression(n)) {
        const token = n.operatorToken.getText(source);
        const op = binaryOp(token);
        if (op !== undefined) {
          const left = expression(n.left), right = expression(n.right);
          if (left && right) {
            program.push(op);
            --depth;
            return "(" + left + " " + token + " " + right + ")";
          }
        }
      }
      return undefined;
    }
    const body = expression(root);
    const fits = wide
      ? program.length < LeafLimit.MaxAggregateProgram
      : peak <= LeafLimit.MaxCompactStackDepth && program.length <= LeafLimit.MaxCompactProgram;
    return { body, program: body && fits ? program : undefined };
  }

  for (const [decl, fn] of declarations) {
    const params = decl.parameters;
    const expression = singleReturn(decl);
    if (dynamicScope || !exported.has(fn.id) || decl.asteriskToken ||
        decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        !params.length || params.length > LeafLimit.MaxAggregateFields || !params.every(p =>
          ts.isIdentifier(p.name) && p.name.text !== "this" && !p.initializer &&
          !p.dotDotDotToken && !p.questionToken)) continue;
    const inputs = params.map(p => numeric(p.name) ? "D" : "T").join("");
    const bindings = params.map(p => symbol(p.name));
    if (!expression) {
      if (inputs === "T" && bindings[0]) {
        const leaf = pathProgram(bindings[0], checker, numeric, ir).mutation(decl.body);
        if (leaf) fn.mutationLeaf = leaf;
      }
      continue;
    }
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
      if (inputs === "T" && bindings[0]) {
        const transform = pathProgram(bindings[0], checker, numeric, ir)
          .compile(layout.scalars.map(objects.expression));
        if (transform) {
          const result = { object: object.id, fields: at(ir.virtualObjects.shapes, object.shape).keys,
            span: object.span };
          fn.aggregateLeaf = { ...transform, result, outputs: "D".repeat(layout.scalars.length),
            ...(layout.tree && { tree: layout.tree }) };
          continue;
        }
      }
      const leaf = returnLeaf(ir, object, inputs, layout, !!fn.resultDemand);
      if (leaf?.inputs !== undefined) fn.aggregateLeaf = leaf;
      else if (leaf) fn.numericLeaf = { arity: params.length, ...leaf };
    } else if (inputs === "T" && bindings[0]) {
      const leaf = pathProgram(bindings[0], checker, numeric, ir).compile([value]);
      if (leaf && (consumers.has(fn) || leaf.paths.some(path => path.length > 1)))
        fn.pathLeaf = { ...leaf, outputs: "D" };
    } else if (inputs.length <= LeafLimit.MaxCompactInputs && !inputs.includes("T")) {
      const { program } = arithmetic(value, indexOf);
      if (program) fn.numericLeaf = { arity: params.length, program };
    }
  }

  const versioned = new Set<FunctionBody>();
  ir.allocations = allocations.map(({ node, fn, info }): Allocation => {
    const object = objects.lookup(node);
    objects.recordUses(node, info);
    const result = { span: span(node), ...(object && { object: object.id }), ...report(info) };
    const skip = (reason: string) => ({ ...result, reason });
    if (object && hasBody(fn) && !versioned.has(fn) &&
        conditionalPublication(fn, node, at(ir.virtualObjects.shapes, object.shape).keys, info)) {
      versioned.add(fn);
      return { ...result, deferred: true, reason: "conditional-publication" };
    }
    // A mutation plan uses real object nodes and rechecks current maps at
    // every call, so further uses and escaping aliases are permitted.
    if (object && info.edges.some(e => e.target.mutationLeaf && e.index === 0 && !e.prefix)) {
      const ids = new Set([object.id]);
      for (const { target } of info.edges) {
        for (const path of target.mutationLeaf?.paths ?? []) {
          let current = object;
          for (const key of path.slice(0, -1)) {
            const field = objects.fields(current).find(f => f.name === key)?.value;
            if (field?.op !== "object") break;
            current = at(ir.virtualObjects.objects, field.object);
            ids.add(current.id);
          }
        }
      }
      return { ...result, argumentObjects: [...ids], reason: "guarded-mutation" };
    }
    if (info.effects.size) return skip([...info.effects].join(","));
    if (info.writes.size) return skip("mutation");
    if (info.edges.length !== 1 || info.uses.length !== 1) return skip("not-single-call");
    const { call, target, declaration: decl } = at(info.edges, 0);
    const caller = hasBody(fn) && declarations.get(fn);
    if (at(info.edges, 0).prefix || !caller || !exported.has(caller.id) || !exported.has(target.id) ||
        caller === target || call.arguments.length !== 1 || call.questionDotToken)
      return skip("unsupported-boundary");
    const expression = singleReturn(decl);
    const [arg] = decl.parameters;
    if (decl.parameters.length !== 1 || !arg || !expression)
      return skip("unsupported-helper");
    if (!object) return skip("unsupported-fields");
    const paths = target.pathLeaf?.paths ?? target.aggregateLeaf?.paths;
    if (paths) {
      const ids = new Set<number>();
      for (const path of paths) {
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
    const wide = inputs.length > LeafLimit.MaxCompactInputs || inputs.includes("T");
    const fields = layout.map(f => f.name);
    if (!fields.length || fields.length > LeafLimit.MaxAggregateFields || [...info.reads].some(k => !fields.includes(k)))
      return skip("unsupported-fields");

    const parameter = symbol(arg.name);
    const field = (n: ts.Expression) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) &&
      symbol(n.expression) === parameter ? fields.indexOf(n.name.text) : -1;
    const direct = field(unwrap(expression));
    if (inputs[direct] === "T") {
      return { ...result, caller: caller.id, target: target.id, fields, call: span(call),
        inputs, outputs: "T", program: [aggregateInputOp(direct), LeafOp.Result] };
    }
    const { body, program } = arithmetic(expression, n => {
      const index = field(n);
      return inputs[index] === "D" && numeric(n) ? index : -1;
    }, wide ? "aggregate" : "registers");
    if (!body || !info.reads.size) return skip("unsupported-expression");
    const boundary = { caller: caller.id, target: target.id, fields, body, call: span(call) };
    if (wide) {
      if (!program) return skip("unsupported-expression");
      program.push(LeafOp.Result);
      return { ...result, inputs, outputs: "D", program, ...boundary };
    }
    return { ...result, ...(program && { program }), ...boundary };
  });

  for (const [call, info] of resultUses) {
    const fn = owner(call);
    const decl = symbol(call.expression)?.valueDeclaration;
    if (!hasBody(fn) || !hasBody(decl) || versioned.has(fn)) continue;
    const target = declarations.get(decl);
    const caller = declarations.get(fn);
    const leaf = target?.aggregateLeaf ?? target?.numericLeaf;
    if (!caller || !leaf?.result || ("tree" in leaf && leaf.tree)) continue;
    if (conditionalPublication(fn, call, leaf.result.fields, info)) {
      caller.deferredResult = span(call);
      versioned.add(fn);
    }
  }
}
