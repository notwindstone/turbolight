// The native compiler owns projects and type information. ASTs are local
// once decoded, so parsing generated JS needs no long-lived server.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { measure, type Diagnostics } from "./diagnostics.ts";
import { API, SymbolFlags, TypeFlags, type Checker, type NodeHandle, type Program, type Symbol, type Type } from "typescript/sync";
import { isBinaryExpression, isFunctionDeclaration, isFunctionLike, isIdentifier, isPostfixUnaryExpression,
  isPrefixUnaryExpression, isVariableDeclaration, type BinaryExpression, type Node, type SourceFile,
  type PrefixUnaryExpression, type PostfixUnaryExpression } from "typescript/ast";
import { at, parsedJavaScript, type Unit } from "./ir.ts";
export * from "typescript/ast";
export { API, ModuleKind, ModuleDetectionKind, ModuleResolutionKind, NewLineKind, TypeFlags, SymbolFlags, IndexKind,
  formatDiagnostics, sortAndDeduplicateDiagnostics } from "typescript/sync";
export type { Checker, Type, TypeReference, Symbol, Program, RawCompilerOptions } from "typescript/sync";

// The API's normal executable lookup is relative to its own JS file,
// which no longer exists separately in the bundled driver.
const typescript = createRequire(import.meta.resolve("typescript/package.json"));
export const libraryDirectory = new URL("./lib/", pathToFileURL(
  typescript.resolve("@typescript/typescript-linux-x64/package.json")));

// scripts/build_checker.py installs a flow-optimized build of the pin
// beside the package binary. Keep the package executable as the control.
const localChecker = new URL("tl-tsc", libraryDirectory);
const tsserverPath = fileURLToPath(existsSync(localChecker) ? localChecker : new URL("tsc", libraryDirectory));

export function openAPI(report?: Diagnostics) {
  return new API({ tsserverPath, collectTiming: !!report });
}

export function parseJavaScript(text: string) {
  const api = openAPI();
  try {
    return api.createSourceFile("module.mjs", text).sourceFile;
  } finally {
    api.close();
  }
}

export function generatedSource(unit: Unit) {
  const js = unit[parsedJavaScript];
  return js?.text === unit.javascript ? js : parseJavaScript(unit.javascript);
}

// A handle includes the owning path. Checking its metadata avoids transferring
// and decoding an entire library AST just to establish declaration provenance.
export function fromDefaultLibrary(program: Program, declaration: NodeHandle | undefined) {
  return !!declaration && !!program.getSourceFileMetadataByPath(declaration.path)?.isDefaultLibrary;
}

// Ask TypeScript to format each distinct operand type once. Bound the
// number of requests in a batch and the number of JS arguments.
function formatTypes(api: API, checker: Checker, unique: Set<Type>, report?: Diagnostics) {
  const names = new Map<Type, string>();
  const pending = [...unique];
  const batchSize = 256;
  for (let i = 0; i < pending.length; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    const labels = measure(report, "typeNames",
      () => api.batch(...batch.map(type => checker.typeToString.gen(type))), batch.length);
    labels.forEach((label, j) => names.set(at(batch, j), label));
  }
  return names;
}

type Operation = BinaryExpression | PrefixUnaryExpression | PostfixUnaryExpression;

