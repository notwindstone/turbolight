// Shared postfix ISA, object-recipe sentinels, and ABI limits for Turbolight
// leaf functions. Must stay in sync with v8/src/compiler/turbolight-hints.h
// and v8/src/compiler/turbolight-aot.cc (ReadSites, ReadAggregate, ReadResultTree).

export const LeafOp = {
  Constant: 8,
  Add: 9,
  Sub: 10,
  Mul: 11,
  Div: 12,
  Result: 13,
  Sqrt: 14,
  SelectLessThan: 15,
  InputBase: 16,
} as const;

export const LeafLimit = {
  MaxCompactInputs: 8,
  MaxCompactStackDepth: 6,
  MaxCompactProgram: 128,
  MaxAggregateFields: 252,
  MaxAggregateProgram: 32768,
  MaxPathDepth: 64,
  MaxTreeFields: 1024,
} as const;

// Nonnegative refs name scalar outputs; -1..-252 name earlier postorder objects.
export const RecipeRef = {
  True: -253,
  False: -254,
} as const;

export const WritebackReturnKind = {
  number: 0,
  argument: 1,
  undefined: 2,
} as const;

export type BinaryOperator = "+" | "-" | "*" | "/";
export type LeafBinaryOp =
  | typeof LeafOp.Add
  | typeof LeafOp.Sub
  | typeof LeafOp.Mul
  | typeof LeafOp.Div;

const BINARY_OPS: Readonly<Record<BinaryOperator, LeafBinaryOp>> = {
  "+": LeafOp.Add,
  "-": LeafOp.Sub,
  "*": LeafOp.Mul,
  "/": LeafOp.Div,
};

const COMPOUND_ASSIGN_OPS = new Map<string, LeafBinaryOp>([
  ["+=", LeafOp.Add],
  ["-=", LeafOp.Sub],
  ["*=", LeafOp.Mul],
  ["/=", LeafOp.Div],
]);

export function isBinaryOperator(op: string): op is BinaryOperator {
  return Object.hasOwn(BINARY_OPS, op);
}

export function binaryOp(op: string): LeafBinaryOp | undefined {
  return isBinaryOperator(op) ? BINARY_OPS[op] : undefined;
}

export function binaryOpFor(op: BinaryOperator): LeafBinaryOp {
  return BINARY_OPS[op];
}

export function compoundAssignOp(op: string): LeafBinaryOp | undefined {
  return COMPOUND_ASSIGN_OPS.get(op);
}

export function compactInputOp(index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= LeafLimit.MaxCompactInputs) {
    throw new RangeError(`Invalid compact leaf input index ${index}`);
  }
  return index;
}

export function aggregateInputOp(index: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= LeafLimit.MaxAggregateFields) {
    throw new RangeError(`Invalid aggregate leaf input index ${index}`);
  }
  return LeafOp.InputBase + index;
}

export function inputOp(index: number, compact: boolean): number {
  return compact ? compactInputOp(index) : aggregateInputOp(index);
}

export function encodeConstant(value: number): string {
  const bits = Buffer.allocUnsafe(8);
  bits.writeDoubleLE(value);
  return bits.toString("hex");
}

const CONSTANT_HEX = /^[0-9a-f]{16}$/i;

export function decodeConstant(hex: string): Buffer<ArrayBuffer> {
  if (!CONSTANT_HEX.test(hex)) {
    throw new Error(`Invalid binary64 constant encoding: ${hex}`);
  }
  return Buffer.from(hex, "hex");
}
