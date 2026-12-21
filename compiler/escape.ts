import * as ts from "./typescript.ts";
import { hasBody, ownerOf, symbolOf, type FunctionBody, type FunctionId, type Numeric } from "./ast.ts";
import { at, type FunctionIR, type ModuleIR, type Summary } from "./ir.ts";
import { LeafLimit } from "./leaf-isa.ts";
import { lowerLeaves } from "./leaves.ts";
import { merge, SummaryGraph } from "./summaries.ts";
import type { createVirtualObjects } from "./virtual-objects.ts";

export interface Edge {
  prefix: string;
  target: FunctionIR;
  declaration: FunctionBody;
  index: number;
  call: ts.CallExpression;
  argument: ts.Expression;
}

export interface UseInfo {
  readPaths: Set<string>;
  writePaths: Set<string>;
  reads: Set<string>;
  writes: Set<string>;
  effects: Set<string>;
  edges: Edge[];
  uses: ts.Expression[];
  aliases: ts.Identifier[];
}

export interface AllocationSite {
  node: ts.ObjectLiteralExpression;
  fn: ReturnType<typeof ownerOf>;
  info: UseInfo;
  summary: Summary;
}

export interface EscapeFacts {
  localDeclarations: ReadonlyMap<FunctionBody, FunctionIR>;
  declarations: ReadonlyMap<FunctionBody, FunctionIR>;
  dynamicScope: boolean;
  allocations: AllocationSite[];
  resultUses: Map<ts.CallExpression, UseInfo>;
  consumers: Set<FunctionIR>;
  demands: Map<FunctionIR, Map<string, Set<string> | null>>;
}

interface ModuleIndex {
  declarations: Map<FunctionBody, FunctionIR>;
  references: Map<ts.Symbol, ts.Identifier[]>;
  calls: ts.CallExpression[];
  literals: ts.ObjectLiteralExpression[];
  dynamicScope: boolean;
}

function immutable(node: ts.Node): node is ts.VariableDeclaration & { name: ts.Identifier } {
  return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
    !!(node.parent.flags & ts.NodeFlags.Const);
}

function indexModule(source: ts.SourceFile, checker: ts.ModuleQueries,
                     ir: ModuleIR, id: FunctionId): ModuleIndex {
  const functions = new Map(ir.functions.map(f => [f.id, f]));
  const declarations = new Map<FunctionBody, FunctionIR>();
  const references = new Map<ts.Symbol, ts.Identifier[]>();
  const calls: ts.CallExpression[] = [];
  const literals: ts.ObjectLiteralExpression[] = [];
  let dynamicScope = false;

  function collect(node: ts.Node) {
    if (ts.isTypeNode(node)) return;
    if (hasBody(node)) {
      const fn = functions.get(id(node));
      if (fn) declarations.set(node, fn);
    }
    if (ts.isObjectLiteralExpression(node)) literals.push(node);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node);
    if (ts.isIdentifier(node)) {
      if (node.text === "eval") dynamicScope = true;
      const s = symbolOf(checker, node);
      if (s && (!("name" in node.parent) || node.parent.name !== node || ts.isShorthandPropertyAssignment(node.parent))) {
        const refs = references.get(s);
        if (refs) refs.push(node);
        else references.set(s, [node]);
      }
    }
    node.forEachChild(collect);
  }
  collect(source);
  return { declarations, references, calls, literals, dynamicScope };
}

