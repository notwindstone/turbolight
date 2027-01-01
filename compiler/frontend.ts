import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decode, encode } from "@jridgewell/sourcemap-codec";
import metadata from "typescript/package.json" with { type: "json" };
import { measure, type Diagnostics } from "./diagnostics.ts";
import * as ts from "./typescript.ts";
import { createVirtualObjects } from "./virtual-objects.ts";
import { analyzeEscapes, type EscapeModule } from "./escape.ts";
import { builtinSummary } from "./builtins.ts";
import { unwrap, hasBody, type FunctionBody } from "./ast.ts";
import { at, type ElementReceiverKind, type FunctionIR, type ModuleIR, type Site, type Span, type TypedArrayName, type Unit } from "./ir.ts";

const operations = new Map<ts.SyntaxKind, ["binary" | "compare", string]>([
  [ts.SyntaxKind.PlusToken, ["binary", "Add"]],
  [ts.SyntaxKind.MinusToken, ["binary", "Sub"]],
  [ts.SyntaxKind.AsteriskToken, ["binary", "Mul"]],
  [ts.SyntaxKind.SlashToken, ["binary", "Div"]],
  [ts.SyntaxKind.PercentToken, ["binary", "Mod"]],
  [ts.SyntaxKind.AsteriskAsteriskToken, ["binary", "Exp"]],
  [ts.SyntaxKind.BarToken, ["binary", "BitwiseOr"]],
  [ts.SyntaxKind.CaretToken, ["binary", "BitwiseXor"]],
  [ts.SyntaxKind.AmpersandToken, ["binary", "BitwiseAnd"]],
  [ts.SyntaxKind.LessThanLessThanToken, ["binary", "ShiftLeft"]],
  [ts.SyntaxKind.GreaterThanGreaterThanToken, ["binary", "ShiftRight"]],
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ["binary", "ShiftRightLogical"]],
  [ts.SyntaxKind.LessThanToken, ["compare", "LessThan"]],
  [ts.SyntaxKind.LessThanEqualsToken, ["compare", "LessThanOrEqual"]],
  [ts.SyntaxKind.GreaterThanToken, ["compare", "GreaterThan"]],
  [ts.SyntaxKind.GreaterThanEqualsToken, ["compare", "GreaterThanOrEqual"]],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ["compare", "EqualStrict"]],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, ["compare", "EqualStrict"]],
  [ts.SyntaxKind.EqualsEqualsToken, ["compare", "Equal"]],
  [ts.SyntaxKind.ExclamationEqualsToken, ["compare", "Equal"]],
]);

const compoundOperations = new Map<ts.SyntaxKind, string>([
  [ts.SyntaxKind.PlusEqualsToken, "Add"],
  [ts.SyntaxKind.MinusEqualsToken, "Sub"],
  [ts.SyntaxKind.AsteriskEqualsToken, "Mul"],
  [ts.SyntaxKind.SlashEqualsToken, "Div"],
  [ts.SyntaxKind.PercentEqualsToken, "Mod"],
  [ts.SyntaxKind.AsteriskAsteriskEqualsToken, "Exp"],
  [ts.SyntaxKind.BarEqualsToken, "BitwiseOr"],
  [ts.SyntaxKind.CaretEqualsToken, "BitwiseXor"],
  [ts.SyntaxKind.AmpersandEqualsToken, "BitwiseAnd"],
  [ts.SyntaxKind.LessThanLessThanEqualsToken, "ShiftLeft"],
  [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, "ShiftRight"],
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken, "ShiftRightLogical"],
]);

const unaryOperations = new Map<ts.SyntaxKind, string>([
  [ts.SyntaxKind.PlusPlusToken, "Inc"],
  [ts.SyntaxKind.MinusMinusToken, "Dec"],
  [ts.SyntaxKind.MinusToken, "Negate"],
  [ts.SyntaxKind.TildeToken, "BitwiseNot"],
]);

const typedArrayNames = new Set<TypedArrayName>([
  "Int8Array", "Uint8Array", "Uint8ClampedArray",
  "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array",
  "Float32Array", "Float64Array",
]);

const builtinContainerMethods = new Map<string, Set<string>>([
  ["Map", new Set(["get", "set", "has", "delete"])],
  ["Set", new Set(["has", "add", "delete"])],
]);

const stringMethods = new Set([
  "charCodeAt", "codePointAt", "slice", "substring",
  "indexOf", "includes", "startsWith", "endsWith",
]);

const arrayMethods = new Set([
  "push", "pop", "at", "indexOf", "includes", "slice",
  "filter", "map", "reduce", "forEach", "some", "every", "find", "findIndex",
  "sort", "reverse", "toSorted", "toReversed",
]);

function isNumber(type: ts.Type): boolean {
  return !!(type.flags & ts.TypeFlags.NumberLike) ||
    (type.isUnionType() && type.getTypes().every(isNumber));
}

function isString(type: ts.Type): boolean {
  return !!(type.flags & ts.TypeFlags.StringLike) ||
    (type.isUnionType() && type.getTypes().every(isString));
}

