import ts from "typescript";
import type { FunctionBody, FunctionId, Numeric } from "./ast.ts";
import type { ModuleIR, Span } from "./ir.ts";

export interface PureCallback {
  params: string[];
  body: string;
}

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

function extractPureCallback(
  node: ts.Expression, source: ts.SourceFile,
): PureCallback | null {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null;
  if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return null;
  if (node.parameters.length > 2) return null; // Never observe 3rd `array` param.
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
    if (!ts.isReturnStatement(stmt) || !stmt.expression) return null;
    expr = stmt.expression;
  } else {
    expr = node.body;
  }
  function isPure(e: ts.Node): boolean {
    if (ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) {
      return true;
    }
    if (ts.isIdentifier(e)) return allowed.has(e.text);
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
  return { params, body: expr.getText(source) };
}

function inlineCallback(cb: PureCallback, args: string[]): string {
  let out = `(${cb.body})`;
  for (let i = 0; i < cb.params.length; ++i) {
    const replacement = args[i] ?? "undefined";
    out = out.replace(new RegExp(`\\b${cb.params[i]}\\b`, "g"), `(${replacement})`);
  }
  return out;
}

export function analyzeFusions(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  ir: ModuleIR,
  _id: FunctionId,
  numeric: Numeric,
  arrayKind: (node: ts.Expression) => "ArrayNumber" | "ArrayAny" | null,
  typeKeys: (t: ts.Type) => string[] | null,
  typeShapes: Map<string, Set<string>>,
  fnDecls: Map<string, FunctionBody>,
  exportedFnNames: Map<string, string>,
) {
  let serial = 0;
  for (const fnIr of ir.functions) {
    const decl = fnDecls.get(fnIr.id);
    const exportName = exportedFnNames.get(fnIr.id);
    if (!decl || !exportName || decl.getText(source).length > 4096) continue;
    const fusions: { span: Span; replacement: string; kind: "array-pipeline" | "object-values"; shape?: string }[] = [];

    function walk(node: ts.Node) {
      if (ts.isFunctionLike(node) && node !== decl) return;
      if (ts.isReturnStatement(node) && node.expression && ts.isCallExpression(node.expression) &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.name.text === "reduce" && node.expression.arguments.length === 2 &&
          numeric(node.expression.arguments[1])) {
        const call = node.expression;
        const reduceCb = extractPureCallback(call.arguments[0], source);
        if (reduceCb) {
          const initText = call.arguments[1].getText(source);
          const stages: { op: "filter" | "map"; cb: PureCallback }[] = [];
          let cur: ts.Expression = call.expression.expression;
          let validChain = true;
          while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) &&
                 (cur.expression.name.text === "filter" || cur.expression.name.text === "map") &&
                 cur.arguments.length === 1) {
            const stageCb = extractPureCallback(cur.arguments[0], source);
            if (!stageCb) { validChain = false; break; }
            stages.unshift({ op: cur.expression.name.text as "filter" | "map", cb: stageCb });
            cur = cur.expression.expression;
          }
          // Pattern A: return arr.filter(f).map(g).reduce(h, init)
          if (validChain && stages.length >= 1 && arrayKind(cur) === "ArrayNumber") {
            const k = serial++;
            const arrVar = `__tl_arr_${k}`;
            const accVar = `__tl_acc_${k}`;
            const idxVar = `__tl_i_${k}`;
            const valVar = `__tl_v_${k}`;
            let curIdx = idxVar;
            let preLoop = "";
            let body = `let ${valVar} = ${arrVar}[${idxVar}];`;
            let closeBraces = "";
            for (let s = 0; s < stages.length; ++s) {
              const st = stages[s];
              if (st.op === "filter") {
                const nextIdx = `__tl_j_${k}_${s}`;
                preLoop += ` let ${nextIdx} = 0;`;
                body += ` if (${inlineCallback(st.cb, [valVar, curIdx])}) {`;
                curIdx = nextIdx;
                closeBraces = ` ++${nextIdx}; }` + closeBraces;
              } else {
                body += ` ${valVar} = ${inlineCallback(st.cb, [valVar, curIdx])};`;
              }
            }
            body += ` ${accVar} = ${inlineCallback(reduceCb, [accVar, valVar])};${closeBraces}`;
            const replacement =
              `{ const ${arrVar} = ${cur.getText(source)}; let ${accVar} = ${initText};${preLoop} for (let ${idxVar} = 0; ${idxVar} < ${arrVar}.length; ++${idxVar}) { ${body} } return ${accVar}; }`;
            fusions.push({ span: [node.getStart(source), node.end], replacement, kind: "array-pipeline" });
            return;
          }
          // Pattern B: return Object.values(obj).reduce(h, init) with unique all-Double fixed shape
          if (validChain && stages.length === 0 && ts.isCallExpression(cur) &&
              ts.isPropertyAccessExpression(cur.expression) &&
              ts.isIdentifier(cur.expression.expression) &&
              cur.expression.expression.text === "Object" &&
              cur.expression.name.text === "values" && cur.arguments.length === 1) {
            const targetObj = cur.arguments[0];
            const keys = typeKeys(checker.getTypeAtLocation(targetObj));
            if (keys && keys.length === 1) {
              const shapes = typeShapes.get(keys[0]);
              if (shapes && shapes.size === 1) {
                const [shapeSpec] = shapes;
                if (!shapeSpec.includes("|")) { // All-Double fixed shape
                  const propNames = shapeSpec.split(",");
                  if (propNames.length >= 1 && propNames.length <= 16) {
                    const objVar = `__tl_obj_${serial++}`;
                    let expr = `(${initText})`;
                    for (const prop of propNames) {
                      expr = inlineCallback(reduceCb, [expr, `${objVar}.${prop}`]);
                    }
                    const replacement = `{ const ${objVar} = ${targetObj.getText(source)}; return ${expr}; }`;
                    fusions.push({
                      span: [node.getStart(source), node.end],
                      replacement,
                      kind: "object-values",
                      shape: shapeSpec,
                    });
                    return;
                  }
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(decl.body);
    if (fusions.length) {
      (ir.fusions ??= []).push({ target: fnIr.id, targetName: exportName, sites: fusions });
    }
  }
}
