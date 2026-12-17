import * as ts from "./typescript.ts";
import { hasBody, ownerOf, symbolOf, unwrap, type FunctionBody, type Numeric } from "./ast.ts";
import type { EscapeFacts } from "./escape.ts";
import { at, type Allocation, type FunctionIR, type ModuleIR, type Span, type VirtualObject } from "./ir.ts";
import { aggregateInputOp, binaryOp, LeafLimit, LeafOp, LeafProgramBuilder } from "./leaf-isa.ts";
import { pathProgram } from "./paths.ts";
import { conditionalPublication } from "./publication.ts";
import { flatten, returnLeaf, type createVirtualObjects } from "./virtual-objects.ts";

type VirtualObjectTable = ReturnType<typeof createVirtualObjects>;

function singleReturn(decl: FunctionBody) {
  const [statement] = decl.body.statements;
  if (decl.asteriskToken || decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
      decl.body.statements.length !== 1 || !statement || !ts.isReturnStatement(statement)) return;
  return statement.expression;
}

// Only parameter reads, literals and arithmetic can run in a leaf.
function compileArithmetic(root: ts.Expression, source: ts.SourceFile,
                           indexOf: (n: ts.Expression) => number,
                           mode: "registers" | "aggregate" = "registers") {
  const builder = new LeafProgramBuilder(mode === "registers");
  function expression(n: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(n)) return expression(n.expression);
    if (ts.isNumericLiteral(n)) {
      builder.pushConstant(Number(n.text));
      return n.getText(source);
    }
    const index = indexOf(n);
    if (index >= 0) {
      builder.pushInput(index);
      return "$" + index;
    }
    if (ts.isBinaryExpression(n)) {
      const token = n.operatorToken.getText(source);
      const op = binaryOp(token);
      if (op !== undefined) {
        const left = expression(n.left), right = expression(n.right);
        if (left && right) {
          builder.pushBinary(op);
          return "(" + left + " " + token + " " + right + ")";
        }
      }
    }
    return undefined;
  }
  const body = expression(root);
  return { body, program: body ? builder.finish() : undefined };
}

