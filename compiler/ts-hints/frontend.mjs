import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";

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
  const ir = { version: 1, moduleId, typescript: ts.version, shapes: [], functions: [] };
  const span = node => [node.getStart(source), node.end];
  const type = node => checker.getTypeAtLocation(node);
  const numeric = node => isNumber(type(node));

  for (const stmt of source.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const fields = stmt.members.filter(m => ts.isPropertySignature(m) && ts.isIdentifier(m.name))
      .map(m => ({ name: m.name.text, type: checker.typeToString(type(m)) }));
    ir.shapes.push({ name: stmt.name.text, span: span(stmt), fields });
  }

  function analyze(fn) {
    const sites = [];
    ir.functions.push({
      id: moduleId + "@" + fn.getStart(source),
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
      if (ts.isForStatement(node)) {
        walk(node.initializer);
        walk(node.condition);
        walk(node.statement);
        walk(node.incrementor);
        return;
      }
      if (ts.isObjectLiteralExpression(node)) {
        ts.forEachChild(node, walk);
        if (node.properties.length && node.properties.every(p =>
          ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) &&
          p.name.text !== "__proto__" && numeric(p.initializer))) {
          sites.push({ kind: "allocation", anchor: node.getStart(source), span: span(node), fields: node.properties.map(p =>
            ({ name: p.name.text, span: span(p), prediction: "Double" })) });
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
    walk(fn.body);
  }

  function findFunctions(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) analyze(node);
    ts.forEachChild(node, findFunctions);
  }
  findFunctions(source);
  // Preserve generated positions when publishing under the driver's fixed name.
  javascript = javascript.replace(/\/\/# sourceMappingURL=.*$/, "//# sourceMappingURL=module.mjs.map");
  sourceMap.file = "module.mjs";
  sourceMap.sources = [path.basename(file)];
  sourceMap.sourcesContent = [source.text];
  return { ir, javascript, sourceMap };
}
