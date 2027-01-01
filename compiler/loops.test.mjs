import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkRetirement, compileFixture, root } from "./test-support.mjs";

for (const [outputType, inputType] of [["Float64", "Float64"], ["Int16", "Float32"]]) {
  test(`versioned ${outputType}/${inputType} loops keep fractional limits native and resume after earlier stores`, t => {
    const { run, diagnostics } = compileFixture(t, `
      const output = new ${outputType}Array(8);
      const input = new ${inputType}Array(4);
      export function run(limit: number, divisor: number) {
        const end = limit / divisor;
        let total = 0;
        for (let index = 0; index < end; ++index) {
          output[index] = output[index] + 1;
          total += input[index];
        }
        return total + output[0] + output[3] * 10 + output[4] * 100;
      }
    `, "--module", "run", ["--explain"]);
    assert.match(diagnostics, /typed-loop step=1 bounds=2/);
    const result = run("[4,1]", "[5,2]", "[0,0]", "[-1,1]", "[4,1]", "[5,1]", "[0,1]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "11\n12\n12\n12\n23\nNaN\n134\n");
    checkRetirement(result, 6, 7);
  });
}

test("nested loops share invariant trip and range guards without forcing zero-trip accesses", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run(rows: number, width: number) {
      const end = width - 0;
      const output = new Float64Array(32);
      let total = output[0];
      for (let row = 0; row < rows; ++row) {
        for (let column = 0; column < end; ++column) {
          output[column] = row + column;
          total += output[column];
        }
      }
      return total;
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop .*trip-hoist=1 range-hoist=1/);
  const result = run("[0,4294967297]", "[2,2.5]", "[2,4]", "[2,33]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\n9\n16\nNaN\n");
  checkRetirement(result, 4);
});

test("matrix trip checks cross two enclosing loops but not row-dependent bounds", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/matrix-kernel/fixture.ts"), "utf8");
  const { run, diagnostics } = compileFixture(t, source, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop .*affine=2 trip-hoist=2 range-hoist=0/);
  const result = run("[2,0]", "[3,0]", "[0,0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n111\n508\n");
});

test("row-relative bounds stay local and fallback does not replay earlier rows", t => {
  const { run, diagnostics } = compileFixture(t, `
    const output = new Float64Array(32);
    export function run(rows: number, width: number, pitch: number) {
      const end = width - 0;
      let total = 0;
      for (let row = 0; row < rows; ++row) {
        for (let column = 0; column < end; ++column) {
          const index = row * pitch + column;
          output[index] = output[index] + 1;
          total += output[index];
        }
      }
      return total + output[0] + output[3] * 10 + output[31] * 100;
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop .*affine=1 trip-hoist=1 range-hoist=0/);
  const result = run("[2,4,28]", "[2,4,29]", "[0,0,0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "119\nNaN\n222\n");
});

for (const [label, stride, target, relation, expected] of [
  ["recurrence", 1, "index + 1", "disjoint=0 same-iteration=1 carried=1 may-alias=0 unknown=0", "6"],
  ["separate residues", 2, "index + 1", "disjoint=1 same-iteration=1 carried=0 may-alias=0 unknown=0", "1"],
  ["different slopes", 1, "2 * index", "disjoint=0 same-iteration=1 carried=0 may-alias=0 unknown=1", "1"],
]) {
  test(`typed memory distinguishes ${label}`, t => {
    const { run, diagnostics } = compileFixture(t, `
      const values = new Float64Array(64);
      export function run(limit: number) {
        for (let index = 0; index < limit; index += ${stride}) values[${target}] = values[index] + 1;
        return values[${stride === 2 ? "limit - 1" : "limit"}];
      }
    `, "--module", "run", ["--explain"]);
    assert.ok(diagnostics.includes(`typed-memory storage=managed accesses=2 ${relation}`), diagnostics);
    assert.doesNotMatch(diagnostics, /managed-loop lanes=/);
    const result = run("[6]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${expected}\n`);
  });
}

