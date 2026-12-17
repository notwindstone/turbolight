import * as ts from "./typescript.ts";
import type { FunctionBody } from "./ast.ts";
import type { UseInfo } from "./escape.ts";

// Version only a bounded suffix of one activation. A loop-local identity
// must die before its backedge. Nested loops, handlers and resumptions need
// additional continuations and retain the original allocation.
export function conditionalPublication(fn: FunctionBody, literal: ts.ObjectLiteralExpression | ts.CallExpression,
                                       fields: string[], info: UseInfo) {
  const declaration = literal.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== literal ||
      !ts.isIdentifier(declaration.name) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
      fn.asteriskToken || fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
      info.effects.has("capture") || info.effects.has("dynamic-scope") ||
      fn.body.getWidth() > 8192 || !fields.length) return false;
  const block = declaration.parent.parent.parent;
  if (!ts.isBlock(block)) return false;
  const loop = block === fn.body ? undefined : block.parent;
  if (loop && !ts.isForStatement(loop) && !ts.isWhileStatement(loop)) return false;
  function unsupported(node: ts.Node): true | undefined {
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node) || ts.isClassLikeDeclaration(node) || ts.isTryStatement(node) ||
        (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Using)) ||
        ts.isWithStatement(node) || (ts.isIterationStatement(node, false) && node !== loop))
      return true;
    return node.forEachChild(unsupported);
  }
  if (unsupported(fn.body)) return false;
  let publishers = 0;
  for (const use of info.uses) {
    const parent = use.parent;
    if (ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
         parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) continue;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === use &&
        fields.includes(parent.name.text) && !parent.questionDotToken) {
      // Only direct reads and assignments to initialized data properties.
      // A method call, delete or a wrapped receiver could expose the identity.
      const outer = parent.parent;
      if (ts.isBinaryExpression(outer) || ts.isReturnStatement(outer) ||
          ts.isVariableDeclaration(outer) || ts.isPostfixUnaryExpression(outer) ||
          ts.isPrefixUnaryExpression(outer) ||
          (ts.isCallExpression(outer) && outer.arguments.includes(parent))) continue;
      return false;
    }
    if (!ts.isCallExpression(parent) || !parent.arguments.includes(use) ||
        parent.questionDotToken || parent.arguments.some(ts.isSpreadElement) ||
        !ts.isExpressionStatement(parent.parent)) return false;
    let statement: ts.Node = parent.parent;
    while (statement !== block && !ts.isIfStatement(statement)) statement = statement.parent;
    if (statement === block) return false;
    ++publishers;
  }
  return publishers > 0;
}