const options = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  strict: true,
  skipLibCheck: false,
  skipDefaultLibCheck: false,
  sourceMap: true,
  types: [],
  newLine: ts.NewLineKind.LF,
};

export function compileUnit(input: string, report?: Diagnostics): Unit {
  const api = new ts.API(report ? { collectTiming: true } : undefined);
  try {
    const file = path.resolve(input);
    const program = measure(report, "program", () => api.createProgram([file], options));
    measure(report, "check", () => checkProgram(program));
    const shapes = new ProgramPredictions();
    const unit = analyzeModule(api, program, file, shapes, report);
    shapes.resolve();
    checkRuntimeImports(api.createSourceFile("module.mjs", unit.javascript).sourceFile, file);
    if (report) report.typescript = api.getTimingInfo().totals;
    return unit;
  } finally {
    api.close();
  }
}

function checkProgram(program: ts.Program) {
  const diagnostics = ts.sortAndDeduplicateDiagnostics([
    ...program.getConfigFileParsingDiagnostics(), ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(), ...program.getSyntacticDiagnostics(),
    ...program.getBindDiagnostics(), ...program.getSemanticDiagnostics(),
  ]);
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, program));
}

type ShapeKey = { key: string; structural?: () => string | null };

function structuralLayout(fields: { name: string; value: { type: string } }[]) {
  return "struct:" + fields.map(({ name, value }) =>
    `${name}:${value.type === "number" ? "D" : "T"}`).sort().join(",");
}

// Collect layouts across executable modules before resolving any access.
// The keys live only for this TS program. V8 still checks the producer and
// descriptor before specializing a load or store.
class ProgramPredictions {
  private readonly typeShapes = new Map<string, Set<string>>();
  readonly publishedParameterKeys = new Map<string, (index: number) => string | undefined>();
  readonly siteReceiverTypes = new Map<Site, ShapeKey[]>();
  readonly modules: (EscapeModule & { contextualKeys: Map<number, string> })[] = [];

  private record(key: string, layout: string) {
    let layouts = this.typeShapes.get(key);
    if (!layouts) this.typeShapes.set(key, layouts = new Set());
    layouts.add(layout);
  }

  resolve() {
    analyzeEscapes(this.modules);
    const modules = this.modules.map(({ ir, objects, contextualKeys }) => {
      const taggedKeys = new Set<string>();
      for (const object of ir.virtualObjects.objects) {
        const fields = objects.fields(object);
        for (const { name, value } of fields) {
          if (value.type !== "number") taggedKeys.add(name);
        }
        if (!fields.length || fields.length > 252) continue;
        const names = fields.map(f => f.name).join(",");
        const reps = fields.map(f => f.value.type === "number" ? "D" : "T").join("");
        const layout = reps.includes("T") ? names + "|" + reps : names;
        // V8 can choose tagged storage for call arguments, including
        // conditionally published literals. Predict both possible maps.
        const keys = new Set([contextualKeys.get(object.id), structuralLayout(fields)]);
        // A fallback use also describes ordinary containment in another
        // object. Only calls can introduce the private argument layout.
        let published = object.effects?.includes("unknown-call") ?? false;
        if (object.effects?.length) {
          for (const use of object.uses) {
            if (use.op === "argument") {
              // An inferred literal can reach a declared reader even when
              // another producer already supplied that declaration's layout.
              keys.add(this.publishedParameterKeys.get(use.target)?.(use.parameter));
              published = true;
            }
          }
        }
        for (const key of keys) {
          if (!key) continue;
          this.record(key, layout);
          if (published) this.record(key, names + "|" + "T".repeat(fields.length));
        }
      }
      return { ir, taggedKeys };
    });
    for (const { ir, taggedKeys } of modules) {
      for (const sites of [ir.moduleSites, ...ir.functions.map(f => f.sites)]) {
        for (const site of sites) {
          if (site.kind !== "load" && site.kind !== "store") continue;
          if (!site.receiverShape) this.predict(site);
          if (site.key && !site.prediction && taggedKeys.has(site.key)) site.prediction = "Tagged";
        }
      }
    }
  }

  private predict(site: Extract<Site, { kind: "load" | "store" }>) {
    const keys = this.siteReceiverTypes.get(site);
    if (!keys) return;
    const layouts = new Set<string>();
    for (const { key, structural } of keys) {
      // A literal held in an inferred variable can lack a contextual
      // declaration. Prefer declared producers, then try the field set.
      let candidates = this.typeShapes.get(key);
      if (!candidates && structural) {
        const fallback = structural();
        if (fallback) candidates = this.typeShapes.get(fallback);
      }
      if (!candidates?.size) return;
      for (const layout of candidates) {
        layouts.add(layout);
        if (layouts.size > 64) return;
      }
    }
    // More than four maps are supported only with a common field
    // offset and representation across every predicted layout.
    const fields = new Set<string>();
    let tagged = false;
    for (const layout of layouts) {
      const [names = "", reps] = layout.split("|");
      const index = names.split(",").indexOf(site.key);
      if (index < 0) return;
      const rep = reps?.[index] ?? "D";
      if (rep === "T") tagged = true;
      fields.add(`${index}:${rep}`);
    }
    if (!layouts.size || (layouts.size > 4 && fields.size !== 1)) return;
    site.receiverShape = [...layouts].join(";");
    site.prediction ??= tagged ? "Tagged" : "Double";
  }
}

