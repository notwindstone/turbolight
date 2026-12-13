import { SourceMap } from "node:module";
import ts from "typescript";
import { at } from "./ir.ts";
import type { AggregateLeaf, NumericLeaf, Site, Span, Unit, Writeback } from "./ir.ts";
import { decodeConstant, LeafOp, WritebackReturnKind } from "./leaf-isa.ts";

type Scope = { end: number; sites: Map<string, Site | null> } | { end: number; scalar: true };
type GeneratedSite = { end: number; pos: number; operation: string; span?: Span };
type CallPlan = Partial<Writeback> & { paths?: string[][]; inlineOnly?: boolean; demands?: { caller: number; mask: string }[]; end: number; pos: number; target: number; entry: number } & (
  | { program?: never; result?: never; inputs?: never }
  | NumericLeaf
  | (Omit<AggregateLeaf, "result"> & { result?: AggregateLeaf["result"]; arity?: number })
);

const scalarOps = new Map([["+", "Add"], ["-", "Sub"], ["*", "Mul"], ["/", "Div"]]);

const SiteVersion = {
  SitesOnly: 1,
  ScalarCalls: 2,
  NumericLeaf: 3,
  PairReturn: 4,
  Aggregate: 5,
  Demands: 6,
  ResultTree: 7,
  Paths: 8,
  PathTransform: 9,
  Writebacks: 10,
} as const;
type SiteVersionValue = (typeof SiteVersion)[keyof typeof SiteVersion];

const SITE_MAGIC: Readonly<Record<SiteVersionValue, string>> = {
  1: "TLS1",
  2: "TLS2",
  3: "TLS3",
  4: "TLS4",
  5: "TLS5",
  6: "TLS6",
  7: "TLS7",
  8: "TLS8",
  9: "TLS9",
  10: "TLSA",
};

function selectSiteVersion(calls: readonly CallPlan[]): SiteVersionValue {
  if (calls.some(c => c.writebacks)) return SiteVersion.Writebacks;
  if (calls.some(c => c.paths && (c.result || c.program?.includes(LeafOp.SelectLessThan))))
    return SiteVersion.PathTransform;
  if (calls.some(c => c.paths)) return SiteVersion.Paths;
  if (calls.some(c => "tree" in c && c.tree)) return SiteVersion.ResultTree;
  if (calls.some(c => c.demands?.length)) return SiteVersion.Demands;
  if (calls.some(c => c.inputs)) return SiteVersion.Aggregate;
  if (calls.some(c => c.result)) return SiteVersion.PairReturn;
  if (calls.some(c => c.program)) return SiteVersion.NumericLeaf;
  if (calls.length) return SiteVersion.ScalarCalls;
  return SiteVersion.SitesOnly;
}

// Match exact source-map segments. Operators usually have no segment of
// their own, but the end of their left operand does, even without whitespace.
export function generatedSites({ ir, javascript, sourceMap, lineStarts }: Unit,
                               ends = new Map<string, number>(), synthetic = new Set<string>(), deferResults = false) {
  if (ir.version !== 1) throw new Error("Unsupported frontend IR version");
  const map = new SourceMap(sourceMap);
  const js = ts.createSourceFile("module.mjs", javascript, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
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
  const deferred = new Set(ir.functions.flatMap(f => f.deferredResult ? [f.deferredResult[0]] : []));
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
        } else if (node.name && synthetic.has(node.name.text)) {
          ends.set(node.name.text, node.end);
          scope = { end: node.end, scalar: true };
        }
      }
    }
    function bind(kind: Site["kind"], anchor: number, pos: number, key?: string) {
      if (!scope) return;
      if ("scalar" in scope) {
        const operation = scalarOps.get(javascript.charAt(pos));
        if (kind === "binary" && operation) result.push({ end: scope.end, pos, operation });
        return;
      }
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
      if (deferResults && ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
          deferred.has(original(node.getStart(js)) ?? -1)) {
        result.push({ end: scope.end, pos: node.getStart(js), operation: "defer-result" });
      }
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
        bind("load", node.name.getStart(js), node.name.getStart(js), node.name.text);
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
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(js, makeScope(javascript.length, ir.moduleSites ?? []));
  return result;
}

