import ts from "typescript";
import type { FunctionBody, FunctionId, Numeric } from "./ast.ts";
import type { ModuleIR, Span } from "./ir.ts";

export interface PureCallback {
  params: string[];
  body: string;
}

export type PipelineSource =
  | { kind: "array"; exprText: string; reversed?: boolean }
  | { kind: "object-values"; exprText: string; props: string[]; shape: string };

export type StreamOp =
  | { kind: "filter"; cb: PureCallback }
  | { kind: "map"; cb: PureCallback };

export type PostArrayOp =
  | { kind: "sort"; cmpText: string }
  | { kind: "reverse" };

export type PipelineSink =
  | { kind: "reduce"; cb: PureCallback; initText: string }
  | { kind: "collect"; postOps: PostArrayOp[] };

export interface Pipeline {
  source: PipelineSource;
  ops: StreamOp[];
  sink: PipelineSink;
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

function parseSource(
  expr: ts.Expression,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  arrayKind: (node: ts.Expression) => "ArrayNumber" | "ArrayAny" | null,
  typeKeys: (t: ts.Type) => string[] | null,
  typeShapes: Map<string, Set<string>>,
): PipelineSource | null {
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Object" &&
      expr.expression.name.text === "values" && expr.arguments.length === 1) {
    const targetObj = expr.arguments[0];
    const keys = typeKeys(checker.getTypeAtLocation(targetObj));
    if (keys && keys.length === 1) {
      const shapes = typeShapes.get(keys[0]);
      if (shapes && shapes.size === 1) {
        const [shapeSpec] = shapes;
        if (!shapeSpec.includes("|")) {
          const props = shapeSpec.split(",");
          if (props.length >= 1 && props.length <= 16) {
            return { kind: "object-values", exprText: targetObj.getText(source), props, shape: shapeSpec };
          }
        }
      }
    }
    return null;
  }
  if (arrayKind(expr) === "ArrayNumber") {
    return { kind: "array", exprText: expr.getText(source) };
  }
  return null;
}

function parsePipeline(
  expr: ts.Expression,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  numeric: Numeric,
  arrayKind: (node: ts.Expression) => "ArrayNumber" | "ArrayAny" | null,
  typeKeys: (t: ts.Type) => string[] | null,
  typeShapes: Map<string, Set<string>>,
): Pipeline | null {
  let cur = expr;
  let sink: PipelineSink | null = null;
  const postOps: PostArrayOp[] = [];
  let reversedBeforeReduce = false;

  // 1. Parse terminal sink: either .reduce(h, init) or trailing array barriers/post-ops.
  if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) &&
      cur.expression.name.text === "reduce" && cur.arguments.length === 2 &&
      numeric(cur.arguments[1])) {
    const reduceCb = extractPureCallback(cur.arguments[0], source);
    if (!reduceCb) return null;
    sink = { kind: "reduce", cb: reduceCb, initText: cur.arguments[1].getText(source) };
    cur = cur.expression.expression;
    // Allow .toReversed() right before .reduce() when no index-dependent ops break symmetry.
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) &&
        cur.expression.name.text === "toReversed" && cur.arguments.length === 0) {
      reversedBeforeReduce = true;
      cur = cur.expression.expression;
    }
  } else {
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if ((m === "toSorted" || m === "sort") && cur.arguments.length === 1) {
        const cmp = extractPureCallback(cur.arguments[0], source);
        if (!cmp || cmp.params.length !== 2) return null;
        postOps.unshift({ kind: "sort", cmpText: cur.arguments[0].getText(source) });
        cur = cur.expression.expression;
      } else if ((m === "toReversed" || m === "reverse") && cur.arguments.length === 0) {
        postOps.unshift({ kind: "reverse" });
        cur = cur.expression.expression;
      } else {
        break;
      }
    }
    sink = { kind: "collect", postOps };
  }

  // 2. Peel composable streaming ops (filter / map) in reverse order.
  const ops: StreamOp[] = [];
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const m = cur.expression.name.text;
    if ((m === "filter" || m === "map") && cur.arguments.length === 1) {
      const cb = extractPureCallback(cur.arguments[0], source);
      if (!cb) return null;
      ops.unshift({ kind: m, cb });
      cur = cur.expression.expression;
    } else {
      break;
    }
  }

  // 3. Parse source.
  const src = parseSource(cur, source, checker, arrayKind, typeKeys, typeShapes);
  if (!src) return null;

  // 4. Profitability and soundness checks.
  if (reversedBeforeReduce) {
    // Only reverse-iterate directly over an array when no callback observes index.
    if (src.kind !== "array" || ops.some(o => o.cb.params.length > 1) ||
        (sink.kind === "reduce" && sink.cb.params.length > 2)) {
      return null;
    }
    src.reversed = true;
  }
  if (sink.kind === "collect") {
    // Never mutate the input array in-place: require a fresh private stream (ops >= 1 or object-values).
    const producesFreshArray = src.kind === "object-values" || ops.length >= 1;
    if (!producesFreshArray) return null;
    // Profitable if we eliminate at least 1 intermediate allocation.
    const stagesEliminated = (src.kind === "object-values" ? 1 : 0) + ops.length + postOps.length;
    if (stagesEliminated < 2) return null;
  } else {
    // Reduce sink: profitable for any ObjectValuesSource or >= 1 stream op / reversed.
    if (src.kind === "array" && ops.length === 0 && !src.reversed) return null;
  }

  return { source: src, ops, sink };
}