function analyzeModule(api: ts.API, program: ts.Program, file: string, shapes: ProgramPredictions,
                       report?: Diagnostics, identity?: string): Unit {
  const checker = program.getProject().checker;
  const source = program.getSourceFile(file);
  if (!source) throw new Error("Missing TypeScript source: " + file);
  let javascript: string | undefined;
  let mapText: string | undefined;
  const result = measure(report, "emit", () => program.getJavaScriptEmit([file]));
  if (result.diagnostics.length) throw new Error(ts.formatDiagnostics(result.diagnostics, program));
  for (const [name, data] of result.outputFiles) {
    if (/\.m?js$/.test(name)) javascript = data.text;
    if (/\.m?js\.map$/.test(name)) mapText = data.text;
  }
  if (result.emitSkipped || !javascript || !mapText) throw new Error("Expected an emittable TypeScript or JavaScript module");

  const moduleId = createHash("sha256")
    .update(JSON.stringify([metadata.version, options, source.text, ...(identity ? [identity] : [])])).digest("hex");
  const ir: ModuleIR = {
    version: 2, moduleId, typescript: metadata.version, shapes: [], functions: [], builtinCalls: [],
    virtualObjects: { version: 2, shapes: [], objects: [], values: [] },
    exports: [], moduleSites: [], moduleCalls: [], allocations: [],
  };
  const span = (node: ts.Node): Span => [node.getStart(source), node.end];
  const queries = ts.moduleQueries(api, source, checker, node => {
    if (!ts.isBinaryExpression(node)) {
      if (!unaryOperations.has(node.operator)) return undefined;
      return node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken
        ? "update" : "read";
    }
    const op = node.operatorToken.kind;
    if (operations.has(op)) return "read";
    if (compoundOperations.has(op) && !ts.isElementAccessExpression(node.left)) return "update";
    return undefined;
  }, report);
  const type = (node: ts.Node) => queries.getTypeAtLocation(node);
  const numeric = (node: ts.Node) => isNumber(type(node));
  const stringy = (node: ts.Node) => isString(type(node));
  const fromLib = (symbol: ts.Symbol | undefined) =>
    symbol?.declarations.some(d => ts.fromDefaultLibrary(program, d));
  const sourcePath = source.path;
  const localDeclaration = (symbol: ts.Symbol | undefined, kind?: ts.SyntaxKind) =>
    symbol?.declarations.find(d => d.path === sourcePath && (kind === undefined || kind === d.kind))?.resolve();
  const structuralKey = (t: ts.Type): string | null => {
    if (!(t.flags & ts.TypeFlags.Object) || t.isUnionType() || t.isIntersectionType()) return null;
    if (t.getCallSignatures().length || t.getConstructSignatures().length) return null;
    if (checker.getIndexTypeOfType(t, ts.IndexKind.String) ||
        checker.getIndexTypeOfType(t, ts.IndexKind.Number)) return null;
    if (fromLib(t.getSymbol())) {
      return null;
    }
    const props = t.getProperties();
    if (!props.length || props.length > 252) return null;
    const entries: string[] = [];
    for (const p of props) {
      if (p.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.Optional)) return null;
      const pt = checker.getTypeOfSymbol(p);
      entries.push(`${p.name}:${isNumber(pt) ? "D" : "T"}`);
    }
    entries.sort();
    return "struct:" + entries.join(",");
  };
  const singleTypeKey = (t: ts.Type): ShapeKey | null => {
    if (!(t.flags & ts.TypeFlags.Object) || t.isUnionType() || t.isIntersectionType()) return null;
    const sym = t.getAliasSymbol() ?? t.getSymbol();
    const decl = sym?.declarations.find(d =>
      d.kind === ts.SyntaxKind.InterfaceDeclaration || d.kind === ts.SyntaxKind.TypeAliasDeclaration);
    if (decl && !ts.fromDefaultLibrary(program, decl)) {
      return { key: `decl:${decl.sourceFileId}:${decl.index}`, structural: () => structuralKey(t) };
    }
    const key = structuralKey(t);
    return key ? { key } : null;
  };
  const typeKeys = (t: ts.Type): ShapeKey[] | null => {
    const nonNull = checker.getNonNullableType(t);
    if (nonNull.isUnionType()) {
      const keys: ShapeKey[] = [];
      for (const arm of nonNull.getTypes()) {
        const k = singleTypeKey(arm);
        if (!k) return null;
        if (!keys.some(other => other.key === k.key)) keys.push(k);
      }
      return keys.length >= 1 && keys.length <= 64 ? keys : null;
    }
    const k = singleTypeKey(nonNull);
    return k ? [k] : null;
  };
  const classShapes = new Map<string, string>();
  const contextualKeys = new Map<number, string>();
  const parameterKeys = new Map<ts.ParameterDeclaration, string | undefined>();
  const exportedFnNames = new Map<string, string>();
  const paramCalls = new Map<string, { paramIndex: number; anchor: number; span: Span }[]>();
  const callArgsByTarget = new Map<string, { caller: string; anchor: number; span: Span; args: (string | null)[] }[]>();
  const typedArray = (node: ts.Expression): TypedArrayName | null => {
    const symbol = type(node).getSymbol();
    const name = symbol?.name as TypedArrayName | undefined;
    if (!name || !typedArrayNames.has(name)) return null;
    if (!fromLib(symbol)) {
      return null;
    }
    return name;
  };
  const builtinContainer = (node: ts.Expression): string | null => {
    const t = checker.getNonNullableType(type(node));
    const symbol = t.getSymbol();
    const name = symbol?.name;
    if (!name || !builtinContainerMethods.has(name)) return null;
    if (!fromLib(symbol)) {
      return null;
    }
    return name;
  };
  const arrayKind = (node: ts.Expression): "ArrayNumber" | "ArrayAny" | null => {
    const t = checker.getNonNullableType(type(node));
    if (!checker.isArrayType(t)) return null;
    if (!fromLib(t.getSymbol())) {
      return null;
    }
    const [elem] = checker.getTypeArguments(t as ts.TypeReference);
    return elem && isNumber(elem) ? "ArrayNumber" : "ArrayAny";
  };
  const elementReceiver = (node: ts.Expression): ElementReceiverKind | null =>
    typedArray(node) ?? arrayKind(node);

  for (const stmt of source.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      const fields = [];
      for (const m of stmt.members) {
        if (ts.isPropertySignatureDeclaration(m) && ts.isIdentifier(m.name))
          fields.push({ name: m.name.text, type: queries.typeToString(type(m)) });
      }
      ir.shapes.push({ name: stmt.name.text, span: span(stmt), fields });
    } else if (ts.isClassDeclaration(stmt) && stmt.name && !stmt.heritageClauses?.length) {
      const ctor = stmt.members.find(ts.isConstructorDeclaration);
      const fields: { name: string; type: string; rep: "D" | "T" }[] = [];
      const seen = new Set<string>();
      for (const m of stmt.members) {
        if (ts.isPropertyDeclaration(m) && !m.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword) &&
            ts.isIdentifier(m.name)) {
          const name = m.name.text;
          if (!seen.has(name)) {
            seen.add(name);
            // ES2022 class fields without a numeric initializer start as undefined (Tagged).
            const rep = m.initializer && numeric(m.initializer) ? "D" : "T";
            fields.push({ name, type: queries.typeToString(type(m)), rep });
          }
        }
      }
      if (ctor) {
        for (const p of ctor.parameters) {
          if (p.modifiers?.some(mod =>
              mod.kind === ts.SyntaxKind.PublicKeyword ||
              mod.kind === ts.SyntaxKind.PrivateKeyword ||
              mod.kind === ts.SyntaxKind.ProtectedKeyword ||
              mod.kind === ts.SyntaxKind.ReadonlyKeyword) &&
              ts.isIdentifier(p.name)) {
            const name = p.name.text;
            if (!seen.has(name)) {
              seen.add(name);
              fields.push({ name, type: queries.typeToString(type(p)), rep: "T" });
            }
          }
        }
        if (ctor.body) {
          for (const s of ctor.body.statements) {
            if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) &&
                s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                ts.isPropertyAccessExpression(s.expression.left) &&
                s.expression.left.expression.kind === ts.SyntaxKind.ThisKeyword) {
              const name = s.expression.left.name.text;
              if (!seen.has(name)) {
                seen.add(name);
                fields.push({
                  name,
                  type: queries.typeToString(type(s.expression.right)),
                  rep: numeric(s.expression.right) ? "D" : "T",
                });
              }
            }
          }
        }
      }
      if (fields.length) {
        ir.shapes.push({ name: stmt.name.text, span: span(stmt), fields: fields.map(({ name, type: t }) => ({ name, type: t })) });
        const isExported = stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
        const hasStaticBlock = stmt.members.some(ts.isClassStaticBlockDeclaration);
        if (isExported && !hasStaticBlock && fields.length <= 252) {
          const layout = fields.map(f => f.rep).join("");
          const shape = `class:${stmt.name.text}:${fields.map(f => f.name).join(",")}|${layout}`;
          (ir.classes ??= []).push({ name: stmt.name.text, shape });
          classShapes.set(`${stmt.name.text}@${stmt.getStart(source)}`, shape);
        }
      }
    }
  }

  const id = (fn: ts.FunctionDeclaration) => moduleId + "@" + fn.getStart(source);
  const objects = createVirtualObjects(source, queries, ir, id, numeric);
  const moduleSymbol = queries.getSymbolAtLocation(source);
  if (moduleSymbol) {
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      const target = symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol) : symbol;
      const decl = target.valueDeclaration?.resolve();
      const typeOnly = symbol.declarations.some(handle => {
        if (handle.kind !== ts.SyntaxKind.ExportSpecifier) return false;
        const d = handle.resolve();
        return d && ts.isExportSpecifier(d) &&
          (d.isTypeOnly || (ts.isExportDeclaration(d.parent.parent) && d.parent.parent.isTypeOnly));
      });
      if (!typeOnly && decl?.parent === source && ts.isFunctionDeclaration(decl) && decl.body && decl.name) {
        const fnId = id(decl);
        ir.exports.push({ name: symbol.name, id: fnId });
        exportedFnNames.set(fnId, symbol.name);
      }
    }
  }

  function analyze(fn: FunctionBody | ts.SourceFile) {
    const sites: Site[] = [];
    const calls: ModuleIR["moduleCalls"] = [];
    if (ts.isSourceFile(fn)) {
      ir.moduleSites = sites;
      ir.moduleCalls = calls;
    } else {
      const fnId = id(fn);
      const declaration: FunctionIR = {
        id: fnId, calls, name: fn.name.text, span: span(fn), sites, parameters: [],
        parameterTypes: fn.parameters.filter(p => !ts.isIdentifier(p.name) || p.name.text !== "this")
          .map(p => numeric(p.name) ? "Number" : "Unknown"),
      };
      ir.functions.push(declaration);
      shapes.publishedParameterKeys.set(fnId, index => {
        // Consult the solved parameter summary. An unrelated effect (e.g.
        // a recursive path limit) need not widen a read-only parameter.
        if (!at(declaration.parameters, index).effects.includes("publish")) return undefined;
        const parameter = at(fn.parameters, index);
        if (!parameterKeys.has(parameter)) {
          const keys = typeKeys(type(parameter.name));
          parameterKeys.set(parameter, keys?.length === 1 ? at(keys, 0).key : undefined);
        }
        return parameterKeys.get(parameter);
      });
    }
    const fnId = ts.isSourceFile(fn) ? "" : id(fn);
    const paramIndexByDecl = new Map<ts.Node, number>();
    if (!ts.isSourceFile(fn)) {
      fn.parameters.forEach((p, idx) => {
        if (ts.isIdentifier(p.name)) paramIndexByDecl.set(p, idx);
      });
    }

    function access(node: ts.PropertyAccessExpression, kind: "load" | "store", value?: ts.Expression) {
      const receiver = node.expression;
      const decl = ts.isIdentifier(receiver) && queries.getSymbolAtLocation(receiver)?.valueDeclaration?.resolve();
      let binding;
      if (decl && decl.getSourceFile() === source) {
        const owner = ts.findAncestor(decl, ts.isFunctionLike);
        binding = { span: span(decl), captured: owner !== fn };
      }
      let builtinMethod: string | undefined;
      let builtinShape: string | undefined;
      const recvNonNull = checker.getNonNullableType(type(receiver));
      const recvSym = recvNonNull.getConstructSignatures().length === 0 ? recvNonNull.getSymbol() : undefined;
      const recvDecl = localDeclaration(recvSym, ts.SyntaxKind.ClassDeclaration);
      if (recvSym && recvDecl) {
        const clsShape = classShapes.get(`${recvSym.name}@${recvDecl.getStart(source)}`);
        if (clsShape) builtinShape = clsShape;
      }
      if (kind === "load" && !builtinShape) {
        const container = builtinContainer(receiver);
        if (container && builtinContainerMethods.get(container)?.has(node.name.text)) {
          builtinMethod = `${container}.prototype.${node.name.text}`;
        } else if (stringy(receiver)) {
          if (stringMethods.has(node.name.text)) {
            builtinMethod = `String.prototype.${node.name.text}`;
          } else if (node.name.text === "length") {
            builtinShape = "String";
          }
        } else {
          const ta = typedArray(receiver);
          if (ta && node.name.text === "length") {
            builtinShape = ta;
          } else {
            const arr = arrayKind(receiver);
            if (arr && arrayMethods.has(node.name.text)) {
              builtinMethod = `${arr}.prototype.${node.name.text}`;
            } else if (arr && node.name.text === "length") {
              builtinShape = arr;
            }
          }
        }
      }
      const site: Site = {
        kind, anchor: value ? node.end : node.name.getStart(source), span: span(node), key: node.name.text,
        ...(binding && { binding }),
        ...(builtinMethod && { builtinMethod }),
        ...(builtinShape && { receiverShape: builtinShape }),
        prediction: numeric(node) && (!value || numeric(value)) ? "Double"
          : builtinShape?.startsWith("class:") ? "Tagged" : null,
      };
      const rKeys = typeKeys(type(receiver));
      if (rKeys) shapes.siteReceiverTypes.set(site, rKeys);
      sites.push(site);
    }

    // Keep evaluation order for the temporary legacy adapter. The spans,
    // including those of unpredicted operations, are the frontend identities.
    function walk(node: ts.Node | undefined) {
      if (!node || ts.isTypeNode(node)) return;
      if (ts.isFunctionLike(node)) return;
      if (ts.isCallExpression(node)) {
        const summary = builtinSummary(node, program, checker);
        if (summary) ir.builtinCalls.push({ span: span(node), ...summary });
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(unwrap(node.expression))) {
        const decl = queries.getSymbolAtLocation(unwrap(node.expression))?.valueDeclaration?.resolve();
        if (decl && ts.isFunctionDeclaration(decl) && decl.body && decl.getSourceFile() === source) {
          const targetId = id(decl);
          calls.push({ target: targetId, span: span(node) });
          const argExports = node.arguments.map(arg => {
            const value = unwrap(arg);
            if (!ts.isIdentifier(value)) return null;
            const ad = queries.getSymbolAtLocation(value)?.valueDeclaration?.resolve();
            if (ad && ts.isFunctionDeclaration(ad) && ad.body && ad.getSourceFile() === source) {
              return exportedFnNames.get(id(ad)) ?? null;
            }
            return null;
          });
          if (argExports.some(Boolean)) {
            let list = callArgsByTarget.get(targetId);
            if (!list) { list = []; callArgsByTarget.set(targetId, list); }
            list.push({ caller: fnId, anchor: node.getStart(source), span: span(node), args: argExports });
          }
        } else if (decl && fnId && paramIndexByDecl.has(decl)) {
          let list = paramCalls.get(fnId);
          if (!list) { list = []; paramCalls.set(fnId, list); }
          list.push({ paramIndex: paramIndexByDecl.get(decl)!, anchor: node.getStart(source), span: span(node) });
        }
      }
      if (ts.isForOfStatement(node)) {
        const arr = arrayKind(node.expression);
        if (arr) {
          sites.push({ kind: "for-of", anchor: node.expression.getStart(source), span: span(node), arrayKind: arr });
        }
        node.forEachChild(walk);
        return;
      }
      if (ts.isForStatement(node)) {
        walk(node.initializer);
        walk(node.condition);
        walk(node.statement);
        walk(node.incrementor);
        return;
      }
      if (ts.isArrayLiteralExpression(node)) {
        node.forEachChild(walk);
        if (node.elements.length === 0) {
          const ctx = checker.getContextualType(node);
          if (ctx) {
            const t = checker.getNonNullableType(ctx);
            if (checker.isArrayType(t) &&
                fromLib(t.getSymbol())) {
              const [elem] = checker.getTypeArguments(t as ts.TypeReference);
              if (elem && isNumber(elem)) {
                sites.push({ kind: "empty-array", anchor: node.getStart(source), span: span(node), elementsKind: "Double" });
              }
            }
          }
        }
        return;
      }
      if (ts.isObjectLiteralExpression(node)) {
        node.forEachChild(walk);
        const object = objects.declare(node, ts.isSourceFile(fn) ? undefined : fn);
        if (object?.fields.length) {
          const layout = objects.fields(object);
          const fields = layout.map(({ name, value }, i) =>
            ({ name, span: span(at(node.properties, i)),
               prediction: (value.type === "number" ? "Double" : "Tagged") as "Double" | "Tagged" }));
          sites.push({ kind: "allocation", object: object.id, anchor: node.getStart(source),
            span: object.span, fields });
          if (fields.length <= 252) {
            const ctx = checker.getContextualType(node);
            const tKeys = ctx ? typeKeys(ctx) : null;
            if (tKeys?.length === 1) contextualKeys.set(object.id, at(tKeys, 0).key);
          }
        }
        return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        walk(node.expression);
        access(node, "load");
        return;
      }
      if (ts.isElementAccessExpression(node)) {
        walk(node.expression);
        walk(node.argumentExpression);
        const ta = elementReceiver(node.expression) ?? (stringy(node.expression) ? "String" : null);
        if (ta) {
          sites.push({
            kind: "element-load", anchor: node.expression.end, span: span(node), typedArray: ta,
            prediction: numeric(node.argumentExpression) ? "Number" : null,
          });
        }
        return;
      }
      if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
        walk(node.operand);
        const op = unaryOperations.get(node.operator);
        if (op) {
          const operand = queries.updatePrediction(node.operand) ?? type(node.operand);
          sites.push({
            kind: "unary", anchor: node.getStart(source), op, span: span(node),
            operand: queries.typeToString(operand),
            prediction: isNumber(operand) ? "Number" : null,
          });
        }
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
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isElementAccessExpression(node.left)) {
          walk(node.left.expression);
          walk(node.left.argumentExpression);
          walk(node.right);
          const ta = elementReceiver(node.left.expression);
          if (ta) {
            const valOk = ta === "ArrayAny" || numeric(node.right);
            sites.push({
              kind: "element-store", anchor: node.left.end, span: span(node), typedArray: ta,
              prediction: numeric(node.left.argumentExpression) && valOk ? "Number" : null,
            });
          }
          return;
        }
        const compoundOp = compoundOperations.get(node.operatorToken.kind);
        if (compoundOp && ts.isElementAccessExpression(node.left)) {
          walk(node.left.expression);
          walk(node.left.argumentExpression);
          walk(node.right);
          const ta = elementReceiver(node.left.expression);
          if (ta && ta !== "ArrayAny") {
            sites.push({
              kind: "element-store", anchor: node.left.end, span: span(node),
              typedArray: ta, op: compoundOp,
              prediction: numeric(node.left.argumentExpression) && numeric(node.right) ? "Number" : null,
            });
          }
          return;
        }
        walk(node.left);
        walk(node.right);
        const op = operations.get(node.operatorToken.kind);
        if (op || compoundOp) {
          const kind = op?.[0] ?? "binary";
          const name = op?.[1] ?? compoundOp!;
          const left = queries.updatePrediction(node.left) ?? type(node.left);
          const right = type(node.right);
          const prediction = isNumber(left) && isNumber(right) ? "Number"
            : (kind === "compare" || name === "Add") && isString(left) && isString(right) ? "String"
            : null;
          sites.push({
            kind, anchor: node.left.end, op: name, span: span(node),
            operands: [queries.typeToString(left), queries.typeToString(right)], prediction,
          });
        }
        return;
      }
      node.forEachChild(walk);
    }
    walk(ts.isSourceFile(fn) ? fn : fn.body);
  }

  function findFunctions(node: ts.Node) {
    if (hasBody(node)) analyze(node);
    node.forEachChild(findFunctions);
  }
  analyze(source);
  findFunctions(source);
  // Resolve monomorphic and multi-target (2-4) callback specializations.
  for (const fnIr of ir.functions) {
    const pCalls = paramCalls.get(fnIr.id);
    const incoming = callArgsByTarget.get(fnIr.id);
    if (!pCalls?.length || !incoming?.length) continue;
    const byParam = new Map<number, Set<string>>();
    for (const c of incoming) {
      c.args.forEach((cbName, idx) => {
        if (!cbName) return;
        let set = byParam.get(idx);
        if (!set) { set = new Set(); byParam.set(idx, set); }
        set.add(cbName);
      });
    }
    for (const [paramIdx, cbSet] of byParam) {
      const relevantCalls = pCalls.filter(pc => pc.paramIndex === paramIdx);
      if (!relevantCalls.length) continue;
      if (cbSet.size >= 1 && cbSet.size <= 4) {
        const targetSpec = [...cbSet].join(";");
        for (const pc of relevantCalls) {
          fnIr.sites.push({ kind: "call-target", anchor: pc.anchor, span: pc.span, target: targetSpec });
        }
      }
    }
  }
  shapes.modules.push({ source, checker: queries, ir, id, objects, contextualKeys });
  // Preserve generated positions when publishing under the driver's fixed name.
  javascript = javascript.replace(/\/\/# sourceMappingURL=.*$/, "//# sourceMappingURL=module.mjs.map");
  const map: unknown = JSON.parse(mapText);
  if (!map || typeof map !== "object" || !("version" in map) || map.version !== 3 ||
      !("mappings" in map) || typeof map.mappings !== "string" ||
      !("names" in map) || !Array.isArray(map.names) || !map.names.every(n => typeof n === "string")) {
    throw new Error("Invalid TypeScript source map");
  }
  const sourceMap: Unit["sourceMap"] = {
    version: map.version, file: "module.mjs", sourceRoot: "", sources: [path.basename(file)],
    names: map.names, mappings: map.mappings, sourcesContent: [source.text],
  };
  return { ir, javascript, sourceMap, lineStarts: source.getLineStarts() };
}

