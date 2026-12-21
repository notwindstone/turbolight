import * as ts from "./typescript.ts";

export type FunctionBody = ts.FunctionDeclaration & { name: ts.Identifier; body: ts.Block };
export type FunctionId = (fn: ts.FunctionDeclaration) => string;
export type Numeric = (node: ts.Node) => boolean;

export function hasBody(node: ts.Node | undefined): node is FunctionBody {
  return !!node && ts.isFunctionDeclaration(node) && !!node.name && !!node.body;
}

// These nodes do not introduce new uses in the emitted JavaScript.
export function transparent(node: ts.Node) {
  return ts.isParenthesizedExpression(node) ||
    ts.isAssertionExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node);
}

export function unwrap(node: ts.Expression): ts.Expression {
  while (transparent(node)) node = node.expression;
  return node;
}

export function ownerOf(node: ts.Node) {
  return ts.findAncestor(node, ts.isFunctionLike);
}

export function symbolOf(checker: ts.ModuleQueries, node: ts.Node) {
  return ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
}
