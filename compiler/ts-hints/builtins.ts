import ts from "typescript";
import type { BuiltinSummary } from "./ir.ts";

// Conditional effects for future escape analysis. A TypeScript declaration
// identifies a candidate only. V8 verifies the actual target before lowering.
const math = new Set(["abs", "ceil", "floor", "round", "sqrt", "trunc"]);

export function builtinSummary(node: ts.CallExpression, program: ts.Program,
                               checker: ts.TypeChecker): BuiltinSummary | undefined {
  const access = node.expression;
  if (!ts.isPropertyAccessExpression(access) || access.questionDotToken ||
      node.questionDotToken || node.arguments.some(ts.isSpreadElement)) return;
  const root = access.expression;
  const name = access.name.text;
  const fromLib = (declaration: ts.Node | undefined) => declaration &&
    program.isSourceFileDefaultLibrary(declaration.getSourceFile());
  if (ts.isIdentifier(root) && fromLib(checker.getSymbolAtLocation(root)?.valueDeclaration)) {
    if (root.text === "Math" && math.has(name)) {
      return {
        target: "Math." + name, requires: ["frozen-global", "number-argument"],
        retains: [], callsUserCode: false, result: "number",
      };
    }
    if (root.text === "Array" && name === "isArray") {
      return {
        target: "Array.isArray", requires: ["frozen-global"], retains: [],
        callsUserCode: false, mayThrow: true, result: "boolean",
      };
    }
  }
  // An own property, a proxy or a subclass can change the method or its
  // effects. These summaries stay conditional even under frozen intrinsics.
  if (!checker.isArrayType(checker.getTypeAtLocation(root)) ||
      !fromLib(checker.getResolvedSignature(node)?.declaration)) return;
  if (name === "push") {
    return {
      target: "Array.prototype.push", requires: ["builtin-identity", "ordinary-writable-array"],
      writes: ["receiver"], retains: ["arguments-in-receiver"], mayThrow: true,
      result: "number",
    };
  }
  if (name === "map") {
    return {
      target: "Array.prototype.map", requires: ["builtin-identity"],
      callsUserCode: true, mayThrow: true, retains: "unknown",
      callbackExposes: ["element", "index", "receiver"], speciesLookup: true,
    };
  }
  return undefined;
}