// Follow direct lexical call edges only. Runtime dispatch still observes
// binding changes. Each declaration gets one native body, even in a cycle.
export function reachableExports(ir: ModuleIR, requested: string[]) {
  const functions = new Map(ir.functions.map(f => [f.id, f]));
  const bindings = new Map(ir.exports.map(e => [e.name, e.id]));
  const exported = new Map(ir.exports.map(e => [e.id, e.name]));
  const selected = new Set(requested.map(name => bindings.get(name)).filter(id => id !== undefined));
  const result = [...requested];
  const pending = [...ir.moduleCalls.map(c => c.target), ...selected];
  const visited = new Set<string>();
  for (const id of pending) {
    if (visited.has(id)) continue;
    visited.add(id);
    const name = exported.get(id);
    if (!selected.has(id) && name !== undefined) result.push(name);
    for (const call of functions.get(id)?.calls ?? []) pending.push(call.target);
  }
  return result;
}

// Inspect emitted code so erased type queries such as import("./t").T
// never create a runtime dependency. A dynamic request can occur at any depth.
function checkRuntimeImports(js: ts.SourceFile, file: string) {
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const { line, character } = js.getLineAndCharacterOfPosition(node.getStart(js));
      throw new Error(`Dynamic import() is unsupported in ${file} (emitted JS ${line + 1}:${character + 1})`);
    }
    node.forEachChild(visit);
  }
  visit(js);
}

