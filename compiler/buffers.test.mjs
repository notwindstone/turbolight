import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { invocation } from "./recovery.mjs";
import {
  checkEntryExecution, checkNativeEntry, checkRetirement, compileFixture,
  root,
} from "./test-support.mjs";

test("typed-array element accesses and extended numeric ops stay native and handle deopt guards", t => {
  const { run } = compileFixture(t, `
    export function run(n: number, delta: number) {
      const a = new Float64Array(n);
      const b = new Int32Array(n);
      const c = new Uint8ClampedArray(n);
      for (let i = 0; i < n; ++i) {
        a[i] = (i % 7) * delta;
        b[i] = ((i << 1) ^ 3) & 15;
        c[i] = i * 100;
      }
      for (let i = 0; i < n; ++i) {
        a[i] += b[i] * 0.5 + c[i];
      }
      let total = 0;
      for (let i = n - 1; i >= 0; --i) {
        total += a[i] === 0 ? -1 : a[i];
      }
      return total;
    }
  `, "--module", "run");
  const result = run("[8,0.25]", "[4,0.5]");
  assert.equal(result.status, 0, result.stderr);
  checkNativeEntry(result, 2);
  const expected = [8, 4].map((n, idx) => {
    const delta = idx === 0 ? 0.25 : 0.5;
    const a = new Float64Array(n);
    const b = new Int32Array(n);
    const c = new Uint8ClampedArray(n);
    for (let i = 0; i < n; ++i) {
      a[i] = (i % 7) * delta;
      b[i] = ((i << 1) ^ 3) & 15;
      c[i] = i * 100;
    }
    for (let i = 0; i < n; ++i) a[i] += b[i] * 0.5 + c[i];
    let total = 0;
    for (let i = n - 1; i >= 0; --i) total += a[i] === 0 ? -1 : a[i];
    return String(total);
  }).join("\n") + "\n";
  assert.equal(result.stdout, expected);
});

for (const profile of [[], ["--compat"]]) {
  test(`buffer candidates distinguish SSA aliases from publication ${profile}`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export let latest: Float64Array;
      export function run(n: number) {
        const values = new Float64Array(n);
        const alias = values;
        latest = new Float64Array(n);
        for (let index = 0; index < n; ++index) alias[index] = index;
        let total = 0;
        for (let index = 0; index < n; ++index) total += values[index];
        return total;
      }
    `, "--module", "run", ["--explain", ...profile]);
    assert.match(diagnostics, /buffer-candidate view=\d+ uses=local-Float64 loads=2 stores=2 states=[1-9]\d* guards=constructor,length/);
    assert.match(diagnostics, /buffer-candidate view=\d+ uses=store/);
    const result = run("[0]", "[4]", "[3.5]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n6\nNaN\n");
  });
}

for (const profile of [[], ["--compat"]]) {
  test(`buffer region includes peeled polls and empty return ${profile}`, t => {
    const source = fs.readFileSync(path.join(root, "benchmarks/arrays/fixture.ts"), "utf8");
    const { diagnostics, run } = compileFixture(t, source, "--module", "run", ["--explain", ...profile]);
    assert.match(diagnostics, /region=restart-candidate loops=2 polls=4 exits=2/);
    assert.match(diagnostics, /private-buffer zero=elided bounded-loops=2/);
    const result = run("[0,2]", "[4,2]", "[3.5,2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n6\nNaN\n");
  });
}

for (const [effect, reason] of [["published = n;", "store"], ["record(n);", "call"]]) {
  test(`buffer region rejects unrelated ${reason} even for a local view`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export let published = 0;
      function record(value: number) { published = value; }
      export function run(n: number) {
        const values = new Float64Array(n);
        for (let index = 0; index < n; ++index) values[index] = index;
        ${effect}
        let total = 0;
        for (let index = 0; index < n; ++index) total += values[index];
        return total;
      }
    `, "--module", "run", ["--explain", "--no-inline", "--no-scalar-calls"]);
    assert.match(diagnostics, /uses=local-Float64 .*region=reject/);
    assert.doesNotMatch(diagnostics, /region=restart-candidate/);
    const result = run("[4]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "6\n");
  });
}