// Little-endian, length-prefixed build input. The exact module text prevents
// accidentally applying positions to a different script in the same isolate.
export function encodeSites(javascript: string, sites: GeneratedSite[], calls: CallPlan[] = []) {
  const version = selectSiteVersion(calls);
  const chunks = [Buffer.from(SITE_MAGIC[version])];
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
  if (calls.length) {
    u32(calls.length);
    for (const call of calls) {
      const { end, pos, target, entry, program } = call;
      u32(end);
      u32(pos);
      u32(target);
      u32(entry);
      if (program) {
        if (call.inputs !== undefined) {
          u32(0);
          string(call.inputs);
          string(call.outputs);
        } else {
          u32(call.arity);
        }
        u32(program.length);
        for (const op of program) {
          if (typeof op === "string") {
            u32(LeafOp.Constant);
            chunks.push(decodeConstant(op));
          } else u32(op);
        }
        if (version >= SiteVersion.Demands && call.inputs !== undefined) {
          u32(call.demands?.length ?? 0);
          for (const { caller, mask } of call.demands ?? []) {
            u32(caller);
            string(mask);
          }
          if (version >= SiteVersion.ResultTree) {
            u32(Number(!!call.inlineOnly));
            u32(call.tree?.length ?? 0);
            for (const { keys, refs } of call.tree ?? []) {
              u32(keys.length);
              for (const [i, key] of keys.entries()) {
                string(key);
                u32(at(refs, i) >>> 0);
              }
            }
          }
          if (version >= SiteVersion.Paths) {
            u32(call.paths?.length ?? 0);
            for (const path of call.paths ?? []) {
              u32(path.length);
              for (const key of path) string(key);
            }
          }
          if (version >= SiteVersion.Writebacks) {
            u32(call.writebacks?.length ?? 0);
            if (call.writebacks?.length && call.returns) {
              u32(WritebackReturnKind[call.returns]);
              for (const index of call.writebacks) u32(index);
            }
          }
        }
      }
    }
  }
  return Buffer.concat(chunks);
}

