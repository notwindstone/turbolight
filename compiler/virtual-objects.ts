import * as ts from "./typescript.ts";
import { type FunctionId, type Numeric } from "./ast.ts";
import type { UseInfo } from "./escape.ts";
import { at, type ModuleIR, type ObjectUse, type Span, type ValueType, type VirtualObject } from "./ir.ts";

type Owner = ts.FunctionDeclaration | undefined;

// The frontend describes an allocation site. Every dynamic evaluation gets
// a fresh identity. Bytecode owns sequencing, control flow and frame states.
export function createVirtualObjects(source: ts.SourceFile, checker: ts.ModuleQueries,
                                     ir: ModuleIR, id: FunctionId, numeric: Numeric) {
  const { shapes, objects, values } = ir.virtualObjects;
  const layouts = new Map<string, number>();
  const byNode = new Map<ts.ObjectLiteralExpression, VirtualObject>();
  const span = (n: ts.Node): Span => [n.getStart(source), n.end];

  function typeOf(n: ts.Node): ValueType {
    if (numeric(n)) return "number";
    const type = checker.getTypeAtLocation(n);
    const members = type.isUnionType() ? type.getTypes() : [type];
    for (const [kind, mask] of [["boolean", ts.TypeFlags.BooleanLike],
      ["string", ts.TypeFlags.StringLike], ["reference", ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive]] as const) {
      if (members.every(t => t.flags & mask)) return kind;
    }
    return "unknown";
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
      span: span(node), shape, fields: initializers.map(n => values.push({ span: span(n), type: typeOf(n) }) - 1),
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

  return { declare, lookup: (node: ts.ObjectLiteralExpression) => byNode.get(node), fields, recordUses };
}
