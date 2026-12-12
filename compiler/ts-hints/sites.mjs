import { SourceMap } from "node:module";
import ts from "typescript";

// Match exact source-map segments. Operators usually have no segment of
// their own, but the end of their left operand does, even without whitespace.
export function generatedSites({ ir, javascript, sourceMap }) {
  if (ir.version !== 1) throw new Error("Unsupported frontend IR version");
  const map = new SourceMap(sourceMap);
  const js = ts.createSourceFile("module.mjs", javascript, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const lines = ts.computeLineStarts(sourceMap.sourcesContent[0]);
  function original(pos) {
    const { line, character } = js.getLineAndCharacterOfPosition(pos);
    const e = map.findEntry(line, character);
    if (e.generatedLine === line && e.generatedColumn === character && e.originalLine != null) {
      return lines[e.originalLine] + e.originalColumn;
    }
  }
  const functions = new Map(ir.functions.map(f => [f.span[1], f]));
  const result = [];
  function makeScope(end, list) {
    const sites = new Map();
    for (const site of list) {
      const key = site.kind + ":" + site.anchor;
      sites.set(key, sites.has(key) ? null : site);
    }
    return { end, sites };
  }
  function visit(node, scope) {
    if (ts.isFunctionLike(node)) {
      scope = undefined;
      if (ts.isFunctionDeclaration(node) && node.body) {
        const fn = functions.get(original(node.end));
        if (fn && node.name?.text === fn.name) {
          scope = makeScope(node.end, fn.sites);
        }
      }
    }
    function bind(kind, anchor, pos, key) {
      const site = scope.sites.get(kind + ":" + original(anchor));
      if (!site || (site.key && site.key !== key)) return;
      let operation;
      if (kind === "allocation") {
        operation = "literal:" + site.fields.map(f => f.name).join(",");
      } else {
        if (!site.prediction) return;
        operation = site.op ?? kind + ":" + key;
      }
      result.push({ end: scope.end, pos, operation, span: site.span });
    }
    if (scope) {
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.getStart(js);
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
          bind("store", node.left.end, op, node.left.name.text);
        } else {
          bind("binary", node.left.end, op);
          bind("compare", node.left.end, op);
        }
      } else if (ts.isPropertyAccessExpression(node)) {
        bind("load", node.name.getStart(js), node.name.getStart(js), node.name.text);
      } else if (ts.isObjectLiteralExpression(node)) {
        bind("allocation", node.getStart(js), node.getStart(js));
      }
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(js, makeScope(javascript.length, ir.moduleSites ?? []));
  return result;
}

// Little-endian, length-prefixed build input. The exact module text prevents
// accidentally applying positions to a different script in the same isolate.
export function encodeSites(javascript, sites) {
  const chunks = [Buffer.from("TLS1")];
  function u32(n) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    chunks.push(bytes);
  }
  function string(text) {
    const bytes = Buffer.from(text);
    u32(bytes.length);
    chunks.push(bytes);
  }
  string(javascript);
  u32(sites.length);
  for (const { end, pos, operation } of sites) {
    u32(end);
    u32(pos);
    string(operation);
  }
  return Buffer.concat(chunks);
}
