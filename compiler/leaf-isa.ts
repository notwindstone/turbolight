// Shared postfix ISA, object-recipe sentinels, and ABI limits for Turbolight
// leaf functions. Must stay in sync with v8/src/compiler/turbolight-hints.h
// and v8/src/compiler/turbolight-binding.cc (ReadSites, ReadLeafProgram, ReadResultTree).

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

export class LeafProgramBuilder {
  readonly program: (number | string)[] = [];
  private readonly compact: boolean;
  private depth = 0;
  private overflow = false;

  constructor(compact: boolean) {
    this.compact = compact;
  }

  private check(reserve = 0): boolean {
    if (this.overflow) return false;
    const ok = this.compact
      ? this.depth <= LeafLimit.MaxCompactStackDepth &&
        this.program.length + reserve <= LeafLimit.MaxCompactProgram
      : this.program.length + reserve <= LeafLimit.MaxAggregateProgram;
    if (!ok) this.overflow = true;
    return ok;
  }

  pushConstant(value: number): boolean {
    this.program.push(encodeConstant(value));
    ++this.depth;
    return this.check(this.compact ? 0 : 1);
  }

  pushInput(index: number): boolean {
    this.program.push(inputOp(index, this.compact));
    ++this.depth;
    return this.check(this.compact ? 0 : 1);
  }

  pushBinary(op: LeafBinaryOp): boolean {
    this.program.push(op);
    --this.depth;
    return this.check(this.compact ? 0 : 1);
  }

  pushSqrt(): boolean {
    this.program.push(LeafOp.Sqrt);
    return this.check(1);
  }

  pushSelectLessThan(): boolean {
    this.program.push(LeafOp.SelectLessThan);
    this.depth -= 3;
    return this.check(1);
  }

  pushResult(): boolean {
    this.program.push(LeafOp.Result);
    this.depth = 0;
    return this.check(0);
  }

  pushSlice(ops: readonly (number | string)[]): boolean {
    if (this.overflow || this.program.length + ops.length > LeafLimit.MaxAggregateProgram) {
      this.overflow = true;
      return false;
    }
    this.program.push(...ops);
    return true;
  }

  take(): (number | string)[] {
    this.depth = 0;
    this.overflow = false;
    return this.program.splice(0);
  }

  finish(): (number | string)[] | undefined {
    return this.overflow ? undefined : this.program;
  }
}