// Class specialization needs the prototype created by evaluating the module.
// Allow only inert declarations in the final JavaScript. Constructor bodies,
// method bodies and instance field initializers run later, on the application path.
export function canPrepareClasses(javascript: string) {
  return ts.parseJavaScript(javascript).statements.every(stmt => {
    if (ts.isFunctionDeclaration(stmt)) return true;
    if (!ts.isClassDeclaration(stmt) || stmt.heritageClauses?.length ||
        stmt.modifiers?.some(ts.isDecorator)) return false;
    return stmt.members.every(member =>
      (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member) ||
       ts.isPropertyDeclaration(member)) &&
      !member.modifiers?.some(m => ts.isDecorator(m) || m.kind === ts.SyntaxKind.StaticKeyword) &&
      (ts.isConstructorDeclaration(member) || !ts.isComputedPropertyName(member.name)));
  });
}

// Use TS's project resolution for source lookup, but only traverse requests
// that survived emit. The graph index identifies an instance, independently
// of source hashes. Reserve the index before following edges to close cycles.
export function compileProgram(input: string, report?: Diagnostics) {
  const api = new ts.API(report ? { collectTiming: true } : undefined);
  try {
    const entry = fs.realpathSync(input);
    const program = measure(report, "program", () => api.createProgram([entry], {
      ...options, moduleResolution: ts.ModuleResolutionKind.Bundler,
      // Even side-effect-only files get their own lexical environment.
      moduleDetection: ts.ModuleDetectionKind.Force,
      allowJs: true, rewriteRelativeImportExtensions: true,
      // In-memory emit must not collide with JavaScript inputs.
      rootDir: path.parse(entry).root, outDir: path.resolve(path.dirname(entry), ".turbolight-emit"),
    }));
    measure(report, "check", () => checkProgram(program));
    const files = [entry];
    const ids = new Map([[entry, 0]]);
    const modules: Unit[] = [];
    const shapes = new ProgramPredictions();
    let linked = false;
    const name = (id: number) => id ? `module-${id}.mjs` : "module.mjs";
    for (const file of files) {
      const id = modules.length;
      const unit = analyzeModule(api, program, file, shapes, report, path.relative(path.dirname(entry), file));
      modules.push(unit);
      using parsed = api.createSourceFile(name(id), unit.javascript);
      const js = parsed.sourceFile;
      checkRuntimeImports(js, file);
      const mappings = decode(unit.sourceMap.mappings);
      // Work backwards so each edit still uses the original JS coordinates.
      for (const stmt of [...js.statements].reverse()) {
        if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
        const spec = stmt.moduleSpecifier;
        if (!spec || !ts.isStringLiteral(spec)) continue;
        linked = true;
        if (stmt.attributes) throw new Error("Import attributes are unsupported");
        if (!/^\.{1,2}(?:\/|$)/.test(spec.text)) throw new Error(`Expected relative ESM import: ${spec.text}`);
        // rewriteRelativeImportExtensions may have emitted a .js/.mjs
        // specifier for a source request ending in .ts/.mts.
        const resolve = (s: string) => program.getResolvedModule(file, s, ts.ModuleKind.ESNext);
        const resolved = resolve(spec.text) ??
          (/\.m?js$/.test(spec.text) ? resolve(spec.text.slice(0, -2) + "ts") : undefined);
        const target = resolved?.resolvedFileName;
        if (!target || /\.d\.m?ts$/.test(target) || !/\.m?[jt]s$/.test(target)) {
          throw new Error(`No executable ESM source for ${spec.text} in ${file}`);
        }
        const canonical = fs.realpathSync(target);
        let index = ids.get(canonical);
        if (index === undefined) {
          index = files.length;
          if (index >= 65535) throw new Error("Too many modules");
          files.push(target);
          ids.set(canonical, index);
        }
        const replacement = JSON.stringify("./" + name(index));
        const start = spec.getStart(js);
        const { line, character } = js.getLineAndCharacterOfPosition(spec.end);
        if (js.getLineAndCharacterOfPosition(start).line !== line)
          throw new Error("Multiline module specifier is unsupported");
        const delta = replacement.length - (spec.end - start);
        for (const segment of mappings[line] ?? []) {
          if (segment[0] >= character) segment[0] += delta;
        }
        unit.javascript = unit.javascript.slice(0, start) + replacement + unit.javascript.slice(spec.end);
      }
      unit.sourceMap.mappings = encode(mappings);
      unit.sourceMap.file = name(id);
      unit.javascript = unit.javascript.replace(/\/\/# sourceMappingURL=.*$/, "//# sourceMappingURL=" + name(id) + ".map");
    }
    shapes.resolve();
    if (report) report.typescript = api.getTimingInfo().totals;
    return { modules, linked };
  } finally {
    api.close();
  }
}
