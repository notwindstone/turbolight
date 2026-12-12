import ts from "typescript";

// The frontend describes an allocation site. Every dynamic evaluation gets
// a fresh identity. Bytecode owns sequencing, control flow and frame states.
export function createVirtualObjects(source, checker, ir, id, numeric) {
  const shapes = [], objects = [], values = [];
  ir.virtualObjects = { version: 1, shapes, objects, values };
  const layouts = new Map(), byNode = new Map();
  const span = n => [n.getStart(source), n.end];

  function typeOf(n) {
    if (numeric(n)) return "number";
    const type = checker.getTypeAtLocation(n);
    const members = type.isUnion() ? type.types : [type];
    for (const [kind, mask] of [["boolean", ts.TypeFlags.BooleanLike],
      ["string", ts.TypeFlags.StringLike], ["reference", ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive]]) {
      if (members.every(t => t.flags & mask)) return kind;
    }
    return "unknown";
  }

  function parameterIndex(n, owner) {
    if (!ts.isIdentifier(n) || !owner) return -1;
    const symbol = ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return owner.parameters.indexOf(symbol?.valueDeclaration);
  }

  function value(node, owner) {
    const n = ts.skipParentheses(node);
    const type = typeOf(n);
    const index = parameterIndex(n, owner);
    let operation;
    if (index >= 0) operation = { op: "parameter", index };
    else if (ts.isNumericLiteral(n)) operation = { op: "number", text: n.text };
    else if (ts.isStringLiteral(n)) operation = { op: "string", text: n.text };
    else if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword)
      operation = { op: "boolean", value: n.kind === ts.SyntaxKind.TrueKeyword };
    else if (ts.isBinaryExpression(n) && type === "number" &&
        numeric(n.left) && numeric(n.right) && ["+", "-", "*", "/"].includes(n.operatorToken.getText(source))) {
      operation = { op: "binary", operator: n.operatorToken.getText(source),
        left: value(n.left, owner), right: value(n.right, owner) };
    } else {
      // Preserve the actual bytecode value even for expressions with effects.
      operation = { op: "evaluate" };
    }
    return values.push({ type, span: span(node), ...operation }) - 1;
  }

  function declare(node, owner) {
    const keys = [], initializers = [], seen = new Set();
    for (const p of node.properties) {
      if ((!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) ||
          !ts.isIdentifier(p.name) || p.name.text === "__proto__" || seen.has(p.name.text))
        return;
      seen.add(p.name.text);
      keys.push(p.name.text);
      initializers.push(ts.isPropertyAssignment(p) ? p.initializer : p.name);
    }
    const key = JSON.stringify(keys);
    if (!layouts.has(key)) {
      layouts.set(key, shapes.length);
      shapes.push({ prototype: "Object", keys });
    }
    const object = { id: objects.length, owner: owner ? id(owner) : ir.moduleId,
      span: span(node), shape: layouts.get(key), fields: initializers.map(n => value(n, owner)),
      aliases: [], uses: [] };
    objects.push(object);
    byNode.set(node, object);
    return object;
  }

  function fields(object) {
    return shapes[object.shape].keys.map((name, i) => ({
      name, value: values[object.fields[i]],
    }));
  }

  function recordUses(node, info) {
    const object = byNode.get(node);
    if (!object) return;
    object.aliases = info.aliases.map(span);
    const keys = shapes[object.shape].keys;
    for (const use of info.uses) {
      const parent = use.parent;
      let operation = { op: "materialize", span: span(use) };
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

  return { declare, lookup: node => byNode.get(node), fields, recordUses };
}

// Lower closed return recipes to the compact numeric ABI or typed TLS5.
// Tagged fields may only forward existing inputs. Computations that could
// need a JS conversion or a heap reference keep their original JS call.
export function returnLeaf(ir, object, inputs) {
  if (!object || !object.fields.length || object.fields.length > 252) return;
  const { values, shapes } = ir.virtualObjects;
  const outputs = object.fields.map(i => values[i].type === "number" ? "D" : "T").join("");
  const compact = inputs.length <= 8 && !inputs.includes("T") && outputs === "DD";
  const program = [];
  let depth = 0;
  function emit(index) {
    const value = values[index];
    if (value.type !== "number" && value.op !== "parameter") return false;
    if (value.op === "binary") {
      if (!emit(value.left) || !emit(value.right)) return false;
      program.push(9 + "+-*/".indexOf(value.operator));
      --depth;
    } else if (value.op === "parameter") {
      if (inputs[value.index] !== (value.type === "number" ? "D" : "T")) return false;
      program.push(value.index + (compact ? 0 : 16));
      ++depth;
    } else if (value.op === "number") {
      const bits = Buffer.alloc(8);
      bits.writeDoubleLE(Number(value.text));
      program.push(bits.toString("hex"));
      ++depth;
    } else return false;
    return compact ? depth <= 6 && program.length <= 128 : program.length < 32768;
  }
  for (const index of object.fields) {
    if (!emit(index)) return;
    if (!compact) program.push(13);
  }
  return { program, ...(compact ? {} : { inputs, outputs }), result: { object: object.id, fields: shapes[object.shape].keys, span: object.span } };
}
