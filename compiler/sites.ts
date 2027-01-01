import { SourceMap } from "node:module";
import * as ts from "./typescript.ts";
import type { Site, Span, Unit } from "./ir.ts";

type Scope = { end: number; sites: Map<string, Site | null> };
type GeneratedSite = { end: number; pos: number; operation: string; span?: Span };
type Declaration = {
  end: number;
  parameters: string;
};
type CallPolicy = { prune: boolean; mode: "inline" | "unboxed" | "tagged" };
type CallHints = CallPolicy & { declarations: Declaration[] };

// Match exact source-map segments. Operators usually have no segment of
// their own, but the end of their left operand does, even without whitespace.
export function generatedSites({ ir, javascript, sourceMap, lineStarts }: Unit,
                               ends = new Map<string, number>(), parser?: ts.API) {
  if (ir.version !== 2) throw new Error("Unsupported frontend IR version");
  const map = new SourceMap(sourceMap);
  // Release each file's remote lease before parsing the next module.
  using file = parser?.createSourceFile(sourceMap.file, javascript);
  const js = file?.sourceFile ?? ts.parseJavaScript(javascript);
  function original(pos: number) {
    const { line, character } = js.getLineAndCharacterOfPosition(pos);
    const e = map.findEntry(line, character);
    if ("generatedLine" in e && e.generatedLine === line && e.generatedColumn === character && e.originalLine != null) {
      const start = lineStarts[e.originalLine];
      if (start !== undefined) return start + e.originalColumn;
    }
    return undefined;
  }
  const functions = new Map(ir.functions.map(f => [f.span[1], f]));
  const result: GeneratedSite[] = [];
  function makeScope(end: number, list: Site[]): Scope {
    const sites = new Map<string, Site | null>();
    for (const site of list) {
      const key = site.kind + ":" + site.anchor;
      sites.set(key, sites.has(key) ? null : site);
    }
    return { end, sites };
  }
  function visit(node: ts.Node, scope: Scope | undefined) {
    if (ts.isFunctionLike(node)) {
      scope = undefined;
      if (ts.isFunctionDeclaration(node) && node.body) {
        const position = original(node.end);
        const fn = position === undefined ? undefined : functions.get(position);
        if (fn && node.name?.text === fn.name) {
          ends.set(fn.id, node.end);
          scope = makeScope(node.end, fn.sites);
        }
      }
    }
    function bind(kind: Site["kind"], anchor: number, pos: number, key?: string) {
      if (!scope) return;
      const site = scope.sites.get(kind + ":" + original(anchor));
      if (!site || ("key" in site && site.key !== key)) return;
      let operation;
      if (site.kind === "allocation") {
        operation = "literal:" + site.fields.map(f => f.name).join(",");
        const layout = site.fields.map(f => f.prediction === "Double" ? "D" : "T").join("");
        if (layout.includes("T")) operation += "|" + layout;
      } else if (site.kind === "empty-array") {
        operation = "empty-array:" + site.elementsKind;
      } else if (site.kind === "for-of") {
        operation = "for-of:" + site.arrayKind;
      } else if (site.kind === "call-target") {
        operation = "call-target:" + site.target;
      } else if (site.kind === "element-load" || site.kind === "element-store") {
        if (!site.prediction) return;
        operation = site.kind === "element-load"
          ? "elem-load:" + site.typedArray
          : site.op ? `elem-compound:${site.typedArray}:${site.op}` : "elem-store:" + site.typedArray;
      } else if (site.kind === "load" || site.kind === "store") {
        if (site.kind === "load" && site.builtinMethod) {
          operation = "load-method:" + site.builtinMethod;
        } else {
          if (!site.prediction) return;
          operation = site.kind + ":" + site.key + (site.receiverShape ? "@" + site.receiverShape : "");
        }
      } else {
        if (!site.prediction || !("op" in site) || !site.op) return;
        operation = site.prediction === "String" ? site.op + ":String" : site.op;
      }
      result.push({ end: scope.end, pos, operation, span: site.span });
    }
    if (scope) {
      if (ts.isCallExpression(node)) {
        bind("call-target", node.getStart(js), node.getStart(js));
      }
      if (ts.isForOfStatement(node)) {
        bind("for-of", node.expression.getStart(js), node.expression.getStart(js));
      }
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.getStart(js);
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
          bind("store", node.left.end, op, node.left.name.text);
        } else if (ts.isElementAccessExpression(node.left)) {
          bind("element-store", node.left.end, op);
          bind("binary", node.left.end, op);
          bind("compare", node.left.end, op);
        } else {
          bind("binary", node.left.end, op);
          bind("compare", node.left.end, op);
        }
      } else if (ts.isPropertyAccessExpression(node)) {
        const namePos = node.name.getStart(js);
        bind("load", namePos, namePos, node.name.text);
        if (ts.isCallExpression(node.expression)) {
          const dot = javascript.indexOf(".", node.expression.end);
          if (dot >= 0 && dot < namePos) bind("load", namePos, dot, node.name.text);
        }
      } else if (ts.isElementAccessExpression(node)) {
        const bracket = javascript.indexOf("[", node.expression.end);
        if (bracket >= 0) bind("element-load", node.expression.end, bracket);
      } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
        bind("unary", node.getStart(js), node.getStart(js));
      } else if (ts.isArrayLiteralExpression(node)) {
        if (node.elements.length === 0) bind("empty-array", node.getStart(js), node.getStart(js));
      } else if (ts.isObjectLiteralExpression(node)) {
        // Ignition attributes a directly returned literal to the return
        // statement. Keep the literal anchor for the TypeScript source map.
        let parent: ts.Node = node.parent;
        while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
        const position = ts.isReturnStatement(parent) ? parent : node;
        bind("allocation", node.getStart(js), position.getStart(js));
      }
    }
    node.forEachChild(child => visit(child, scope));
  }
  visit(js, makeScope(javascript.length, ir.moduleSites ?? []));
  return result;
}

// Little-endian, length-prefixed build input. The exact module text prevents
// accidentally applying positions to a different script in the same isolate.
export function encodeSites(javascript: string, sites: GeneratedSite[], calls?: CallHints) {
  const chunks = [Buffer.from(calls ? "TLSC" : "TLS1")];
  function u32(n: number) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    chunks.push(bytes);
  }
  function string(text: string) {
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
  if (calls) {
    string(calls.mode);
    u32(Number(calls.prune));
    u32(calls.declarations.length);
    for (const { end, parameters } of calls.declarations) {
      u32(end);
      string(parameters);
    }
  }
  return Buffer.concat(chunks);
}

// Private call hints describe declarations, never implementations. V8
// resolves the linked closure and checks its bytecode before specializing.
export function prepareSites(unit: Unit, policy?: CallPolicy, parser?: ts.API):
    { sites: GeneratedSite[]; calls?: CallHints } {
  const ends = new Map<string, number>();
  const sites = generatedSites(unit, ends, parser);
  if (!policy) return { sites };
  // A local alias can carry a linked target even when it has no separate
  // native entry. Supply declarations independently of entry selection.
  const exported = new Set(unit.ir.exports.map(e => e.id));
  const declarations: Declaration[] = [];
  for (const fn of unit.ir.functions) {
    if (declarations.length === 4096) break; // TLSC declaration budget.
    const end = ends.get(fn.id);
    if (!exported.has(fn.id) || end === undefined || !fn.parameterTypes.length) continue;
    declarations.push({ end, parameters: fn.parameterTypes.map(t => t === "Number" ? "D" : "T").join("") });
  }
  return { sites, calls: { ...policy, declarations } };
}