for (const profile of [[], ["--compat"]]) {
  test(`private continuation calls once across restart and deoptimization ${profile}`, t => {
    const { diagnostics, run } = privateFixture(t, `
      let calls = 0;
      function finish(total: number) { return total + ++calls; }
      export function run(n: number, limit: number, factor: number) {
        const values = new Float64Array(n);
        for (let index = 0; index < limit; ++index) values[index] = index;
        let total = 0;
        for (let index = 0; index < n; ++index) total += values[index];
        return finish(total) * factor;
      }
    `, ["--no-inline", "--no-scalar-calls", ...profile]);
    assert.match(diagnostics, /continuations=1/);
    const restarted = run("[4,5,1]", "[4,4,1]");
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(restarted.stdout, "7\n8\n");
    assert.match(restarted.stderr, /buffers=0 restarts=1/);
    const result = run("[4,4,1]", "[0,0,1]", '[4,4,"2"]', "[4,4,1]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "7\n2\n18\n10\n");
    assert.equal(result.stderr.match(/buffers=1 restarts=0/g)?.length, 4);
    checkEntryExecution(result, ["native", "native", invocation(2), "native"]);
  });
}

test("private continuation rejects a view needed after a call", t => {
  const { diagnostics, run } = compileFixture(t, `
    let calls = 0;
    function finish(total: number) { return total + ++calls; }
    export function run(n: number, factor: number) {
      const values = new Float64Array(n);
      for (let index = 0; index < n; ++index) values[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return finish(total) * factor + values[1];
    }
  `, "--module", "run", ["--explain", "--no-inline", "--no-scalar-calls"]);
  assert.doesNotMatch(diagnostics, /private-buffer zero=/);
  const result = run("[4,1]", '[4,"2"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "8\n17\n");
});

test("private continuation publishes only the scalar result", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/array-private-publish/fixture.ts"), "utf8");
  const { diagnostics, run } = privateFixture(t, source);
  assert.match(diagnostics, /continuations=1/);
  const result = run("[7,2]", "[0,1]", "[524288,0]", "[3,1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "42\n0\n0\n3\n");
  assert.equal(result.stderr.match(/buffers=1 restarts=0 zeroed=0/g)?.length, 3);
  assert.match(result.stderr, /array_buffer_before=0 array_buffer_after=4194304/);
});

function privateFixture(t, source, options = []) {
  const fixture = compileFixture(t, source, "--module", "run", ["--explain", "--private-buffers", ...options]);
  assert.match(fixture.diagnostics, /private-buffer zero=(required|elided)/);
  return fixture;
}

for (const profile of [[], ["--compat"]]) {
  test(`private loop groups preserve order across two spans and the scalar tail ${profile}`, t => {
    const { diagnostics, run } = privateFixture(t, `
      export function run(n: number, x: number) {
        const Left = Float64Array;
        const Right = Float64Array;
        const left = new Left(n);
        const right = new Right(n);
        for (let i = 0; i < n; ++i) {
          left[i] = i * x;
          right[i] = left[i] + x;
          left[i] = right[i] - i;
        }
        let sum = 0;
        for (let i = 0; i < n; ++i) sum += left[i] * right[i];
        return sum;
      }
    `, profile);
    assert.match(diagnostics, /typed-memory storage=private accesses=5 disjoint=5 same-iteration=7/);
    assert.equal(diagnostics.match(/private-loop lanes=2 simd=f64x2/g)?.length, 1);
    const result = run("[0,2]", "[1,2]", "[2,2]", "[3,2]", "[8,2]", "[9,2]", '[3,"2"]');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n4\n16\n40\n480\n660\n2146\n");
    assert.equal(result.stderr.match(/buffers=2 restarts=0/g)?.length, 6);
  });
}

test("private loop groups handle a partial fill and restart after the tail", t => {
  const { diagnostics, run } = privateFixture(t, `
    export function run(n: number, limit: number) {
      const values = new Float64Array(n);
      for (let i = 3; i < n; ++i) values[i] = i / 2;
      let total = 0;
      for (let j = 0; j < limit; ++j) total += values[j];
      return total;
    }
  `);
  assert.match(diagnostics, /private-loop lanes=2 simd=f64x2/);
  assert.match(diagnostics, /private-buffer zero=required/);
  const result = run("[0,0]", "[2,2]", "[3,3]", "[4,4]", "[7,7]", "[8,8]", "[7,8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\n0\n0\n1.5\n9\n12.5\nNaN\n");
  assert.match(result.stderr, /buffers=0 restarts=1 zeroed=56/);
});

for (const { direction, step, inputs } of [
  {
    direction: "ascending", step: "i < end; i++",
    inputs: ["[7,-0,7]", "[7,0,7]", "[7,1,6.25]", "[7,1,7]", "[7,2,7]",
      "[7,2,2]", "[7,2147483648,1]", "[7,1,8]"],
  },
  {
    direction: "descending", step: "i >= end; i--",
    inputs: ["[7,-0,0]", "[7,0,0]", "[7,6,0.25]", "[7,6,1]", "[7,5,1]",
      "[7,2,3]", "[7,2147483648,2147483649]", "[7,7,0]"],
  },
]) {
  for (const profile of [[], ["--compat"]]) {
    const mode = profile.length ? "compat" : "frozen";
    test(`managed and private SIMD share ${direction} trip guards (${mode})`, async t => {
      const source = `
        export function run(n: number, start: number, end: number) {
          const values = new Float64Array(n);
          for (let i = start * 1; ${step}) values[i] = 1 / i;
          let total = 0;
          for (let i = 0; i < n; i++) total += values[i];
          return total;
        }`;
      for (const storage of ["managed", "private"]) {
        const flag = storage === "managed" ? "--no-private-buffers" : "--private-buffers";
        const { image, diagnostics, run } = compileFixture(t, source, "--module", "run",
          ["--explain", flag, ...profile]);
        assert.ok(diagnostics.includes(storage + "-loop lanes=2 simd=f64x2"), diagnostics);
        const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
        const result = run(...inputs);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
        checkRetirement(result, 8);
        if (storage === "private") {
          assert.match(result.stderr, /buffers=0 restarts=1/);
        } else {
          assert.doesNotMatch(result.stderr, /restarts=1/);
        }
      }
    });
  }
}

test("packed private updates preserve signed zero and separate rounding", t => {
  const { diagnostics, run } = privateFixture(t, `
    export function run(n: number, x: number, y: number, z: number) {
      const values = new Float64Array(n);
      for (let i = 0; i < n; ++i) values[i] = x;
      for (let i = 0; i < n; ++i) values[i] = values[i] * y + z;
      let total = 0;
      for (let i = 1; i < n; ++i) total += 1 / values[i];
      return total;
    }
  `);
  assert.equal(diagnostics.match(/private-loop lanes=2 simd=f64x2/g)?.length, 2);
  // Skip the peeled element and use odd lengths to observe only packed results.
  // Rounding (1 + 2^-27) * (1 - 2^-27) before subtracting 1 gives +0.
  // A fused multiply-add would leave a negative nonzero result.
  const result = run("[7,1.0000000074505806,0.9999999925494194,-1]",
                     "[7,-0,1,-0]", "[9,0,1,0]", "[9,1e308,2,0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Infinity\n-Infinity\nInfinity\n0\n");
  assert.equal(result.stderr.match(/buffers=1 restarts=0/g)?.length, 4);
});

test("packed Float32 pairs end exactly at the private region boundary", t => {
  const { diagnostics, run } = privateFixture(t, `
    export function run(n: number, x: number) {
      const Left = Float32Array;
      const Right = Float32Array;
      const a = new Left(n);
      const b = new Right(n);
      for (let i = 0; i < n; ++i) {
        a[i] = i * x;
        b[i] = i + x;
      }
      for (let i = 0; i < n; ++i) a[i] = b[i] - a[i];
      let total = 0;
      for (let i = 0; i < n; ++i) total += a[i];
      return total;
    }
  `);
  assert.equal(diagnostics.match(/private-loop lanes=2 simd=f64x2/g)?.length, 2);
  // Two odd spans fill the region. The final pair of the first span
  // borders the next span, and the second ends at the capacity limit.
  const result = run("[7,1]", "[8,1]", "[524287,1]", "[524288,1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "7\n8\n524287\n524288\n");
  assert.match(result.stderr, /peak_bytes=4194296 .*buffers=2 restarts=0 zeroed=0/);
  assert.match(result.stderr, /array_buffer_before=0 array_buffer_after=4194304/);
});

test("private loop groups decline a loop-carried scalar value", t => {
  const { diagnostics, run } = privateFixture(t, `
    export function run(n: number, x: number) {
      const values = new Float64Array(n);
      let total = x;
      for (let i = 0; i < n; ++i) {
        values[i] = total;
        total = values[i] * 0.5;
      }
      return total;
    }
  `);
  assert.doesNotMatch(diagnostics, /private-loop lanes=/);
  const result = run("[0,8]", "[3,8]", "[4,8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "8\n1\n0.5\n");
});

for (const profile of [[], ["--compat"]]) {
  test(`private buffer capacity and disabled region ${profile}`, t => {
    const source = fs.readFileSync(path.join(root, "benchmarks/arrays/fixture.ts"), "utf8");
    const { run, image, diagnostics } = privateFixture(t, source, profile);
    assert.match(diagnostics, /bounded-loops=2 direct-accesses=2/);
    const result = run("[0,2]", "[524287,2]", "[524288,2]", "[32,2]", "[4,\"2\"]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "0\n137438167041\n137438691328\n496\n6\n");
    assert.match(result.stderr, /peak_bytes=4194296 .*buffers=1 restarts=0 zeroed=0/);
    assert.equal(result.stderr.match(/buffers=1/g)?.length, 3);
    assert.match(result.stderr, /array_buffer_before=0 array_buffer_after=4194304/);
    const disabled = spawnSync(path.join(root, "scripts/run_image.sh"),
      ["--trace", image, "[4096,2]"], { encoding: "utf8", env: { ...process.env, TURBOLIGHT_NO_REGION: "1" } });
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(disabled.stdout, "8386560\n");
    assert.match(disabled.stderr, /array_buffer_before=0 array_buffer_after=32768/);
  });
}

test("private buffer opt-out preserves managed allocation and rejects the old region ABI", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/arrays/fixture.ts"), "utf8");
  const { run, image, diagnostics } = compileFixture(t, source, "--module", "run",
    ["--explain", "--no-private-buffers"]);
  assert.doesNotMatch(diagnostics, /private-buffer zero=/);
  const result = run("[4096,2]");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /array_buffer_before=0 array_buffer_after=32768/);
  const data = fs.readFileSync(image).subarray(0, -32);
  const header = data.indexOf("TLAOT001");
  assert.ok(header > 0);
  const features = header + 20 + data.readUInt32LE(header + 16);
  assert.ok(data[features] & 32);
  data[features] &= ~32;
  fs.writeFileSync(image, Buffer.concat([data, createHash("sha256").update(data).digest()]));
  const mismatch = run("[4,2]");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /build\/ABI/);
});

test("private buffer clears bytes left by a previous invocation", t => {
  const { run, diagnostics } = privateFixture(t, `
    export function run(n: number, limit: number) {
      const values = new Float64Array(n);
      for (let index = 0; index < limit; ++index) values[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `);
  assert.match(diagnostics, /bounded-loops=1 direct-accesses=1/);
  assert.match(diagnostics, /zero=required/);
  const result = run("[16,16]", "[16,3]", "[16,0]", "[16,17]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "120\n3\n0\n120\n");
  assert.equal(result.stderr.match(/buffers=1 restarts=0 zeroed=128/g)?.length, 3);
  assert.match(result.stderr, /buffers=0 restarts=1 zeroed=128/);
});

test("private buffer range proof accepts strided writes without assuming full coverage", t => {
  const { run, diagnostics } = privateFixture(t, `
    export function run(n: number, delta: number) {
      const values = new Float64Array(n);
      for (let index = 0; index < n; index += 2) values[index] = index * delta;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `);
  assert.match(diagnostics, /bounded-loops=2 direct-accesses=2/);
  assert.match(diagnostics, /zero=required/);
  const result = run("[7,2]", "[6,-1]", "[1,3]", "[0,0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "24\n-6\n0\n0\n");
  assert.equal(result.stderr.match(/buffers=1 restarts=0/g)?.length, 4);
});

test("private buffer descending full overwrite includes the peeled last element", t => {
  const { run, diagnostics } = privateFixture(t, `
    export function run(n: number, delta: number) {
      const values = new Float64Array(n);
      const alias = values;
      for (let index = n - 1; index >= 0; --index) alias[index] = index * delta;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `);
  assert.match(diagnostics, /typed-memory storage=private .*domain=guarded/);
  assert.match(diagnostics, /private-loop lanes=2 simd=f64x2/);
  assert.match(diagnostics, /zero=elided/);
  const result = run("[8,2]", "[7,-1]", "[1,2]", "[0,2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "56\n-21\n0\n0\n");
  assert.equal(result.stderr.match(/buffers=1 restarts=0 zeroed=0/g)?.length, 4);
});

for (const [kind, before, fill, expected] of [
  ["early read", "total = values[3];", "values[index] = index;", 28],
  ["read-modify-write", "", "values[index] += index;", 28],
  ["skipped prefix", "", "values[index] = index;", 27],
]) {
  test(`private buffer retains zeroing for ${kind}`, t => {
    const { run, diagnostics } = privateFixture(t, `
      export function run(n: number) {
        const values = new Float64Array(n);
        let total = 0;
        ${before}
        for (let index = ${kind === "skipped prefix" ? 2 : 0}; index < n; ++index) ${fill}
        for (let index = 0; index < n; ++index) total += values[index];
        return total;
      }
    `);
    assert.match(diagnostics, /zero=required/);
    const result = run("[8]", "[8]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${expected}\n${expected}\n`);
    assert.equal(result.stderr.match(/buffers=1 restarts=0 zeroed=64/g)?.length, 2);
  });
}

test("private buffer fill on only one branch cannot establish coverage", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run(n: number, flag: number) {
      const values = new Float64Array(n);
      if (flag > 0) {
        for (let index = 0; index < n; ++index) values[index] = index;
      }
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /zero=elided/);
  const result = run("[8,1]", "[8,0]", "[8,-1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "28\n0\n0\n");
});

test("private buffer forced zeroing retains storage reuse", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/arrays/fixture.ts"), "utf8");
  const { run, diagnostics } = privateFixture(t, source, ["--keep-buffer-zeroing"]);
  assert.match(diagnostics, /zero=required/);
  const result = run("[4096,2]");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /buffers=1 restarts=0 zeroed=32768/);
});

test("private buffer falls back to a replaced constructor with the expected result map", t => {
  const { run } = privateFixture(t, `
    const Original = Float64Array;
    let calls = 0;
    globalThis.Float64Array = function(n: number) {
      const values = new Original(n);
      values[0] = ++calls;
      return values;
    } as any;
    export function run(n: number) {
      const values = new Float64Array(n);
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `, ["--compat"]);
  const result = run("[8]", "[8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n");
  assert.doesNotMatch(result.stderr, /buffers=1/);
});

test("private buffer preserves constructor lookup and argument effects on restart", t => {
  const { run } = privateFixture(t, `
    const Original = Float64Array;
    let count = 0;
    Object.defineProperty(globalThis, "Float64Array", {get() {
      if (++count !== 1) throw Error("repeated lookup");
      return Original;
    }});
    function size(n: number) {
      if (++count !== 2) throw Error("repeated argument");
      return n;
    }
    export function run(n: number, limit: number) {
      const values = new Float64Array(size(n));
      for (let index = 0; index < limit; ++index) values[index] = index;
      let total = 0;
      for (let index = 0; index < n; ++index) total += values[index];
      return total;
    }
  `, ["--compat", "--no-inline", "--no-scalar-calls"]);
  const result = run("[8,9]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "28\n");
  assert.match(result.stderr, /buffers=0 restarts=1/);
});

for (const View of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array]) {
  test(`private buffer ${View.name} clears odd spans and guards capacity`, t => {
    const { run, diagnostics } = privateFixture(t, `
      export function run(n: number, limit: number) {
        const values = new ${View.name}(n);
        for (let index = 0; index < limit; ++index) values[index] = index;
        let total = 0;
        for (let index = 0; index < n; ++index) total += values[index] * 0.5;
        return total;
      }
    `);
    assert.match(diagnostics, /zero=required/);
    const width = View.BYTES_PER_ELEMENT;
    const capacity = (4194304 - 8) / width;
    const result = run("[259,259]", "[259,0]", `[${capacity},0]`, `[${capacity + 1},0]`);
    const expected = View.from({ length: 259 }, (_, index) => index).reduce((sum, value) => sum + value * 0.5, 0);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${expected}\n0\n0\n0\n`);
    assert.equal(result.stderr.match(new RegExp(`buffers=1 restarts=0 zeroed=${259 * width}\\b`, "g"))?.length, 2);
    assert.match(result.stderr, /buffers=1 restarts=0 zeroed=4194296/);
    assert.match(result.stderr, new RegExp(`array_buffer_before=0 array_buffer_after=${4194296 + width}\\b`));
  });
}

for (const profile of [[], ["--compat"]]) {
  test(`private buffer pair shares capacity without overlapping ${profile}`, t => {
    const source = fs.readFileSync(path.join(root, "benchmarks/array-private-pair/fixture.ts"), "utf8");
    const { run, diagnostics } = privateFixture(t, source, profile);
    assert.equal(diagnostics.match(/private-loop lanes=2 simd=f64x2/g)?.length, 1);
    assert.equal(diagnostics.match(/private-buffer zero=elided/g)?.length, 2);
    assert.match(diagnostics, /typed-memory storage=private accesses=2 disjoint=1 same-iteration=2 carried=0 may-alias=0 unknown=0/);
    assert.match(diagnostics, /typed-memory storage=managed accesses=2 disjoint=0 same-iteration=2 carried=0 may-alias=1 unknown=0/);
    const result = run("[7,2]", "[349524,0]", "[349525,0]", "[3,1]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "266\n0\n0\n8\n");
    assert.match(result.stderr, /peak_bytes=4194288 .*buffers=2 restarts=0 zeroed=0/);
    assert.match(result.stderr, /array_buffer_before=0 array_buffer_after=4194300/);
    assert.equal(result.stderr.match(/buffers=2/g)?.length, 3);
  });
}

test("private buffer chain clears only the read-modify-write view", t => {
  const { run, diagnostics } = privateFixture(t, `
    export function run(n: number, delta: number) {
      const Narrow = Uint8Array;
      const Wide = Float64Array;
      const source = new Narrow(n);
      const scaled = new Wide(n);
      const output = new Wide(n);
      for (let index = 0; index < n; ++index) source[index] = index;
      for (let index = 0; index < n; ++index) scaled[index] = source[index] * delta;
      for (let index = 0; index < n; ++index) output[index] += scaled[index];
      let total = 0;
      for (let index = 0; index < n; ++index) total += output[index];
      return total;
    }
  `);
  assert.equal(diagnostics.match(/zero=elided/g)?.length, 2);
  assert.equal(diagnostics.match(/zero=required/g)?.length, 1);
  const result = run("[9,2]", "[9,-1]", "[9,0]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "72\n-36\n0\n");
  assert.equal(result.stderr.match(/peak_bytes=153 .*buffers=3 restarts=0 zeroed=72/g)?.length, 3);
});

test("private buffer pair guards the second constructor before starting", t => {
  const { run } = privateFixture(t, `
    const Original = Float64Array;
    let calls = 0;
    globalThis.Float64Array = function(n: number) {
      const values = new Original(n);
      values[0] = ++calls;
      return values;
    } as any;
    export function run(n: number) {
      const Left = Float32Array;
      const Right = Float64Array;
      const left = new Left(n);
      const right = new Right(n);
      let total = 0;
      for (let index = 0; index < n; ++index) total += left[index] + right[index];
      return total;
    }
  `, ["--compat"]);
  const result = run("[7]", "[7]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n");
  assert.doesNotMatch(result.stderr, /buffers=/);
});

test("private buffer pair restarts without repeating target lookups", t => {
  const { run } = privateFixture(t, `
    const Original = Float64Array;
    let calls = 0;
    Object.defineProperty(globalThis, "Float64Array", {get() {
      if (++calls > 2) throw Error("repeated lookup");
      return Original;
    }});
    export function run(n: number, limit: number) {
      const Left = Float64Array;
      const Right = Float64Array;
      const left = new Left(n);
      const right = new Right(n);
      for (let index = 0; index < limit; ++index) {
        left[index] = index;
        right[index] = index;
      }
      let total = 0;
      for (let index = 0; index < n; ++index) total += left[index] + right[index];
      return total;
    }
  `, ["--compat"]);
  const result = run("[7,8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "42\n");
  assert.match(result.stderr, /buffers=0 restarts=1 zeroed=112/);
});

for (const [reason, setup] of [
  ["interleaved lookup", "const left = new Float32Array(n); const right = new Float64Array(n);"],
  ["independent lengths", "const View = Float64Array; const left = new View(n); const right = new View(m);"]
]) {
  test(`private buffer pair declines ${reason}`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(n: number, m: number) {
        ${setup}
        let total = 0;
        for (let index = 0; index < n; ++index) total += left[index] + right[index];
        return total;
      }
    `, "--module", "run", ["--explain", "--compat"]);
    assert.doesNotMatch(diagnostics, /private-buffer zero=/);
    const result = run("[5,5]", "[5,3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, reason === "independent lengths" ? "0\nNaN\n" : "0\n0\n");
  });
}

test("buffer candidates reject returned views and interleaved calls", t => {
  const { diagnostics } = compileFixture(t, `
    export function run(n: number) {
      const other = new Float32Array(n);
      other[0] = n;
      const result = new Float64Array(n);
      result[0] = other[0];
      return result;
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /buffer-candidate view=\d+ uses=return/);
  assert.match(diagnostics, /buffer-candidate view=\d+ uses=local-Float32 .*region=reject/);
  assert.doesNotMatch(diagnostics, /private-buffer zero=/);
});

test("buffer candidates do not establish constructor identity in compat", t => {
  const { diagnostics, run } = compileFixture(t, `
    const Original = Float64Array;
    let calls = 0;
    globalThis.Float64Array = function(n: number) {
      ++calls;
      return new Original(n);
    } as any;
    export function run(n: number) {
      const values = new Float64Array(n);
      values[0] = n;
      return values[0] + calls;
    }
  `, "--module", "run", ["--explain", "--compat"]);
  assert.match(diagnostics, /uses=local-Float64 .*guards=constructor,length/);
  const result = run("[2]", "[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3\n5\n");
});
