import ts from "typescript";

export type FunctionBody = ts.FunctionDeclaration & { name: ts.Identifier; body: ts.Block };
export type FunctionId = (fn: ts.FunctionDeclaration) => string;
export type Numeric = (node: ts.Node) => boolean;

export function hasBody(node: ts.Node | undefined): node is FunctionBody {
  return !!node && ts.isFunctionDeclaration(node) && !!node.name && !!node.body;
}

export function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}
