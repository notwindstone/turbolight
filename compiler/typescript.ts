// The native compiler owns projects and type information. ASTs are local
// once decoded, so parsing generated JS needs no long-lived server.
import { API, SymbolFlags, type Checker, type NodeHandle, type Program, type Symbol, type Type } from "typescript/sync";
import { isBinaryExpression, isFunctionDeclaration, isIdentifier, type Node, type SourceFile } from "typescript/ast";
export * from "typescript/ast";
export { API, ModuleKind, ModuleDetectionKind, ModuleResolutionKind, NewLineKind, TypeFlags, SymbolFlags, IndexKind,
  formatDiagnostics, sortAndDeduplicateDiagnostics } from "typescript/sync";
export type { Checker, Type, TypeReference, Symbol, Program } from "typescript/sync";

export function parseJavaScript(text: string) {
  const api = new API();
  try {
    return api.createSourceFile("module.mjs", text).sourceFile;
  } finally {
    api.close();
  }
}

// A handle includes the owning path. Checking its metadata avoids transferring
// and decoding an entire library AST just to establish declaration provenance.
export function fromDefaultLibrary(program: Program, declaration: NodeHandle | undefined) {
  return !!declaration && !!program.getSourceFileMetadataByPath(declaration.path)?.isDefaultLibrary;
}

// Each checker query crosses a process boundary. Fetch identifier bindings,
// parameters and operator operand types in batches for this program.
// Keep the ordinary single-node query for all other analysis requests.
export function moduleQueries(source: SourceFile, checker: Checker) {
  const identifiers: Node[] = [];
  const operands: Node[] = [];
  function collect(node: Node) {
    if (isIdentifier(node)) identifiers.push(node);
    if (isBinaryExpression(node)) operands.push(node.left, node.right);
    if (isFunctionDeclaration(node) && node.body && node.name) {
      for (const parameter of node.parameters) operands.push(parameter.name);
    }
    node.forEachChild(collect);
  }
  collect(source);
  const symbols = checker.getSymbolAtLocation(identifiers);
  const types = checker.getTypeAtLocation(operands);
  const bindings = new Map(identifiers.map((node, i) => [node, symbols[i]]));
  const nodeTypes = new Map(operands.map((node, i) => [node, types[i]]));
  const names = new Map<Type, string>();
  const aliases = new Map<Symbol, Symbol>();
  return {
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
      return bindings.has(node) ? bindings.get(node) : checker.getSymbolAtLocation(node);
    },
    getShorthandAssignmentValueSymbol: checker.getShorthandAssignmentValueSymbol,
    getTypeAtLocation(node: Node) {
      const known = nodeTypes.get(node);
      if (known) return known;
      const type = checker.getTypeAtLocation(node);
      nodeTypes.set(node, type);
      return type;
    },
    typeToString(type: Type) {
      const known = names.get(type);
      if (known !== undefined) return known;
      const name = checker.typeToString(type);
      names.set(type, name);
      return name;
    },
  };
}

export type ModuleQueries = ReturnType<typeof moduleQueries>;
