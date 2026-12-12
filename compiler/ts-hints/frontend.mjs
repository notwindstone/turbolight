import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import { createVirtualObjects } from "./virtual-objects.mjs";
import { analyzeEscapes } from "./escape.mjs";
import { builtinSummary } from "./builtins.mjs";

const operations = new Map([
  [ts.SyntaxKind.PlusToken, ["binary", "Add"]],
  [ts.SyntaxKind.MinusToken, ["binary", "Sub"]],
  [ts.SyntaxKind.AsteriskToken, ["binary", "Mul"]],
  [ts.SyntaxKind.SlashToken, ["binary", "Div"]],
  [ts.SyntaxKind.LessThanToken, ["compare", "LessThan"]],
  [ts.SyntaxKind.LessThanEqualsToken, ["compare", "LessThanOrEqual"]],
  [ts.SyntaxKind.GreaterThanToken, ["compare", "GreaterThan"]],
  [ts.SyntaxKind.GreaterThanEqualsToken, ["compare", "GreaterThanOrEqual"]],
]);

function isNumber(type) {
  return !!(type.flags & ts.TypeFlags.NumberLike) ||
    (type.isUnion() && type.types.every(isNumber));
}

const options = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  strict: true,
  sourceMap: true,
  types: [],
  newLine: ts.NewLineKind.LineFeed,
};