// Append sibling functions without shifting the original source-map segments.
// Each field order has its own signature. Keep the public object-taking entry
// and its bytecode intact for ordinary calls and deoptimization.
export function prepareSites(unit: Unit, names: string[], enabled: boolean, unboxed = false, prune = true) {
  const { ir, javascript } = unit;
  const selected = new Set(ir.exports.filter(e => names.includes(e.name)).map(e => e.id));
  const entries = new Map<string, string>();
  const reserved = new Set(names);
  function reserve(node: ts.Node) {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) reserved.add(node.text);
    ts.forEachChild(node, reserve);
  }
  let code = "";
  let serial = 0;
  for (const a of ir.allocations) {
    if (!enabled || !a.caller || !selected.has(a.caller)) continue;
    if (unboxed && a.program) {
      a.unboxed = true;
      continue;
    }
    if (a.inputs !== undefined) continue;
    const key = JSON.stringify([a.target, a.fields]);
    let name = entries.get(key);
    if (!name) {
      if (names.length >= 4096) {
        a.reason = "entry-limit";
        continue;
      }
      if (!entries.size) reserve(ts.createSourceFile("module.mjs", javascript, ts.ScriptTarget.ESNext));
      do { name = "__tl_scalar_" + serial++; } while (reserved.has(name));
      const params = a.fields.map((_, i) => "$" + i);
      code += `export function ${name}(${params.join(", ")}) { return ${a.body}; }\n`;
      entries.set(key, name);
      names.push(name);
    }
    a.entry = name;
  }
  const applyEdits = (baseText: string, baseStart: number, edits: { start: number; end: number; text: string }[]) => {
    const sorted = [...edits].sort((a, b) => b.start - a.start);
    let out = baseText;
    for (const e of sorted) {
      out = out.slice(0, e.start - baseStart) + e.text + out.slice(e.end - baseStart);
    }
    return out;
  };
  const specEntries = new Map<string, { specName: string; targetName: string; paramIndex: number; callback: string; paramName: string; callSites: { caller: string; anchor: number; span: Span }[] }>();
  const fuseEntries = new Map<string, { fuseName: string; target: string; targetName: string }>();
  if (ir.callbackSpecs?.length || ir.fusions?.length) {
    const jsAst = ts.createSourceFile("module.mjs", javascript, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
    const fnDeclsJs = new Map<string, ts.FunctionDeclaration>();
    for (const stmt of jsAst.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        fnDeclsJs.set(stmt.name.text, stmt);
      }
    }
    for (const spec of ir.callbackSpecs ?? []) {
      if (!selected.has(spec.target) || names.length >= 4096) continue;
      const fnNode = fnDeclsJs.get(spec.targetName);
      if (!fnNode?.name || !fnNode.body) continue;
      const key = `${spec.targetName}:${spec.paramIndex}:${spec.callback}`;
      if (specEntries.has(key)) continue;
      const specName = `__tl_spec_${spec.targetName}_${spec.callback}`;
      if (reserved.has(specName)) continue;
      reserved.add(specName);
      const edits: { start: number; end: number; text: string }[] = [
        { start: fnNode.name.getStart(jsAst), end: fnNode.name.end, text: specName },
      ];
      const walkCalls = (n: ts.Node) => {
        if (ts.isFunctionLike(n) && n !== fnNode) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) &&
            n.expression.text === spec.paramName) {
          edits.push({ start: n.expression.getStart(jsAst), end: n.expression.end, text: spec.callback });
        }
        ts.forEachChild(n, walkCalls);
      };
      walkCalls(fnNode.body);
      code += applyEdits(fnNode.getText(jsAst), fnNode.getStart(jsAst), edits) + "\n";
      names.push(specName);
      specEntries.set(key, { ...spec, specName });
    }
    for (const fusion of ir.fusions ?? []) {
      if (!selected.has(fusion.target) || names.length >= 4096) continue;
      const fnNode = fnDeclsJs.get(fusion.targetName);
      if (!fnNode?.name || !fnNode.body || fusion.sites.length !== 1) continue;
      const retStmt = fnNode.body.statements.find(ts.isReturnStatement);
      if (!retStmt) continue;
      const fuseName = `__tl_fuse_${fusion.targetName}`;
      if (reserved.has(fuseName)) continue;
      reserved.add(fuseName);
      const edits = [
        { start: fnNode.name.getStart(jsAst), end: fnNode.name.end, text: fuseName },
        { start: retStmt.getStart(jsAst), end: retStmt.end, text: fusion.sites[0].replacement },
      ];
      code += applyEdits(fnNode.getText(jsAst), fnNode.getStart(jsAst), edits) + "\n";
      names.push(fuseName);
      fuseEntries.set(fusion.target, { fuseName, target: fusion.target, targetName: fusion.targetName });
    }
  }
  if (code) unit.javascript = javascript.replace(/\/\/# sourceMappingURL=.*$/, match => code + match);
  const ends = new Map<string, number>();
  const sites = generatedSites(unit, ends, new Set([
    ...entries.values(),
    ...[...specEntries.values()].map(s => s.specName),
    ...[...fuseEntries.values()].map(f => f.fuseName),
  ]), enabled && unboxed);
  // Emit redirect-call hints at each caller site for monomorphized callback specs and fusions.
  if (specEntries.size || fuseEntries.size) {
    const jsAst2 = ts.createSourceFile("module.mjs", unit.javascript, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
    for (const spec of specEntries.values()) {
      for (const cs of spec.callSites) {
        const callerEnd = ends.get(cs.caller);
        if (callerEnd === undefined) continue;
        const findCall = (n: ts.Node) => {
          if (ts.isFunctionDeclaration(n) && n.end === callerEnd && n.body) {
            const walkBody = (x: ts.Node) => {
              if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) &&
                  x.expression.text === spec.targetName &&
                  x.arguments[spec.paramIndex] &&
                  ts.isIdentifier(x.arguments[spec.paramIndex]) &&
                  (x.arguments[spec.paramIndex] as ts.Identifier).text === spec.callback) {
                sites.push({
                  end: callerEnd,
                  pos: x.getStart(jsAst2),
                  operation: `redirect-call:${spec.specName}:${spec.paramIndex}:${spec.callback}`,
                });
              }
              ts.forEachChild(x, walkBody);
            };
            walkBody(n.body);
            return;
          }
          ts.forEachChild(n, findCall);
        };
        findCall(jsAst2);
      }
    }
    for (const fuse of fuseEntries.values()) {
      const walkAll = (n: ts.Node, curEnd: number) => {
        if (ts.isFunctionDeclaration(n) && n.body) {
          curEnd = n.end;
          if (n.name?.text === fuse.fuseName) return;
        }
        if (curEnd > 0 && ts.isCallExpression(n) && ts.isIdentifier(n.expression) &&
            n.expression.text === fuse.targetName) {
          sites.push({
            end: curEnd,
            pos: n.getStart(jsAst2),
            operation: `redirect-call:${fuse.fuseName}:-1:`,
          });
        }
        ts.forEachChild(n, child => walkAll(child, curEnd));
      };
      walkAll(jsAst2, 0);
    }
  }
  const calls: CallPlan[] = [];
  if (enabled) {
    const deferred = new Set(ir.allocations.filter(a => a.deferred).map(a => a.span[0]));
    const starts = new Set<number>();
    if (unboxed) {
      for (const a of ir.allocations)
        for (const id of a.argumentObjects ?? []) starts.add(at(ir.virtualObjects.objects, id).span[0]);
    } else {
      // Preserve actual initializer evaluation inside inlined transforms.
      for (const fn of ir.functions) {
        const leaf = fn.aggregateLeaf;
        if (!leaf?.paths || !selected.has(fn.id)) continue;
        const [start, end] = leaf.result.span;
        for (const object of ir.virtualObjects.objects)
          if (object.owner === fn.id && object.span[0] >= start && object.span[1] <= end)
            starts.add(object.span[0]);
      }
    }
    for (const site of sites) {
      if (site.span && deferred.has(site.span[0]))
        site.operation = site.operation.replace(/^literal:/, "deferred:");
      else if (site.span && starts.has(site.span[0]))
        site.operation = site.operation.replace(/^literal:/, "argument:");
    }
    for (const fn of ir.functions) {
      const target = ends.get(fn.id);
      if (!selected.has(fn.id) || target === undefined) continue;
      if (unboxed && fn.mutationLeaf)
        calls.push({ end: 0, pos: 0, target, entry: 0, ...fn.mutationLeaf });
      if (unboxed && fn.pathLeaf)
        calls.push({ end: 0, pos: 0, target, entry: 0, ...fn.pathLeaf });
      if (!unboxed && (!fn.aggregateLeaf?.tree || fn.aggregateLeaf.paths)) continue;
      const leaf = fn.aggregateLeaf ?? fn.numericLeaf;
      if (leaf) {
        const { result } = leaf;
        let pos = 0;
        if (result) {
          const literal = sites.find(s => s.end === target && s.span?.[0] === result.span[0] &&
            s.operation.split("|")[0] === "literal:" + result.fields.join(","));
          if (!literal) continue;
          pos = literal.pos;
        }
        const demands = prune && fn.resultDemand?.flatMap(({ caller, mask }) => {
          const end = ends.get(caller);
          return end && selected.has(caller) ? [{ caller: end, mask }] : [];
        });
        calls.push({ end: 0, pos, target, entry: 0, ...leaf, ...(!unboxed && { inlineOnly: true }), ...(demands && { demands }) });
      }
    }
  }
  for (const a of ir.allocations) {
    if (!a.caller || (!a.entry && !a.unboxed)) continue;
    const literal = sites.find(s => s.end === ends.get(a.caller) && s.span?.[0] === a.span[0] &&
      s.operation.split("|")[0] === "literal:" + a.fields.join(","));
    const target = ends.get(a.target), entry = a.entry && ends.get(a.entry);
    if (literal && target && a.unboxed && a.program) {
      const plan = { end: literal.end, pos: literal.pos, target, entry: 0,
        arity: a.fields.length, program: a.program };
      calls.push(a.inputs === undefined ? plan : { ...plan, inputs: a.inputs, outputs: a.outputs });
    } else if (literal && target && entry) calls.push({ end: literal.end, pos: literal.pos, target, entry });
    else a.reason = "unbound-site";
  }
  return { sites, calls };
}
