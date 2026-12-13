import ts from "typescript";
import { unwrap, type FunctionId, type Numeric } from "./ast.ts";
import type { UseInfo } from "./escape.ts";
import { at, type AggregateLeaf, type ModuleIR, type NumericLeaf, type ObjectUse, type ObjectRecipe,
  type Program, type Recipe, type Span, type ValueType, type VirtualObject } from "./ir.ts";
import { binaryOpFor, encodeConstant, inputOp, isBinaryOperator, LeafLimit, LeafOp, RecipeRef } from "./leaf-isa.ts";

type Owner = ts.FunctionDeclaration | undefined;

// The frontend describes an allocation site. Every dynamic evaluation gets
// a fresh identity. Bytecode owns sequencing, control flow and frame states.
export function createVirtualObjects(source: ts.SourceFile, checker: ts.TypeChecker,
                                     ir: ModuleIR, id: FunctionId, numeric: Numeric) {
  const { shapes, objects, values } = ir.virtualObjects;
  const expressions: ts.Expression[] = [];
  const layouts = new Map<string, number>();
  const byNode = new Map<ts.ObjectLiteralExpression, VirtualObject>();
  const span = (n: ts.Node): Span => [n.getStart(source), n.end];

  function typeOf(n: ts.Node): ValueType {
    if (numeric(n)) return "number";
    const type = checker.getTypeAtLocation(n);
    const members = type.isUnion() ? type.types : [type];
    for (const [kind, mask] of [["boolean", ts.TypeFlags.BooleanLike],
      ["string", ts.TypeFlags.StringLike], ["reference", ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive]] as const) {
      if (members.every(t => t.flags & mask)) return kind;
    }
    return "unknown";
  }

  function parameterIndex(n: ts.Expression, owner: Owner) {
    if (!ts.isIdentifier(n) || !owner) return -1;
    const symbol = ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return owner.parameters.findIndex(p => p === symbol?.valueDeclaration);
  }

  function value(node: ts.Expression, owner: Owner): number {
    const n = unwrap(node);
    const type = typeOf(n);
    const index = parameterIndex(n, owner);
    let operation: Recipe;
    const operator = ts.isBinaryExpression(n) ? n.operatorToken.getText(source) : "";
    const child = ts.isObjectLiteralExpression(n) && byNode.get(n);
    if (child) operation = { op: "object", object: child.id };
    else if (index >= 0) operation = { op: "parameter", index };
    else if (ts.isNumericLiteral(n)) operation = { op: "number", text: n.text };
    else if (ts.isStringLiteral(n)) operation = { op: "string", text: n.text };
    else if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword)
      operation = { op: "boolean", value: n.kind === ts.SyntaxKind.TrueKeyword };
    else if (ts.isBinaryExpression(n) && type === "number" &&
        numeric(n.left) && numeric(n.right) && isBinaryOperator(operator)) {
      operation = { op: "binary", operator,
        left: value(n.left, owner), right: value(n.right, owner) };
    } else {
      // Preserve the actual bytecode value even for expressions with effects.
      operation = { op: "evaluate" };
    }
    expressions.push(node);
    return values.push({ type, span: span(node), ...operation }) - 1;
  }

  function declare(node: ts.ObjectLiteralExpression, owner: Owner) {
    const keys = [], initializers = [], seen = new Set<string>();
    for (const p of node.properties) {
      if ((!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) ||
          !ts.isIdentifier(p.name) || p.name.text === "__proto__" || seen.has(p.name.text))
        return;
      seen.add(p.name.text);
      keys.push(p.name.text);
      initializers.push(ts.isPropertyAssignment(p) ? p.initializer : p.name);
    }
    const key = JSON.stringify(keys);
    let shape = layouts.get(key);
    if (shape === undefined) {
      shape = shapes.length;
      layouts.set(key, shape);
      shapes.push({ prototype: "Object", keys });
    }
    const object: VirtualObject = { id: objects.length, owner: owner ? id(owner) : ir.moduleId,
      span: span(node), shape, fields: initializers.map(n => value(n, owner)),
      aliases: [], uses: [] };
    objects.push(object);
    byNode.set(node, object);
    return object;
  }

  function fields(object: VirtualObject) {
    return at(shapes, object.shape).keys.map((name, i) => ({
      name, value: at(values, at(object.fields, i)),
    }));
  }

  function recordUses(node: ts.ObjectLiteralExpression, info: UseInfo) {
    const object = byNode.get(node);
    if (!object) return;
    object.aliases = info.aliases.map(span);
    const keys = at(shapes, object.shape).keys;
    for (const use of info.uses) {
      const parent = use.parent;
      let operation: ObjectUse = { op: "materialize", span: span(use) };
      if (ts.isPropertyAccessExpression(parent) && parent.expression === use) {
        const field = keys.indexOf(parent.name.text);
        const outer = parent.parent;
        if (field >= 0 && ts.isBinaryExpression(outer) && outer.left === parent &&
            outer.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          operation = { op: "store", field, span: span(parent), valueSpan: span(outer.right) };
        } else if (field >= 0 && !info.writes.has(parent.name.text) &&
                   !info.effects.has("unknown-receiver")) {
          operation = { op: "load", field, span: span(parent) };
        }
      } else if (ts.isReturnStatement(parent)) {
        operation = { op: "return", span: span(use) };
      } else if (ts.isCallExpression(parent)) {
        const edge = info.edges.find(e => e.call === parent && e.argument === use);
        if (edge) operation = { op: "argument", target: edge.target.id,
          parameter: edge.index, span: span(use) };
      }
      object.uses.push(operation);
    }
    object.uses.sort((a, b) => a.span[0] - b.span[0]);
    object.effects = [...info.effects].sort();
  }

  return { declare, expression: (i: number) => at(expressions, i), lookup: (node: ts.ObjectLiteralExpression) => byNode.get(node), fields, recordUses };
}