function lowerPipeline(p: Pipeline, k: number): string {
  const valVar = `__tl_v_${k}`;
  const outVar = p.sink.kind === "reduce" ? `__tl_acc_${k}` : `__tl_out_${k}`;
  const initDecl = p.sink.kind === "reduce"
    ? `let ${outVar} = ${p.sink.initText};`
    : `const ${outVar} = [];`;

  let preLoop = "";
  const buildStepBody = (idxExpr: string, valInit: string) => {
    let curIdx = idxExpr;
    let body = `let ${valVar} = ${valInit};`;
    let closeBraces = "";
    for (let s = 0; s < p.ops.length; ++s) {
      const st = p.ops[s];
      if (st.kind === "filter") {
        const nextIdx = `__tl_j_${k}_${s}`;
        if (!preLoop.includes(`let ${nextIdx} = 0;`)) preLoop += ` let ${nextIdx} = 0;`;
        body += ` if (${inlineCallback(st.cb, [valVar, curIdx])}) {`;
        curIdx = nextIdx;
        closeBraces = ` ++${nextIdx}; }` + closeBraces;
      } else {
        body += ` ${valVar} = ${inlineCallback(st.cb, [valVar, curIdx])};`;
      }
    }
    if (p.sink.kind === "reduce") {
      body += ` ${outVar} = ${inlineCallback(p.sink.cb, [outVar, valVar])};`;
    } else {
      body += ` ${outVar}.push(${valVar});`;
    }
    return body + closeBraces;
  };

  let core = "";
  if (p.source.kind === "array") {
    const arrVar = `__tl_arr_${k}`;
    const idxVar = `__tl_i_${k}`;
    const step = buildStepBody(idxVar, `${arrVar}[${idxVar}]`);
    const loopHeader = p.source.reversed
      ? `for (let ${idxVar} = ${arrVar}.length - 1; ${idxVar} >= 0; --${idxVar})`
      : `for (let ${idxVar} = 0; ${idxVar} < ${arrVar}.length; ++${idxVar})`;
    core = `const ${arrVar} = ${p.source.exprText}; ${initDecl}${preLoop} ${loopHeader} { ${step} }`;
  } else {
    const objVar = `__tl_obj_${k}`;
    const steps = p.source.props.map((prop, i) => `{ ${buildStepBody(String(i), `${objVar}.${prop}`)} }`).join(" ");
    core = `const ${objVar} = ${p.source.exprText}; ${initDecl}${preLoop} ${steps}`;
  }

  let post = "";
  if (p.sink.kind === "collect") {
    for (const op of p.sink.postOps) {
      if (op.kind === "sort") post += ` ${outVar}.sort(${op.cmpText});`;
      else post += ` ${outVar}.reverse();`;
    }
  }
  return `{ ${core}${post} return ${outVar}; }`;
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
      if (ts.isReturnStatement(node) && node.expression) {
        const pipeline = parsePipeline(node.expression, source, checker, numeric, arrayKind, typeKeys, typeShapes);
        if (pipeline) {
          fusions.push({
            span: [node.getStart(source), node.end],
            replacement: lowerPipeline(pipeline, serial++),
            kind: pipeline.source.kind === "object-values" ? "object-values" : "array-pipeline",
            ...(pipeline.source.kind === "object-values" && { shape: pipeline.source.shape }),
          });
          return;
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