export function compileUnit(input) {
  const file = path.resolve(input);
  const program = ts.createProgram([file], options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) {
    throw new Error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost(options)));
  }
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  let javascript, sourceMap;
  const result = program.emit(source, (name, data) => {
    if (name.endsWith(".js")) javascript = data;
    if (name.endsWith(".js.map")) sourceMap = JSON.parse(data);
  });
  if (result.emitSkipped || !javascript || !sourceMap) throw new Error("Expected an emittable .ts file");

  const moduleId = createHash("sha256")
    .update(JSON.stringify([ts.version, options, source.text])).digest("hex");
  const ir = { version: 1, moduleId, typescript: ts.version, shapes: [], functions: [], builtinCalls: [] };
  const span = node => [node.getStart(source), node.end];
  const type = node => checker.getTypeAtLocation(node);
  const numeric = node => isNumber(type(node));

  for (const stmt of source.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const fields = stmt.members.filter(m => ts.isPropertySignature(m) && ts.isIdentifier(m.name))
      .map(m => ({ name: m.name.text, type: checker.typeToString(type(m)) }));
    ir.shapes.push({ name: stmt.name.text, span: span(stmt), fields });
  }

  const id = fn => moduleId + "@" + fn.getStart(source);
  const objects = createVirtualObjects(source, checker, ir, id, numeric);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  ir.exports = [];
  if (moduleSymbol) {
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      const target = symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol) : symbol;
      const decl = target.valueDeclaration;
      if (decl?.parent === source && ts.isFunctionDeclaration(decl) && decl.body && decl.name &&
          !symbol.declarations?.some(d => ts.isExportSpecifier(d) &&
            (d.isTypeOnly || d.parent.parent.isTypeOnly))) {
        ir.exports.push({ name: symbol.name, id: id(decl) });
      }
    }
  }

  function analyze(fn) {
    const sites = [];
    const calls = [];
    if (fn === source) {
      ir.moduleSites = sites;
      ir.moduleCalls = calls;
    } else ir.functions.push({
      id: id(fn), calls,
      name: fn.name.text, span: span(fn), sites,
    });

    function access(node, kind, value) {
      const receiver = node.expression;
      const decl = ts.isIdentifier(receiver) && checker.getSymbolAtLocation(receiver)?.valueDeclaration;
      let binding;
      if (decl && decl.getSourceFile() === source) {
        const owner = ts.findAncestor(decl, ts.isFunctionLike);
        binding = { span: span(decl), captured: owner !== fn };
      }
      sites.push({
        kind, anchor: value ? node.end : node.name.getStart(source), span: span(node), key: node.name.text, binding,
        prediction: numeric(node) && (!value || numeric(value)) ? "Double" : null,
      });
    }

    // Keep evaluation order for the temporary legacy adapter. The spans,
    // including those of unpredicted operations, are the frontend identities.
    function walk(node) {
      if (!node || ts.isFunctionLike(node) || ts.isTypeNode(node)) return;
      if (ts.isCallExpression(node)) {
        const summary = builtinSummary(node, program, checker);
        if (summary) ir.builtinCalls.push({ span: span(node), ...summary });
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const decl = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
        if (decl && ts.isFunctionDeclaration(decl) && decl.body && decl.getSourceFile() === source)
          calls.push({ target: id(decl), span: span(node) });
      }
      if (ts.isForStatement(node)) {
        walk(node.initializer);
        walk(node.condition);
        walk(node.statement);
        walk(node.incrementor);
        return;
      }
      if (ts.isObjectLiteralExpression(node)) {
        ts.forEachChild(node, walk);
        const object = objects.declare(node, fn === source ? undefined : fn);
        const layout = object && objects.fields(object);
        if (layout?.length) {
          sites.push({ kind: "allocation", object: object.id, anchor: node.getStart(source),
            span: object.span, fields: layout.map(({ name, value }, i) =>
              ({ name, span: span(node.properties[i]),
                 prediction: value.type === "number" ? "Double" : "Tagged" })) });
        }
        return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        walk(node.expression);
        access(node, "load");
        return;
      }
      if (ts.isBinaryExpression(node)) {
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(node.left)) {
          walk(node.left.expression);
          walk(node.right);
          access(node.left, "store", node.right);
          return;
        }
        walk(node.left);
        walk(node.right);
        const op = operations.get(node.operatorToken.kind);
        if (op) {
          sites.push({
            kind: op[0], anchor: node.left.end, op: op[1], span: span(node),
            operands: [node.left, node.right].map(n => checker.typeToString(type(n))),
            prediction: numeric(node.left) && numeric(node.right) ? "Number" : null,
          });
        }
        return;
      }
      ts.forEachChild(node, walk);
    }
    walk(fn === source ? source : fn.body);
  }

  function findFunctions(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) analyze(node);
    ts.forEachChild(node, findFunctions);
  }
  analyze(source);
  findFunctions(source);
  analyzeEscapes(source, checker, ir, id, numeric, objects);
  // A local layout is only a candidate. At the access V8 still verifies
  // the actual producer and descriptor before lowering the load or store.
  const taggedKeys = new Set();
  for (const object of ir.virtualObjects.objects) {
    for (const { name, value } of objects.fields(object)) {
      if (value.type !== "number") taggedKeys.add(name);
    }
  }
  for (const sites of [ir.moduleSites, ...ir.functions.map(f => f.sites)]) {
    for (const site of sites) {
      if (site.key && !site.prediction && taggedKeys.has(site.key)) site.prediction = "Tagged";
    }
  }
  // Preserve generated positions when publishing under the driver's fixed name.
  javascript = javascript.replace(/\/\/# sourceMappingURL=.*$/, "//# sourceMappingURL=module.mjs.map");
  sourceMap.file = "module.mjs";
  sourceMap.sources = [path.basename(file)];
  sourceMap.sourcesContent = [source.text];
  return { ir, javascript, sourceMap };
}

// Follow direct lexical call edges only. Runtime dispatch still observes
// binding changes. Each declaration gets one native body, even in a cycle.
export function reachableExports(ir, requested) {
  const functions = new Map(ir.functions.map(f => [f.id, f]));
  const bindings = new Map(ir.exports.map(e => [e.name, e.id]));
  const exported = new Map(ir.exports.map(e => [e.id, e.name]));
  const selected = new Set(requested.map(name => bindings.get(name)));
  const result = [...requested];
  const pending = [...ir.moduleCalls.map(c => c.target), ...selected];
  const visited = new Set();
  for (const id of pending) {
    if (visited.has(id)) continue;
    visited.add(id);
    if (!selected.has(id) && exported.has(id)) result.push(exported.get(id));
    for (const call of functions.get(id)?.calls ?? []) pending.push(call.target);
  }
  return result;
}