test("typed memory treats offset views of the same buffer as possible aliases", t => {
  const { run, diagnostics } = compileFixture(t, `
    const buffer = new ArrayBuffer(520);
    const left = new Float64Array(buffer, 0, 64);
    const right = new Float64Array(buffer, 8, 64);
    export function run(limit: number) {
      for (let index = 0; index < limit; ++index) right[index] = left[index] + 1;
      return right[limit - 1];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-memory storage=managed accesses=2 disjoint=0 same-iteration=1 carried=0 may-alias=1/);
  assert.match(diagnostics, /managed-ranges views=2 disjoint-checks=1/);
  const result = run("[12]", "[7]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "12\n7\n");
});

for (const profile of [[], ["--compat"]]) {
  test(`managed SIMD checks byte ranges on each invocation ${profile}`, t => {
    const { diagnostics, run } = compileFixture(t, `
      const bytes = new ArrayBuffer(2048);
      const input = new Float64Array(bytes, 0, 64);
      const shifted = new Float64Array(bytes, 8, 64);
      const separate = new Float64Array(bytes, 1024, 64);
      export function run(n: number, overlap: boolean) {
        const out = overlap ? shifted : separate;
        for (let i = 0; i < n; ++i) out[i] = input[i] + 1;
        return out[n - 1];
      }
    `, "--module", "run", ["--explain", ...profile]);
    assert.match(diagnostics, /managed-loop lanes=2 simd=f64x2/);
    assert.match(diagnostics, /managed-ranges views=2 disjoint-checks=1/);
    const result = run("[31,false]", "[14,true]", "[7,true]", "[8,false]", "[1,true]",
                       "[64,true]", "[65,true]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1\n14\n7\n8\n1\n64\nundefined\n");
    checkRetirement(result, 7);
  });
}

for (const storage of ["ArrayBuffer", "SharedArrayBuffer"]) {
  test(`managed SIMD preserves completed stores across fallback with ${storage}`, t => {
    const { diagnostics, run } = compileFixture(t, `
      const values = new Float64Array(new ${storage}(512));
      export function run(n: number) {
        for (let i = 0; i < n; ++i) values[i] = values[i] + 1;
        return values[0] * 10000 + values[1] * 1000 + values[30] * 100
             + values[62] * 10 + values[63];
      }
    `, "--module", "run", ["--explain"]);
    assert.match(diagnostics, /managed-ranges views=1 disjoint-checks=0/);
    const result = run("[0]", "[2]", "[63]", "[64]", "[30.5]", "[65]", "[0]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n11000\n22110\n33221\n44321\n55432\n55432\n");
    checkRetirement(result, 6, 7);
  });
}

for (const profile of [[], ["--compat"]]) {
  test(`descending SIMD resumes at the first unprocessed counter ${profile}`, t => {
    const { run, diagnostics } = compileFixture(t, `
      const values = new Float64Array(64);
      export function run(end: number) {
        let i = 63;
        for (; i >= end; --i) values[i] = values[i] + 1;
        return i + values[63] * 10000 + values[62] * 1000 + values[1] * 100 + values[0] * 10;
      }
    `, "--module", "run", ["--explain", ...profile]);
    assert.match(diagnostics, /typed-loop step=-1 bounds=1/);
    assert.match(diagnostics, /managed-loop lanes=2 simd=f64x2/);
    const result = run("[64]", "[63]", "[62]", "[1]", "[0]", "[0.5]", "[-1]", "[64]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "63\n10062\n21061\n32100\n43209\n54310\n65418\n65483\n");
  });
}

test("typed memory reports same-iteration dependencies for descending stores", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(64);
    export function run(limit: number) {
      for (let index = 63; index >= limit; index -= 2) values[index] = values[index] + 1;
      return values[63] + values[61];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-memory storage=managed accesses=2 disjoint=0 same-iteration=2 carried=0 may-alias=0 unknown=0/);
  assert.doesNotMatch(diagnostics, /managed-loop lanes=/);
  const result = run("[0]", "[1.5]", "[64]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n4\n4\n");
});

test("typed memory declines a loop with only constant addresses", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(4);
    export function run(limit: number) {
      for (let index = 0; index < limit; ++index) values[1] = values[1] + index;
      return values[1];
    }
  `, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /typed-memory storage=managed/);
  const result = run("[4]", "[0]", "[1.5]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n6\n7\n");
});

