import ts from "typescript";
import { unwrap, type Numeric } from "./ast.ts";
import { at, type FunctionIR, type ModuleIR, type Program } from "./ir.ts";
import { aggregateInputOp, binaryOp, compoundAssignOp, encodeConstant, LeafLimit, LeafOp } from "./leaf-isa.ts";

// Each distinct path gets one private argument. The caller must prove
// ordinary data properties and check every number before calling this code.
export function pathProgram(parameter: ts.Symbol, checker: ts.TypeChecker,
                            numeric: Numeric, ir: ModuleIR) {
  const paths: string[][] = [];
  const program: Program = [];
  const aliases = new Map<ts.Symbol, string[]>([[parameter, []]]);
  const updates = new Map<number, Program>();
  function resolve(node: ts.Expression) {
    let n = unwrap(node);
    const path: string[] = [];
    while (ts.isPropertyAccessExpression(n) && !n.questionDotToken && ts.isIdentifier(n.name)) {
      path.unshift(n.name.text);
      n = unwrap(n.expression);
    }
    if (!ts.isIdentifier(n)) return;
    const binding = checker.getSymbolAtLocation(n);
    const base = binding && aliases.get(binding);
    if (base && path.length + base.length <= LeafLimit.MaxPathDepth) return [...base, ...path];
    return undefined;
  }

  function field(node: ts.Expression) {
    const path = resolve(node);
    if (!path?.length) return -1;
    const index = paths.findIndex(p => p.join(".") === path.join("."));
    if (index >= 0) return index;
    if (paths.length >= LeafLimit.MaxAggregateFields) return -1;
    return paths.push(path) - 1;
  }

  // Substitute the latest value of a field. Bound expansion for repeated
  // self-references and retain the original JS call when the budget runs out.
  function read(index: number) {
    const value = updates.get(index) ?? [aggregateInputOp(index)];
    if (program.length + value.length > LeafLimit.MaxAggregateProgram) return false;
    program.push(...value);
    return true;
  }

  function emit(node: ts.Expression): boolean {
    const n = unwrap(node);
    if (!numeric(n)) return false;
    if (ts.isNumericLiteral(n)) {
      program.push(encodeConstant(Number(n.text)));
    } else if (ts.isCallExpression(n) && n.arguments.length === 1 &&
        ir.builtinCalls.some(b => b.target === "Math.sqrt" && b.span[0] === n.getStart() && b.span[1] === n.end)) {
      if (!emit(at(n.arguments, 0))) return false;
      program.push(LeafOp.Sqrt);
    } else if (ts.isConditionalExpression(n)) {
      // Only speculate both arms when neither can execute user code.
      const test = unwrap(n.condition);
      if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.LessThanToken ||
          !emit(test.left) || !emit(test.right) || !emit(n.whenTrue) || !emit(n.whenFalse)) return false;
      program.push(LeafOp.SelectLessThan);
    } else if (ts.isBinaryExpression(n)) {
      if (n.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken &&
          ts.isNumericLiteral(n.right) && Number(n.right.text) === 2) {
        const index = field(n.left);
        if (index < 0 || !numeric(n.left)) return false;
        if (!read(index) || !read(index)) return false;
        program.push(LeafOp.Mul);
      } else {
        const op = binaryOp(n.operatorToken.getText());
        if (op === undefined || !emit(n.left) || !emit(n.right)) return false;
        program.push(op);
      }
    } else {
      const index = field(n);
      if (index < 0) return false;
      if (!read(index)) return false;
    }
    return true;
  }

  function compile(expressions: ts.Expression[]) {
    for (const expression of expressions) {
      if (!emit(expression)) return;
      program.push(LeafOp.Result);
    }
    if (!paths.length || paths.length > LeafLimit.MaxAggregateFields || program.length > LeafLimit.MaxAggregateProgram) return;
    return { inputs: "D".repeat(paths.length), paths, program };
  }

  function mutation(body: ts.Block): FunctionIR["mutationLeaf"] {
    let result: ts.Expression | undefined;
    let budget: number = LeafLimit.MaxAggregateProgram;
    for (const statement of body.statements) {
      if (ts.isReturnStatement(statement) && statement === body.statements.at(-1)) {
        result = statement.expression;
        break;
      }
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
        for (const d of statement.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer || numeric(d.initializer)) return;
          const path = resolve(d.initializer);
          const symbol = checker.getSymbolAtLocation(d.name);
          if (!symbol || !path) return;
          aliases.set(symbol, path);
        }
        continue;
      }
      if (!ts.isExpressionStatement(statement)) return;
      const n = unwrap(statement.expression);
      let index: number;
      if (ts.isBinaryExpression(n)) {
        const token = n.operatorToken.getText();
        const op = token === "=" ? null : compoundAssignOp(token);
        index = field(n.left);
        if (op === undefined || index < 0 || !numeric(n.left) || (op !== null && !read(index)) || !emit(n.right)) return;
        if (op !== null) program.push(op);
      } else if (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) {
        const increment = n.operator === ts.SyntaxKind.PlusPlusToken;
        if (!increment && n.operator !== ts.SyntaxKind.MinusMinusToken) return;
        index = field(n.operand);
        if (index < 0 || !numeric(n.operand) || !read(index)) return;
        program.push(encodeConstant(1), increment ? LeafOp.Add : LeafOp.Sub);
      } else return;
      if ((budget -= program.length) < 0) return;
      updates.set(index, program.splice(0));
    }
    if (!updates.size) return;
    const returns = !result ? "undefined" : resolve(result)?.length === 0 ? "argument" : "number";
    for (const value of updates.values()) program.push(...value, LeafOp.Result);
    const plan = compile(result && returns === "number" ? [result] : []);
    if (!plan) return;
    // Never elide an unused access that might have invoked a getter.
    for (const alias of aliases.values()) {
      if (!paths.some(p => p.length > alias.length && alias.every((k, i) => p[i] === k))) return;
    }
    const count = updates.size + Number(returns === "number");
    if (count > LeafLimit.MaxAggregateFields) return;
    return { ...plan, outputs: "D".repeat(count), writebacks: [...updates.keys()], returns };
  }
  return { compile, mutation };
}
