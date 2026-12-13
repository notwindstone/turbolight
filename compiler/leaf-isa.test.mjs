import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compileUnit } from "./frontend.ts";
import { encodeSites } from "./sites.ts";
import {
  aggregateInputOp,
  binaryOp,
  binaryOpFor,
  compactInputOp,
  compoundAssignOp,
  decodeConstant,
  encodeConstant,
  inputOp,
  isBinaryOperator,
  LeafLimit,
  LeafOp,
  LeafProgramBuilder,
  RecipeRef,
  WritebackReturnKind,
} from "./leaf-isa.ts";

test("leaf ISA opcodes, sentinels and limits match the V8 wire contract", () => {
  assert.deepEqual(LeafOp, {
    Constant: 8,
    Add: 9,
    Sub: 10,
    Mul: 11,
    Div: 12,
    Result: 13,
    Sqrt: 14,
    SelectLessThan: 15,
    InputBase: 16,
  });
  assert.deepEqual(RecipeRef, { True: -253, False: -254 });
  assert.deepEqual(WritebackReturnKind, { number: 0, argument: 1, undefined: 2 });
  assert.deepEqual(LeafLimit, {
    MaxCompactInputs: 8,
    MaxCompactStackDepth: 6,
    MaxCompactProgram: 128,
    MaxAggregateFields: 252,
    MaxAggregateProgram: 32768,
    MaxPathDepth: 64,
    MaxTreeFields: 1024,
  });
});

test("input opcode helpers validate bounds for compact and aggregate ABIs", () => {
  assert.equal(compactInputOp(0), 0);
  assert.equal(compactInputOp(7), 7);
  assert.equal(aggregateInputOp(0), 16);
  assert.equal(aggregateInputOp(251), 267);
  assert.equal(inputOp(3, true), 3);
  assert.equal(inputOp(3, false), 19);

  for (const bad of [-1, 8, 1.5, Number.NaN]) {
    assert.throws(() => compactInputOp(bad), RangeError);
  }
  for (const bad of [-1, 252, 1.5, Number.NaN]) {
    assert.throws(() => aggregateInputOp(bad), RangeError);
  }
});

test("operator mappings cover binary and compound-assignment arithmetic", () => {
  for (const [op, expected] of [
    ["+", LeafOp.Add],
    ["-", LeafOp.Sub],
    ["*", LeafOp.Mul],
    ["/", LeafOp.Div],
  ]) {
    assert.equal(isBinaryOperator(op), true);
    assert.equal(binaryOp(op), expected);
    assert.equal(binaryOpFor(op), expected);
    assert.equal(compoundAssignOp(op + "="), expected);
  }
  for (const invalid of ["", "%", "**", "=", "==", "+="]) {
    assert.equal(isBinaryOperator(invalid), false);
    assert.equal(binaryOp(invalid), undefined);
  }
  for (const invalid of ["", "=", "+", "%=", "**="]) {
    assert.equal(compoundAssignOp(invalid), undefined);
  }
});

test("binary64 constant encoding round-trips special IEEE 754 values and rejects malformed hex", () => {
  for (const value of [0, -0, 1, -0.125, Math.PI, Infinity, -Infinity]) {
    const encoded = encodeConstant(value);
    assert.equal(encoded.length, 16);
    const decoded = decodeConstant(encoded);
    assert.equal(decoded.length, 8);
    assert.ok(Object.is(decoded.readDoubleLE(), value));
  }
  assert.ok(Number.isNaN(decodeConstant(encodeConstant(NaN)).readDoubleLE()));
  for (const bad of ["", "00", "zzzzzzzzzzzzzzzz", "00000000000000000"]) {
    assert.throws(() => decodeConstant(bad), /Invalid binary64 constant/);
  }
});

test("exceeding MaxAggregateFields distinct paths declines cleanly without throwing", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-isa-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const count = LeafLimit.MaxAggregateFields + 1;
  const fields = Array.from({ length: count }, (_, i) => `k${i}: number`).join("; ");
  const sum = Array.from({ length: count }, (_, i) => `p.k${i}`).join(" + ");
  const file = path.join(dir, "wide_paths.ts");
  fs.writeFileSync(file, `export function wide(p: { ${fields} }) { return ${sum}; }\n`);
  const { ir } = compileUnit(file);
  assert.equal(ir.functions[0]?.pathLeaf, undefined);
});

test("LeafProgramBuilder enforces compact stack depth and program length limits", () => {
  const ok = new LeafProgramBuilder(true);
  assert.equal(ok.pushInput(0), true);
  assert.equal(ok.pushConstant(2), true);
  assert.equal(ok.pushBinary(LeafOp.Mul), true);
  assert.deepEqual(ok.finish(), [0, encodeConstant(2), LeafOp.Mul]);

  const deep = new LeafProgramBuilder(true);
  for (let i = 0; i < LeafLimit.MaxCompactStackDepth; ++i) assert.equal(deep.pushInput(0), true);
  assert.equal(deep.pushInput(0), false);
  assert.equal(deep.finish(), undefined);

  const wide = new LeafProgramBuilder(false);
  assert.equal(wide.pushInput(0), true);
  assert.equal(wide.pushSqrt(), true);
  assert.equal(wide.pushResult(), true);
  assert.deepEqual(wide.finish(), [16, LeafOp.Sqrt, LeafOp.Result]);
});

test("encodeSites selects the exact TLS1..TLSA magic header for each feature tier", () => {
  const js = "export function f(x) { return x; }\n";
  const base = { end: 0, pos: 0, target: 34, entry: 0 };
  const magic = calls => encodeSites(js, [], calls).subarray(0, 4).toString("ascii");
  assert.equal(magic([]), "TLS1");
  assert.equal(magic([{ ...base, entry: 10 }]), "TLS2");
  assert.equal(magic([{ ...base, arity: 1, program: [0] }]), "TLS3");
  assert.equal(magic([{ ...base, arity: 1, program: [0, 0], result: { object: 0, fields: ["a", "b"], span: [0, 1] } }]), "TLS4");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 13] }]), "TLS5");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 13], demands: [{ caller: 34, mask: "1" }] }]), "TLS6");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 13], tree: [{ keys: ["a"], refs: [0] }] }]), "TLS7");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 13], paths: [["a"]] }]), "TLS8");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 16, 16, 16, 15, 13], paths: [["a"]] }]), "TLS9");
  assert.equal(magic([{ ...base, inputs: "D", outputs: "D", program: [16, 13], paths: [["a"]], writebacks: [0], returns: "undefined" }]), "TLSA");
});