// Each checker query crosses a process boundary. Fetch identifier bindings,
// parameters and operator operand types in batches for this program.
// Keep the ordinary single-node query for all other analysis requests.
export function moduleQueries(api: API, sources: SourceFile[], checker: Checker,
                              operator: (node: Operation) => "read" | "update" | undefined,
                              report?: Diagnostics) {
  const identifiers: Node[] = [...sources];
  const parameters: Node[] = [];
  const locals: Node[] = [];
  const operands: Node[] = [];
  const updates: Node[] = [];
  function collect(node: Node, active: boolean) {
    if (isIdentifier(node)) identifiers.push(node);
    // The frontend analyzes the source body and named function bodies.
    // Other scopes can still contain nested named functions and bindings.
    if (isFunctionLike(node)) {
      const declaration = isFunctionDeclaration(node) && node.name && node.body ? node : undefined;
      if (declaration) {
        for (const parameter of declaration.parameters) parameters.push(parameter.name);
      }
      node.forEachChild(child => collect(child, child === declaration?.body));
      return;
    }
    if (active && (isBinaryExpression(node) || isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node))) {
      const kind = operator(node);
      if (kind) {
        const input = isBinaryExpression(node) ? node.left : node.operand;
        if (kind === "update" && isIdentifier(input)) updates.push(input);
        else operands.push(input);
        if (isBinaryExpression(node)) operands.push(node.right);
      }
    }
    if (isVariableDeclaration(node) && isIdentifier(node.name)) locals.push(node.name);
    node.forEachChild(child => collect(child, active));
  }
  for (const source of sources) collect(source, true);
  const symbols = measure(report, "symbols", () => checker.getSymbolAtLocation(identifiers), identifiers.length);
  const bindings = new Map(identifiers.map((node, i) => [node, symbols[i]]));
  const modules = sources.flatMap(source => bindings.get(source) ?? []);
  const exports = api.batch(...modules.map(symbol => checker.getExportsOfModule.gen(symbol)));
  const moduleExports = new Map(modules.map((symbol, i) => [symbol, at(exports, i)]));
  const nodeTypes = new Map<Node, Type>();
  function fetchTypes(nodes: Node[]) {
    if (!nodes.length) return;
    const types = measure(report, "types", () => checker.getTypeAtLocation(nodes), nodes.length);
    types.forEach((type, i) => nodeTypes.set(at(nodes, i), type));
  }
  const updated = new Set(updates.map(node => bindings.get(node)));
  updated.delete(undefined);
  const declarations = parameters.concat(locals.filter(node => updated.has(bindings.get(node))));
  fetchTypes([...declarations, ...operands]);

  // Repeated writes make the checker retrace the same flow graph. A primitive
  // declaration already supplies a prediction for an arithmetic update.
  // Keep it separate from the actual types used for layouts and escape.
  const primitives = new Map<Symbol, Type>();
  for (const node of declarations) {
    const symbol = bindings.get(node);
    const type = nodeTypes.get(node);
    if (symbol && updated.has(symbol) && type &&
        (type.flags === TypeFlags.Number || type.flags === TypeFlags.String)) {
      primitives.set(symbol, type);
    }
  }
  const predictions = new Map<Node, Type>();
  const remaining: Node[] = [];
  for (const node of updates) {
    const symbol = bindings.get(node);
    const predicted = symbol && primitives.get(symbol);
    if (predicted) predictions.set(node, predicted);
    else remaining.push(node);
  }
  fetchTypes(remaining);
  if (report) report.reusedUpdates += predictions.size;

  const unique = new Set<Type>();
  for (const nodes of [operands, updates]) {
    for (const node of nodes) {
      const type = predictions.get(node) ?? nodeTypes.get(node);
      if (type) unique.add(type);
    }
  }
  const names = formatTypes(api, checker, unique, report);
  const aliases = new Map<Symbol, Symbol>();
  return {
    exportsOf(source: SourceFile) {
      const symbol = bindings.get(source);
      return symbol ? moduleExports.get(symbol) ?? [] : [];
    },
    updatePrediction(node: Node) {
      return predictions.get(node);
    },
    callDeclaration(node: Node) {
      const symbol = bindings.get(node);
      if (!symbol) return;
      if (!(symbol.flags & SymbolFlags.Alias)) return symbol.valueDeclaration?.resolve();
      let target = aliases.get(symbol);
      if (!target) {
        target = checker.getAliasedSymbol(symbol);
        aliases.set(symbol, target);
      }
      return target.valueDeclaration?.resolve();
    },
    getSymbolAtLocation(node: Node) {
      return bindings.has(node) ? bindings.get(node) : measure(report, "symbols", () => checker.getSymbolAtLocation(node));
    },
    getShorthandAssignmentValueSymbol: checker.getShorthandAssignmentValueSymbol,
    getTypeAtLocation(node: Node) {
      const known = nodeTypes.get(node);
      if (known) return known;
      const type = measure(report, "types", () => checker.getTypeAtLocation(node));
      nodeTypes.set(node, type);
      return type;
    },
    typeToString(type: Type) {
      const known = names.get(type);
      if (known !== undefined) return known;
      const name = measure(report, "typeNames", () => checker.typeToString(type));
      names.set(type, name);
      return name;
    },
  };
}

export type ModuleQueries = ReturnType<typeof moduleQueries>;