function describeUses(checker: ts.ModuleQueries, index: ModuleIndex,
                      declarations: ReadonlyMap<FunctionBody, FunctionIR>) {
  const all: UseInfo[] = [];

  function describe(root: ts.ParameterDeclaration | ts.ObjectLiteralExpression | ts.CallExpression,
                    fn: ts.Node | undefined) {
    const info: UseInfo = {
      readPaths: new Set(), writePaths: new Set(),
      reads: new Set(), writes: new Set(), effects: new Set(), edges: [], uses: [], aliases: [],
    };
    all.push(info);
    if (index.dynamicScope) info.effects.add("dynamic-scope");
    const seen = new Set<ts.Symbol>();

    function binding(name: ts.Identifier, prefix = ""): void {
      const key = symbolOf(checker, name);
      if (!key) { info.effects.add("unknown"); return; }
      if (seen.has(key)) return;
      seen.add(key);
      if (!prefix) info.aliases.push(name);
      for (const use of index.references.get(key) ?? []) visit(use, prefix);
    }

    function visit(use: ts.Expression, prefix = ""): void {
      const p = use.parent;
      if (ownerOf(use) !== fn) { info.effects.add("capture"); return; }
      if (immutable(p) && p.initializer === use) {
        binding(p.name, prefix);
        return;
      }
      if (!prefix) info.uses.push(use);
      if (ts.isPropertyAccessExpression(p) && p.expression === use) {
        let access = p;
        let path = prefix + access.name.text;
        while (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access) {
          access = access.parent;
          path += "." + access.name.text;
        }
        const parent = access.parent;
        // An immutable child alias refers to a subobject, not the root.
        // Transfer its uses under the original path, including call edges.
        if ((immutable(parent) && parent.initializer === access ||
             ts.isCallExpression(parent) && parent.arguments.includes(access)) &&
            checker.getTypeAtLocation(access).flags & ts.TypeFlags.Object) {
          info.reads.add(at(path.split("."), 0));
          visit(access, path + ".");
          return;
        }
        const update = ts.isPostfixUnaryExpression(parent) ||
          ts.isPrefixUnaryExpression(parent) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator);
        const assign = ts.isBinaryExpression(parent) && parent.left === access &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
        if (assign || update || ts.isDeleteExpression(parent)) {
          info.writes.add(at(path.split("."), 0));
          info.writePaths.add(path);
        }
        if (!(assign && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
            !ts.isDeleteExpression(parent)) {
          info.reads.add(at(path.split("."), 0));
          info.readPaths.add(path);
        }
        if ((ts.isCallExpression(parent) && parent.expression === access) ||
            (ts.isTaggedTemplateExpression(parent) && parent.tag === access))
          info.effects.add("unknown-receiver");
      } else if (ts.isCallExpression(p) && p.arguments.includes(use)) {
        const decl = ts.isIdentifier(p.expression) ? checker.callDeclaration(p.expression) : undefined;
        if (!hasBody(decl)) { info.effects.add("unknown-call"); return; }
        const target = declarations.get(decl);
        // An explicit TypeScript "this" parameter is erased in JS.
        const paramIndex = p.arguments.indexOf(use) +
          (decl.parameters[0]?.name.getText(decl.getSourceFile()) === "this" ? 1 : 0);
        const parameter = decl.parameters[paramIndex];
        if (target && parameter && !p.arguments.some(ts.isSpreadElement) && !parameter.dotDotDotToken) {
          info.edges.push({ prefix, target, declaration: decl, index: paramIndex, call: p, argument: use });
        } else info.effects.add("unknown-call");
      } else if (ts.isReturnStatement(p)) info.effects.add("return");
      else if (ts.isThrowStatement(p)) info.effects.add("throw");
      else if (ts.isBinaryExpression(p) &&
          [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
            .includes(p.operatorToken.kind)) info.effects.add("identity");
      else if (ts.isBinaryExpression(p) && p.right === use &&
               p.operatorToken.kind === ts.SyntaxKind.EqualsToken) info.effects.add("publish");
      else info.effects.add("unknown");
    }

    if (ts.isParameterDeclaration(root)) {
      if (ts.isIdentifier(root.name) && !root.dotDotDotToken && !root.initializer)
        binding(root.name);
      else info.effects.add("unknown");
    } else visit(root);
    return info;
  }

  const params = new Map<FunctionIR, UseInfo[]>();
  for (const [decl, fn] of index.declarations) {
    const summaries = decl.parameters.map(p => describe(p, decl));
    // The implicit arguments object can expose every parameter.
    function scan(n: ts.Node) {
      if (ts.isIdentifier(n) && n.text === "arguments")
        for (const summary of summaries) summary.effects.add("arguments");
      n.forEachChild(scan);
    }
    for (const p of decl.parameters) scan(p);
    scan(decl.body);
    params.set(fn, summaries);
  }
  const allocations = index.literals.map(node => ({ node, fn: ownerOf(node), info: describe(node, ownerOf(node)) }));
  const resultUses = new Map(index.calls.map(call => [call, describe(call, ownerOf(call))]));
  const consumers = new Set([...resultUses.values()].flatMap(info => info.edges.map(e => e.target)));
  return { all, params, allocations, resultUses, consumers };
}

function reportSummary(info: UseInfo): Summary {
  return {
    reads: [...info.reads].sort(),
    writes: [...info.writes].sort(),
    ...([...info.readPaths].some(p => p.includes(".")) && { readPaths: [...info.readPaths].sort() }),
    ...([...info.writePaths].some(p => p.includes(".")) && { writePaths: [...info.writePaths].sort() }),
    effects: [...info.effects].sort(),
    targets: info.edges.map(({ target, index, prefix }) => ({
      id: target.id,
      parameter: index,
      ...(prefix && { path: prefix.slice(0, -1) }),
    })),
  };
}

function propagateSummaries(all: readonly UseInfo[], params: ReadonlyMap<FunctionIR, UseInfo[]>) {
  // Propagate effects across direct calls to a fixed point, including cycles.
  const graph = new SummaryGraph<UseInfo, Edge>();
  for (const info of all) {
    for (const edge of info.edges) {
      graph.depend(info, at(params.get(edge.target) ?? [], edge.index), edge);
    }
  }
  graph.solve((info, from, { call, prefix }) => {
    const before = info.effects.size;
    function transfer(paths: Set<string>, fields: Set<string>, source: Set<string>) {
      const size = paths.size;
      for (const suffix of source) {
        const path = prefix + suffix;
        // Recursive calls on children can otherwise grow paths indefinitely.
        if (paths.size >= 1024 || path.split(".").length > LeafLimit.MaxPathDepth) {
          info.effects.add("unknown-path");
          break;
        }
        paths.add(path);
        fields.add(at(path.split("."), 0));
      }
      return paths.size !== size;
    }
    const reads = transfer(info.readPaths, info.reads, from.readPaths);
    const writes = transfer(info.writePaths, info.writes, from.writePaths);
    for (let value of from.effects) {
      if (value === "return") {
        if (ts.isExpressionStatement(call.parent)) continue;
        if (!ts.isReturnStatement(call.parent)) value = "returned-alias";
      }
      info.effects.add(value);
    }
    return reads || writes || before !== info.effects.size;
  });
  for (const [fn, summaries] of params) fn.parameters = summaries.map(reportSummary);
}

// Combine all calls from one compiled body. Another caller can request a
// different subset. Unresolved uses retain the entire public result.
function collectDemands(resultUses: ReadonlyMap<ts.CallExpression, UseInfo>,
                        declarations: ReadonlyMap<FunctionBody, FunctionIR>,
                        checker: ts.ModuleQueries, demands: EscapeFacts["demands"]) {
  for (const [call, info] of resultUses) {
    const decl = checker.callDeclaration(call.expression);
    const fn = ownerOf(call);
    if (!hasBody(decl) || !hasBody(fn)) continue;
    const target = declarations.get(decl), caller = declarations.get(fn);
    if (!target || !caller) continue;
    const uses = demands.get(target) ?? new Map<string, Set<string> | null>();
    demands.set(target, uses);
    if (uses.get(caller.id) === null) continue;
    if (info.effects.size || info.writes.size || !info.readPaths.size) {
      uses.set(caller.id, null);
    } else {
      const fields = uses.get(caller.id) ?? new Set<string>();
      merge(fields, info.readPaths);
      uses.set(caller.id, fields);
    }
  }
}

export interface EscapeModule {
  source: ts.SourceFile;
  checker: ts.ModuleQueries;
  ir: ModuleIR;
  id: FunctionId;
  numeric: Numeric;
  objects: ReturnType<typeof createVirtualObjects>;
}

// All declarations belong to one checker session. Keep module-local use
// indexes but solve one dependency graph, including cyclic import edges.
export function analyzeEscapes(modules: EscapeModule[]) {
  const declarations = new Map<FunctionBody, FunctionIR>();
  const indexed = modules.map(module => {
    const { source, checker, ir, id } = module;
    const index = indexModule(source, checker, ir, id);
    for (const [decl, fn] of index.declarations) declarations.set(decl, fn);
    return { module, index };
  });
  const params = new Map<FunctionIR, UseInfo[]>();
  const consumers = new Set<FunctionIR>();
  const all: UseInfo[] = [];
  const descriptions = indexed.map(({ module, index }) => {
    const uses = describeUses(module.checker, index, declarations);
    for (const [fn, summaries] of uses.params) params.set(fn, summaries);
    for (const consumer of uses.consumers) consumers.add(consumer);
    for (const use of uses.all) all.push(use);
    for (const call of index.calls) {
      const decl = module.checker.callDeclaration(call.expression);
      if (!hasBody(decl) || index.declarations.has(decl)) continue;
      const target = declarations.get(decl);
      if (!target) continue;
      consumers.add(target);
      const owner = ownerOf(call);
      const caller = hasBody(owner) ? index.declarations.get(owner) : undefined;
      if (!owner || caller) (caller?.calls ?? module.ir.moduleCalls).push({
        target: target.id, span: [call.getStart(module.source), call.end],
      });
    }
    return { module, index, uses };
  });
  propagateSummaries(all, params);
  const demands: EscapeFacts["demands"] = new Map();
  for (const { module, uses } of descriptions) {
    collectDemands(uses.resultUses, declarations, module.checker, demands);
  }
  // Compile summaries before classifying allocations in any caller.
  const finish = descriptions.map(({ module, index, uses }) => {
    const { source, checker, ir, numeric, objects } = module;
    return lowerLeaves(source, checker, ir, numeric, objects, {
      localDeclarations: index.declarations, declarations, dynamicScope: index.dynamicScope,
      allocations: uses.allocations.map(site => ({ ...site, summary: reportSummary(site.info) })),
      resultUses: uses.resultUses, consumers, demands,
    });
  });
  for (const classify of finish) classify();
}