function compileLeaves(source: ts.SourceFile, checker: ts.ModuleQueries, ir: ModuleIR,
                       numeric: Numeric, objects: VirtualObjectTable, facts: EscapeFacts,
                       exported: ReadonlySet<string>) {
  for (const [decl, fn] of facts.declarations) {
    const params = decl.parameters;
    const expression = singleReturn(decl);
    if (facts.dynamicScope || !exported.has(fn.id) || decl.asteriskToken ||
        decl.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        !params.length || params.length > LeafLimit.MaxAggregateFields || !params.every(p =>
          ts.isIdentifier(p.name) && p.name.text !== "this" && !p.initializer &&
          !p.dotDotDotToken && !p.questionToken)) continue;
    const inputs = params.map(p => numeric(p.name) ? "D" : "T").join("");
    const bindings = params.map(p => symbolOf(checker, p.name));
    if (!expression) {
      if (inputs === "T" && bindings[0]) {
        const leaf = pathProgram(bindings[0], checker, numeric, ir).mutation(decl.body);
        if (leaf) fn.mutationLeaf = leaf;
      }
      continue;
    }
    const indexOf = (n: ts.Expression) => ts.isIdentifier(n) ? bindings.indexOf(symbolOf(checker, n)) : -1;
    const value = unwrap(expression);
    if (ts.isObjectLiteralExpression(value)) {
      const object = objects.lookup(value);
      if (!object) continue;
      const layout = flatten(ir, object);
      if (!layout) continue;
      for (const [caller, fields] of facts.demands.get(fn) ?? []) {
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
      if (leaf && (facts.consumers.has(fn) || leaf.paths.some(path => path.length > 1)))
        fn.pathLeaf = { ...leaf, outputs: "D" };
    } else if (inputs.length <= LeafLimit.MaxCompactInputs && !inputs.includes("T")) {
      const { program } = compileArithmetic(value, source, indexOf);
      if (program) fn.numericLeaf = { arity: params.length, program };
    }
  }
}

function collectMutationObjects(ir: ModuleIR, objects: VirtualObjectTable,
                                root: VirtualObject, targets: readonly FunctionIR[]) {
  const ids = new Set([root.id]);
  for (const target of targets) {
    for (const path of target.mutationLeaf?.paths ?? []) {
      let current = root;
      for (const key of path.slice(0, -1)) {
        const field = objects.fields(current).find(f => f.name === key)?.value;
        if (field?.op !== "object") break;
        current = at(ir.virtualObjects.objects, field.object);
        ids.add(current.id);
      }
    }
  }
  return [...ids];
}

function collectPathObjects(ir: ModuleIR, objects: VirtualObjectTable,
                            root: VirtualObject, paths: readonly string[][]): number[] | string {
  const ids = new Set<number>();
  for (const path of paths) {
    let current = root;
    for (const [i, key] of path.entries()) {
      ids.add(current.id);
      const field = objects.fields(current).find(f => f.name === key)?.value;
      if (!field) return "unknown-path";
      if (i === path.length - 1) {
        if (field.type !== "number") return "non-numeric-path";
      } else {
        if (field.op !== "object") return "unknown-child";
        current = at(ir.virtualObjects.objects, field.object);
      }
    }
  }
  return [...ids];
}

function classifyAllocations(source: ts.SourceFile, checker: ts.ModuleQueries, ir: ModuleIR,
                             numeric: Numeric, objects: VirtualObjectTable, facts: EscapeFacts,
                             exported: ReadonlySet<string>, versioned: Set<FunctionBody>) {
  const span = (n: ts.Node): Span => [n.getStart(source), n.end];
  ir.allocations = facts.allocations.map(({ node, fn, info, summary }): Allocation => {
    const object = objects.lookup(node);
    objects.recordUses(node, info);
    const result = { span: span(node), ...(object && { object: object.id }), ...summary };
    const skip = (reason: string) => ({ ...result, reason });
    if (object && hasBody(fn) && !versioned.has(fn) &&
        conditionalPublication(fn, node, at(ir.virtualObjects.shapes, object.shape).keys, info)) {
      versioned.add(fn);
      return { ...result, deferred: true, reason: "conditional-publication" };
    }
    // A mutation plan uses real object nodes and rechecks current maps at
    // every call, so further uses and escaping aliases are permitted.
    if (object && info.edges.some(e => e.target.mutationLeaf && e.index === 0 && !e.prefix)) {
      const argumentObjects = collectMutationObjects(ir, objects, object, info.edges.map(e => e.target));
      return { ...result, argumentObjects, reason: "guarded-mutation" };
    }
    if (info.effects.size) return skip([...info.effects].join(","));
    if (info.writes.size) return skip("mutation");
    if (info.edges.length !== 1 || info.uses.length !== 1) return skip("not-single-call");
    const edge = at(info.edges, 0);
    const { call, target, declaration: decl } = edge;
    const caller = hasBody(fn) && facts.declarations.get(fn);
    if (edge.prefix || !caller || !exported.has(caller.id) || !exported.has(target.id) ||
        caller === target || call.arguments.length !== 1 || call.questionDotToken)
      return skip("unsupported-boundary");
    const expression = singleReturn(decl);
    const [arg] = decl.parameters;
    if (decl.parameters.length !== 1 || !arg || !expression)
      return skip("unsupported-helper");
    if (!object) return skip("unsupported-fields");
    const paths = target.pathLeaf?.paths ?? target.aggregateLeaf?.paths;
    if (paths) {
      const resolved = collectPathObjects(ir, objects, object, paths);
      return typeof resolved === "string"
        ? skip(resolved)
        : { ...result, argumentObjects: resolved, reason: "field-paths" };
    }
    const layout = objects.fields(object);
    const inputs = layout.map(f => f.value.type === "number" ? "D" : "T").join("");
    const wide = inputs.length > LeafLimit.MaxCompactInputs || inputs.includes("T");
    const fields = layout.map(f => f.name);
    if (!fields.length || fields.length > LeafLimit.MaxAggregateFields || [...info.reads].some(k => !fields.includes(k)))
      return skip("unsupported-fields");

    const parameter = symbolOf(checker, arg.name);
    const field = (n: ts.Expression) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) &&
      symbolOf(checker, n.expression) === parameter ? fields.indexOf(n.name.text) : -1;
    const direct = field(unwrap(expression));
    if (inputs[direct] === "T") {
      return { ...result, caller: caller.id, target: target.id, fields, call: span(call),
        inputs, outputs: "T", program: [aggregateInputOp(direct), LeafOp.Result] };
    }
    const { body, program } = compileArithmetic(expression, source, n => {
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
}

function markDeferredResults(source: ts.SourceFile, checker: ts.ModuleQueries,
                             facts: EscapeFacts, versioned: Set<FunctionBody>) {
  const span = (n: ts.Node): Span => [n.getStart(source), n.end];
  for (const [call, info] of facts.resultUses) {
    const fn = ownerOf(call);
    const decl = symbolOf(checker, call.expression)?.valueDeclaration?.resolve();
    if (!hasBody(fn) || !hasBody(decl) || versioned.has(fn)) continue;
    const target = facts.declarations.get(decl);
    const caller = facts.declarations.get(fn);
    const leaf = target?.aggregateLeaf ?? target?.numericLeaf;
    if (!caller || !leaf?.result || ("tree" in leaf && leaf.tree)) continue;
    if (conditionalPublication(fn, call, leaf.result.fields, info)) {
      caller.deferredResult = span(call);
      versioned.add(fn);
    }
  }
}

export function lowerLeaves(source: ts.SourceFile, checker: ts.ModuleQueries, ir: ModuleIR,
                            numeric: Numeric, objects: VirtualObjectTable, facts: EscapeFacts) {
  const exported = new Set(ir.exports.map(e => e.id));
  const versioned = new Set<FunctionBody>();
  compileLeaves(source, checker, ir, numeric, objects, facts, exported);
  classifyAllocations(source, checker, ir, numeric, objects, facts, exported, versioned);
  markDeferredResults(source, checker, facts, versioned);
}