test("typed memory declines floating index normalization", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(64);
    export function run(limit: number) {
      for (let index = 0; index < limit; index += 0.5) values[index] = values[index] + 1;
      return values[0];
    }
  `, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /typed-memory storage=managed/);
  const result = run("[4]", "[2.5]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n");
});

test("affine checks distinguish two indices into the same view after a store", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(7);
    export function run(limit: number) {
      let total = 0;
      for (let index = 0; index < limit; ++index) {
        values[2 * index] = values[2 * index] + 1;
        total += values[2 * index + 1];
      }
      return total + values[0] + 10 * values[4] + 100 * values[6];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop step=1 bounds=2 affine=2/);
  assert.match(diagnostics, /typed-memory storage=managed accesses=3 disjoint=1 same-iteration=2 carried=0 may-alias=0 unknown=0/);
  const result = run("[3]", "[4]", "[0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\nNaN\n122\n");
});

test("descending nonunit counters preserve the final overshoot", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(64);
    export function run(limit: number) {
      let total = 0;
      let index = 63;
      for (; index >= limit; index -= 2) total += values[index];
      return total + index;
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop step=-2 bounds=1/);
  const result = run("[0]", "[1.5]", "[64]", "[-1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-1\n1\n63\nNaN\n");
});

test("affine versioning declines multiplication with observable negative zero", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(8);
    export function run(limit: number, stride: number, pivot: number) {
      for (let index = 0; index < limit; ++index) {
        const offset = (index - pivot) * stride;
        values[4 + offset] = offset;
      }
      return 1 / values[4];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-index counters=1 arithmetic=3/);
  assert.doesNotMatch(diagnostics, /typed-loop/);
  const result = run("[5,1,2]", "[5,-1,2]", "[5,1,2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Infinity\n-Infinity\nInfinity\n");
  checkRetirement(result, 2, 3);
});

test("nonlinear indices cannot use affine endpoint guards", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(8);
    export function run(limit: number) {
      let total = 0;
      for (let index = 0; index < limit; ++index) total += values[index * (limit - index)];
      return total;
    }
  `, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /typed-loop/);
  const result = run("[5]", "[6]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\nNaN\n");
});

test("versioned loop limits cannot wrap into a shorter integer trip count", t => {
  const { run, diagnostics } = compileFixture(t, `
    const values = new Float64Array(4);
    export function run(limit: number) {
      let index = 0;
      for (; index < limit; index += 1048576) {
        values[index] = values[index] + 1;
      }
      return index + values[0];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-loop step=1048576 bounds=1/);
  for (const limit of [2147483647, 2147483648, 4294967297]) {
    const result = Math.ceil(limit / 1048576) * 1048576;
    const calls = run("[4]", `[${limit}]`, "[0]");
    assert.equal(calls.status, 0, calls.stderr);
    assert.equal(calls.stdout, `1048577\n${result + 2}\n2\n`);
  }
});

test("checked index overflow resumes after the completed store", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run(limit: number) {
      const values = new Int32Array(3);
      let index = 2147483646;
      for (; index < limit; ++index) {
        values[index - 2147483646] += 1;
      }
      return index + 10 * values[0] + 100 * values[1] + 1000 * values[2];
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /typed-index counters=1 arithmetic=1/);
  assert.doesNotMatch(diagnostics, /typed-loop/);
  const result = run("[2147483647]", "[2147483649]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2147483657\n2147484759\n");
  checkRetirement(result, 2);
});

test("typed-array guards deoptimize cleanly on OOB, detached buffers, wrong receiver and string key", t => {
  const { run } = compileFixture(t, `
    export function readAt(a: Float64Array, i: number) { return a[i]; }
    export function writeAt(a: Float64Array, i: number, v: number) { a[i] = v; return a[0]; }
    export function run(mode: string) {
      const a = new Float64Array(3);
      a[0] = 1.5; a[1] = 2.5; a[2] = 3.5;
      if (mode === "ok") return readAt(a, 1) + "," + writeAt(a, 0, 9.5);
      if (mode === "oob") return String(readAt(a, 10)) + "," + writeAt(a, -1, 4.5);
      if (mode === "detached") {
        (a.buffer as unknown as { transfer(): ArrayBuffer }).transfer();
        return String(readAt(a, 0)) + "," + String(writeAt(a, 0, 5.5));
      }
      if (mode === "wrong-receiver") {
        const plain = new Array(10, 20, 30) as unknown as Float64Array;
        return readAt(plain, 1) + "," + writeAt(plain, 0, 99);
      }
      return String(readAt(a, "2" as unknown as number));
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run('["ok"]', '["oob"]', '["detached"]', '["wrong-receiver"]', '["string-key"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2.5,9.5\nundefined,1.5\nundefined,undefined\n20,99\n3.5\n");
});

test("protector dependencies deoptimize typed-array code when ArrayBuffer is detached", t => {
  const { run } = compileFixture(t, `
    export function readAt(a: Float64Array, i: number) { return a[i]; }
    export function run(detach: boolean) {
      const a = new Float64Array(4);
      a[0] = 1.5; a[1] = 2.5;
      if (detach) (a.buffer as unknown as { transfer(): ArrayBuffer }).transfer();
      return String(readAt(a, 1));
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[false]", "[true]", "[false]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2.5\nundefined\n2.5\n");
});
