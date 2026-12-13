import ts from "typescript";

const PURE_BINARY = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
]);

const PURE_UNARY = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.TildeToken,
]);

export interface PurityInfo {
  pure: true;
  arity: number;
  usesSecondParam: boolean;
}

/**
 * Semantic purity check for function/arrow expressions.
 * Proves the function has no observable writes, calls, throws, or `this`/`arguments`
 * access, and never observes a 3rd `array` callback parameter.
 */
export function analyzeClosurePurity(
  node: ts.ArrowFunction | ts.FunctionExpression,
): PurityInfo | null {
  if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return null;
  if (node.parameters.length > 2) return null;
  const params: string[] = [];
  for (const p of node.parameters) {
    if (p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name)) return null;
    params.push(p.name.text);
  }
  const allowed = new Set(params);
  let expr: ts.Expression;
  if (ts.isBlock(node.body)) {
    if (node.body.statements.length !== 1) return null;
    const stmt = node.body.statements[0];
    if (!stmt || !ts.isReturnStatement(stmt) || !stmt.expression) return null;
    expr = stmt.expression;
  } else {
    expr = node.body;
  }
  let usesSecondParam = false;
  function isPure(e: ts.Node): boolean {
    if (ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) {
      return true;
    }
    if (ts.isIdentifier(e)) {
      if (!allowed.has(e.text)) return false;
      if (params.length >= 2 && e.text === params[1]) usesSecondParam = true;
      return true;
    }
    if (ts.isParenthesizedExpression(e)) return isPure(e.expression);
    if (ts.isPrefixUnaryExpression(e)) return PURE_UNARY.has(e.operator) && isPure(e.operand);
    if (ts.isBinaryExpression(e)) {
      return PURE_BINARY.has(e.operatorToken.kind) && isPure(e.left) && isPure(e.right);
    }
    if (ts.isConditionalExpression(e)) {
      return isPure(e.condition) && isPure(e.whenTrue) && isPure(e.whenFalse);
    }
    return false;
  }
  if (!isPure(expr)) return null;
  return { pure: true, arity: params.length, usesSecondParam };
}
