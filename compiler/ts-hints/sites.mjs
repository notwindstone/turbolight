import { SourceMap } from "node:module";
import ts from "typescript";

// Match exact source-map segments. Operators usually have no segment of
// their own, but the end of their left operand does, even without whitespace.
export function generatedSites({ ir, javascript, sourceMap }, ends = new Map(), synthetic = new Set()) {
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
          ends.set(fn.id, node.end);
          scope = makeScope(node.end, fn.sites);
        } else if (synthetic.has(node.name?.text)) {
          ends.set(node.name.text, node.end);
          scope = { end: node.end, scalar: true };
        }
      }
    }
    function bind(kind, anchor, pos, key) {
      if (scope.scalar) {
        const operation = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div" }[javascript[pos]];
        if (kind === "binary" && operation) result.push({ end: scope.end, pos, operation });
        return;
      }
      const site = scope.sites.get(kind + ":" + original(anchor));
      if (!site || (site.key && site.key !== key)) return;
      let operation;
      if (kind === "allocation") {
        operation = "literal:" + site.fields.map(f => f.name).join(",");
        const layout = site.fields.map(f => f.prediction === "Double" ? "D" : "T").join("");
        if (layout.includes("T")) operation += "|" + layout;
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
        // Ignition attributes a directly returned literal to the return
        // statement. Keep the literal anchor for the TypeScript source map.
        let parent = node.parent;
        while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
        const position = ts.isReturnStatement(parent) ? parent : node;
        bind("allocation", node.getStart(js), position.getStart(js));
      }
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(js, makeScope(javascript.length, ir.moduleSites ?? []));
  return result;
}

// Little-endian, length-prefixed build input. The exact module text prevents
// accidentally applying positions to a different script in the same isolate.
export function encodeSites(javascript, sites, calls = []) {
  const version = calls.some(c => c.inputs) ? "TLS5" : calls.some(c => c.result) ? "TLS4" :
    calls.some(c => c.program) ? "TLS3" : calls.length ? "TLS2" : "TLS1";
  const chunks = [Buffer.from(version)];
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
  if (calls.length) {
    u32(calls.length);
    for (const { end, pos, target, entry, arity, program, inputs, outputs } of calls) {
      u32(end);
      u32(pos);
      u32(target);
      u32(entry);
      if (program) {
        u32(inputs ? 0 : arity);
        if (inputs) {
          string(inputs);
          string(outputs);
        }
        u32(program.length);
        for (const op of program) {
          if (typeof op === "string") {
            u32(8);
            chunks.push(Buffer.from(op, "hex"));
          } else u32(op);
        }
      }
    }
  }
  return Buffer.concat(chunks);
}

// Append sibling functions without shifting the original source-map segments.
// Each field order has its own signature. Keep the public object-taking entry
// and its bytecode intact for ordinary calls and deoptimization.
export function prepareSites(unit, names, enabled, unboxed = false) {
  const { ir, javascript } = unit;
  const selected = new Set(ir.exports.filter(e => names.includes(e.name)).map(e => e.id));
  const entries = new Map();
  const reserved = new Set(names);
  function reserve(node) {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) reserved.add(node.text);
    ts.forEachChild(node, reserve);
  }
  let code = "";
  let serial = 0;
  for (const a of ir.allocations) {
    if (!enabled || !selected.has(a.caller)) continue;
    if (unboxed && a.program) {
      a.unboxed = true;
      continue;
    }
    if (a.inputs) continue;
    const key = JSON.stringify([a.target, a.fields]);
    if (!entries.has(key)) {
      if (names.length >= 4096) {
        a.reason = "entry-limit";
        continue;
      }
      if (!entries.size) reserve(ts.createSourceFile("module.mjs", javascript, ts.ScriptTarget.ESNext));
      let name;
      do { name = "__tl_scalar_" + serial++; } while (reserved.has(name));
      const params = a.fields.map((_, i) => "$" + i);
      code += `export function ${name}(${params.join(", ")}) { return ${a.body}; }\n`;
      entries.set(key, name);
      names.push(name);
    }
    a.entry = entries.get(key);
  }
  if (code) unit.javascript = javascript.replace(/\/\/# sourceMappingURL=.*$/, match => code + match);
  const ends = new Map();
  const sites = generatedSites(unit, ends, new Set(entries.values()));
  const calls = [];
  if (enabled && unboxed) {
    for (const fn of ir.functions) {
      const leaf = fn.aggregateLeaf ?? fn.numericLeaf;
      if (leaf && selected.has(fn.id) && ends.has(fn.id)) {
        const target = ends.get(fn.id);
        const { result } = leaf;
        let pos = 0;
        if (result) {
          const literal = sites.find(s => s.end === target && s.span?.[0] === result.span[0] &&
            s.operation.split("|")[0] === "literal:" + result.fields.join(","));
          if (!literal) continue;
          pos = literal.pos;
        }
        calls.push({ end: 0, pos, target, entry: 0, ...leaf });
      }
    }
  }
  for (const a of ir.allocations) {
    if (!a.entry && !a.unboxed) continue;
    const literal = sites.find(s => s.end === ends.get(a.caller) && s.span?.[0] === a.span[0] &&
      s.operation.split("|")[0] === "literal:" + a.fields.join(","));
    const target = ends.get(a.target), entry = ends.get(a.entry);
    if (literal && target && a.unboxed) {
      calls.push({ end: literal.end, pos: literal.pos, target, entry: 0,
        arity: a.fields.length, program: a.program, inputs: a.inputs, outputs: a.outputs });
    } else if (literal && target && entry) calls.push({ end: literal.end, pos: literal.pos, target, entry });
    else a.reason = "unbound-site";
  }
  return { sites, calls };
}
