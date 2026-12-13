import ts from "typescript";
import { unwrap, type Numeric } from "./ast.ts";
import { at, type ModuleIR, type Program } from "./ir.ts";

// Each distinct path gets one private argument. The caller must prove
// ordinary data properties and check every number before calling this code.
export function pathProgram(parameter: ts.Symbol, checker: ts.TypeChecker,
                            numeric: Numeric, ir: ModuleIR) {
  const paths: string[][] = [];
  const program: Program = [];
  function field(node: ts.Expression) {
    let n = unwrap(node);
    const path: string[] = [];
    while (ts.isPropertyAccessExpression(n) && !n.questionDotToken && ts.isIdentifier(n.name)) {
      path.unshift(n.name.text);
      n = unwrap(n.expression);
    }
    if (!path.length || path.length > 64 || !ts.isIdentifier(n) ||
        checker.getSymbolAtLocation(n) !== parameter) return -1;
    const index = paths.findIndex(p => p.join(".") === path.join("."));
    return index >= 0 ? index : paths.push(path) - 1;
  }

  function emit(node: ts.Expression): boolean {
    const n = unwrap(node);
    if (!numeric(n)) return false;
    if (ts.isNumericLiteral(n)) {
      const bits = Buffer.alloc(8);
      bits.writeDoubleLE(Number(n.text));
      program.push(bits.toString("hex"));
    } else if (ts.isCallExpression(n) && n.arguments.length === 1 &&
        ir.builtinCalls.some(b => b.target === "Math.sqrt" && b.span[0] === n.getStart() && b.span[1] === n.end)) {
      if (!emit(at(n.arguments, 0))) return false;
      program.push(14);
    } else if (ts.isConditionalExpression(n)) {
      // Only speculate both arms when neither can execute user code.
      const test = unwrap(n.condition);
      if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.LessThanToken ||
          !emit(test.left) || !emit(test.right) || !emit(n.whenTrue) || !emit(n.whenFalse)) return false;
      program.push(15);
    } else if (ts.isBinaryExpression(n)) {
      if (n.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken &&
          ts.isNumericLiteral(n.right) && Number(n.right.text) === 2) {
        const index = field(n.left);
        if (index < 0 || !numeric(n.left)) return false;
        program.push(16 + index, 16 + index, 11);
      } else {
        const op = ["+", "-", "*", "/"].indexOf(n.operatorToken.getText());
        if (op < 0 || !emit(n.left) || !emit(n.right)) return false;
        program.push(9 + op);
      }
    } else {
      const index = field(n);
      if (index < 0) return false;
      program.push(16 + index);
    }
    return true;
  }

  function compile(expressions: ts.Expression[]) {
    for (const expression of expressions) {
      if (!emit(expression)) return;
      program.push(13);
    }
    if (!paths.length || paths.length > 252 || program.length > 32768) return;
    return { inputs: "D".repeat(paths.length), paths, program };
  }
  return { compile };
}
