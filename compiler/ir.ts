// The persisted frontend IR contains source coordinates and IDs, never AST nodes.
import type { SourceMapPayload } from "node:module";
import type { BinaryOperator } from "./leaf-isa.ts";

export type Span = [start: number, end: number];
type Located = { span: Span };
type FieldRepresentation = "Double" | "Tagged";
export type TypedArrayName =
  | "Int8Array" | "Uint8Array" | "Uint8ClampedArray"
  | "Int16Array" | "Uint16Array"
  | "Int32Array" | "Uint32Array"
  | "Float32Array" | "Float64Array";
export type ElementReceiverKind = TypedArrayName | "ArrayNumber" | "ArrayAny" | "String";
export type Site = Located & { anchor: number } & (
  | { kind: "binary" | "compare"; op: string; operands: string[]; prediction: "Number" | "String" | null }
  | { kind: "unary"; op: string; operand: string; prediction: "Number" | null }
  | { kind: "load" | "store"; key: string; prediction: FieldRepresentation | null;
      receiverShape?: string;
      builtinMethod?: string;
      binding?: Located & { captured: boolean } }
  | { kind: "element-load" | "element-store"; typedArray: ElementReceiverKind; op?: string;
      prediction: "Number" | null }
  | { kind: "empty-array"; elementsKind: "Double" }
  | { kind: "for-of"; arrayKind: "ArrayNumber" | "ArrayAny" }
  | { kind: "call-target"; target: string }
  | { kind: "allocation"; object: number;
      fields: (Located & { name: string; prediction: FieldRepresentation })[] }
);

export type ValueType = "number" | "string" | "boolean" | "reference" | "unknown";
export type Recipe =
  | { op: "object"; object: number }
  | { op: "parameter"; index: number }
  | { op: "number" | "string"; text: string }
  | { op: "boolean"; value: boolean }
  | { op: "binary"; operator: BinaryOperator; left: number; right: number }
  | { op: "evaluate" };

export type ObjectUse = Located & (
  | { op: "materialize" | "return" }
  | { op: "load"; field: number }
  | { op: "store"; field: number; valueSpan: Span }
  | { op: "argument"; target: string; parameter: number }
);

export interface VirtualObject extends Located {
  id: number;
  owner: string;
  shape: number;
  fields: number[];
  aliases: Span[];
  uses: ObjectUse[];
  effects?: string[];
}

export interface VirtualObjects {
  version: 1;
  shapes: { prototype: "Object"; keys: string[] }[];
  objects: VirtualObject[];
  values: (Located & { type: ValueType } & Recipe)[];
}

export interface Summary {
  readPaths?: string[];
  writePaths?: string[];
  reads: string[];
  writes: string[];
  effects: string[];
  targets: { id: string; parameter: number; path?: string }[];
}

// A string in a postfix program contains the bytes of a binary64 constant.
export type Program = (number | string)[];
type Result = Located & { object: number; fields: string[] };
export type NumericLeaf = { arity: number; program: Program; result?: Result; inputs?: never };
export type ObjectRecipe = { keys: string[]; refs: number[] };
export type AggregateLeaf = { paths?: string[][]; tree?: ObjectRecipe[]; inputs: string; outputs: string; program: Program; result: Result };

type Call = Located & { target: string };
export type Writeback = { writebacks: number[]; returns: "number" | "argument" | "undefined" };
export interface FunctionIR extends Located {
  id: string;
  name: string;
  sites: Site[];
  calls: Call[];
  parameters: Summary[];
  numericLeaf?: NumericLeaf;
  aggregateLeaf?: AggregateLeaf;
  mutationLeaf?: Writeback & { inputs: string; outputs: string; paths: string[][]; program: Program };
  pathLeaf?: { inputs: string; outputs: "D"; paths: string[][]; program: Program };
  deferredResult?: Span;
  resultDemand?: { caller: string; mask: string }[];
}

export type Allocation = Located & Summary & {
  object?: number;
  reason?: string;
  entry?: string;
  unboxed?: boolean;
  argumentObjects?: number[];
  deferred?: boolean;
} & (
  | { caller?: never; reason: string }
  | { caller: string; target: string; fields: string[]; call: Span } & (
      | { body: string; program?: Program; inputs?: never }
      | { inputs: string; outputs: string; program: Program; body?: string }
    )
);

export interface BuiltinSummary {
  target: string;
  requires: ("frozen-global" | "number-argument" | "builtin-identity" | "ordinary-writable-array")[];
  retains: "unknown" | "arguments-in-receiver"[];
  callsUserCode?: boolean;
  mayThrow?: boolean;
  result?: "number" | "boolean";
  writes?: "receiver"[];
  callbackExposes?: ("element" | "index" | "receiver")[];
  speciesLookup?: boolean;
}

export interface ModuleIR {
  version: 1;
  moduleId: string;
  typescript: string;
  shapes: (Located & { name: string; fields: { name: string; type: string }[] })[];
  classes?: { name: string; shape: string }[];
  callbackSpecs?: { target: string; targetName: string; paramIndex: number; paramName: string; callback: string; callSites: { caller: string; anchor: number; span: Span }[] }[];
  fusions?: { target: string; targetName: string; sites: { span: Span; replacement: string; kind: "array-pipeline" | "object-values"; shape?: string }[] }[];
  functions: FunctionIR[];
  builtinCalls: (Located & BuiltinSummary)[];
  virtualObjects: VirtualObjects;
  exports: { name: string; id: string }[];
  moduleSites: Site[];
  moduleCalls: Call[];
  allocations: Allocation[];
}

export interface Unit {
  ir: ModuleIR;
  javascript: string;
  lineStarts: readonly number[];
  sourceMap: SourceMapPayload & { sourcesContent: [string] };
}

// An invalid index means two compiler passes disagree about the same IR.
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Invalid compiler index ${index} (length ${items.length})`);
  return item;
}