// Postorder preserves separate identities for siblings with the same shape.
// Negative references name earlier objects, nonnegative ones name scalars.
export function flatten(ir: ModuleIR, root: VirtualObject) {
  const { values, shapes, objects } = ir.virtualObjects;
  const tree: ObjectRecipe[] = [];
  const scalars: number[] = [];
  const paths: string[] = [];
  let budget: number = LeafLimit.MaxTreeFields;
  function collect(object: VirtualObject, prefix: string, depth: number): number | undefined {
    const keys = at(shapes, object.shape).keys;
    if (!keys.length || keys.length > LeafLimit.MaxAggregateFields ||
        depth > LeafLimit.MaxPathDepth || (budget -= keys.length) < 0) return;
    const refs: number[] = [];
    for (const [i, index] of object.fields.entries()) {
      const field = at(values, index);
      const path = prefix + at(keys, i);
      if (field.op === "object") {
        const child = collect(at(objects, field.object), path + ".", depth + 1);
        if (child === undefined) return;
        refs.push(child);
      } else if (field.op === "boolean") {
        refs.push(field.value ? RecipeRef.True : RecipeRef.False);
      } else {
        refs.push(scalars.length);
        paths.push(path);
        scalars.push(index);
      }
    }
    if (tree.length >= LeafLimit.MaxAggregateFields) return;
    return -tree.push({ keys, refs });
  }
  if (collect(root, "", 0) === undefined || !scalars.length || scalars.length > LeafLimit.MaxAggregateFields) return;
  const structured = tree.length > 1 || scalars.length !== root.fields.length;
  return { tree: structured ? tree : undefined, scalars, paths };
}

// Lower closed return recipes to the compact numeric ABI or typed TLS5.
// Tagged fields may only forward existing inputs. Computations that could
// need a JS conversion or a heap reference keep their original JS call.
export function returnLeaf(ir: ModuleIR, object: VirtualObject, inputs: string,
                           layout: NonNullable<ReturnType<typeof flatten>>, specialize: boolean):
    AggregateLeaf | Omit<NumericLeaf, "arity"> | undefined {
  const { scalars, tree } = layout;
  const { values, shapes } = ir.virtualObjects;
  const outputs = scalars.map(i => at(values, i).type === "number" ? "D" : "T").join("");
  const compact = !tree && !specialize && inputs.length <= LeafLimit.MaxCompactInputs && !inputs.includes("T") && outputs === "DD";
  const program: Program = [];
  let depth = 0;
  function emit(index: number): boolean {
    const value = at(values, index);
    if (value.type !== "number" && value.op !== "parameter") return false;
    if (value.op === "binary") {
      if (!emit(value.left) || !emit(value.right)) return false;
      program.push(binaryOpFor(value.operator));
      --depth;
    } else if (value.op === "parameter") {
      if (inputs[value.index] !== (value.type === "number" ? "D" : "T")) return false;
      program.push(inputOp(value.index, compact));
      ++depth;
    } else if (value.op === "number") {
      program.push(encodeConstant(Number(value.text)));
      ++depth;
    } else return false;
    return compact
      ? depth <= LeafLimit.MaxCompactStackDepth && program.length <= LeafLimit.MaxCompactProgram
      : program.length < LeafLimit.MaxAggregateProgram;
  }
  for (const index of scalars) {
    if (!emit(index)) return;
    if (!compact) program.push(LeafOp.Result);
  }
  const result = { object: object.id, fields: at(shapes, object.shape).keys, span: object.span };
  return compact ? { program, result } : { program, inputs, outputs, result, ...(tree && { tree }) };
}
