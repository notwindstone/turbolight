import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { checkNativeEntry, checkRetirement, compileFixture } from "./test-support.mjs";

test("collection pipelines preserve holes, densification, and property presence", t => {
  const { run } = compileFixture(t, `
    export function run() {
      const xs = [10, , 20] as number[];
      const reversed = xs.map(x => x + 1).toReversed();
      const sorted = xs.map(x => x + 1).toSorted((x, y) => x - y);
      return [
        xs.toReversed().reduce(n => n + 1, 0),
        xs.map(x => x + 1).toReversed().reduce(n => n + 1, 0),
        xs.map(x => x + 1).reverse().reduce(n => n + 1, 0),
        xs.filter(x => x > 0).toReversed().reduce(n => n + 1, 0),
        1 in reversed, 2 in sorted, 1 in xs
      ].join(",");
    }
  `, "--module", "run");
  const result = run("[]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3,3,2,2,true,true,false\n");
});

test("in uses ordinary property semantics without a deployment feedback vector", t => {
  const { run } = compileFixture(t, `
    export function run(key: string, receiver: object) {
      return key in receiver;
    }
  `, "--module", "run");
  const result = run('["1",[2,3]]', '["1",{}]', '["toString",{}]', '["x",{"x":null}]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\nfalse\ntrue\ntrue\n");
  checkNativeEntry(result, 4);
});

test("numeric pipeline guards precede observable coercion and preserve stage order", t => {
  const { run } = compileFixture(t, `
    export function run(mode: number) {
      let log = 0;
      const xs = [
        { valueOf() {
          log = log * 10 + 1;
          if (mode === 1) xs.length = 1;
          if (mode === 2) xs[1] = { valueOf() { return 100; } };
          return 1;
        }},
        { valueOf() { log = log * 10 + 2; return 2; } }
      ];
      const sum = mode === 0
        ? xs.filter(x => +x > 0).map(x => +x + 1).reduce((a,b) => a+b, 0)
        : xs.map(x => +x + 1).reverse().reduce((a,b) => a+b, 0);
      return log * 1000 + sum;
    }
  `, "--module", "run");
  // Start a fresh image each time so one deoptimization cannot hide another.
  for (const [mode, expected] of [1212005, 1002, 1103, 12005].entries()) {
    const result = run(JSON.stringify([mode]));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(result.stdout), expected, result.stderr);
  }
});

test("fused numeric stages agree with emitted JavaScript across representations", async t => {
  const { image, run, diagnostics } = compileFixture(t, `
    export function run(xs: number[]) {
      const indexed = xs.filter(x => x >= 0).map((x, i) => x * 2 + i)
        .filter((x, i) => x > i).map((x, i) => x - i).reduce((a, b) => a + b, 0);
      const reverse = xs.map(x => 3 - x).toReversed().reduce((a, b) => a / 2 + b, 1);
      const last = xs.map(x => -x).reduce((a, b) => b, 1);
      return [indexed, reverse, 1 / last].join(",");
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /collection-fusion stages=4 reversed=0/);
  assert.match(diagnostics, /collection-fusion stages=\d+ reversed=1/);
  const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
  const inputs = ["[[]]", "[[0]]", "[[-2,1,4,0,9]]", "[[0.5,-1.25,2.25]]",
    "[[-0,1e308,-1e308,-0]]", "[[1,2,3,\"4\"]]"];
  const result = run(...inputs);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
  checkRetirement(result, 6);
});

test("fusion analyzes callback locals and rejects an unused effect", t => {
  for (const effect of ["", "++calls;"]) {
    const { run, diagnostics } = compileFixture(t, `
      export function run(xs: number[]) {
        let calls = 0;
        const total = xs.map(x => {
          ${effect}
          const twice = x * 2;
          return twice + 1 as number;
        }).reduce((a, b) => a + b, 0);
        return total + calls;
      }
    `, "--module", "run", ["--explain"]);
    assert.equal(diagnostics.includes("collection-fusion"), !effect, diagnostics);
    const result = run("[[1,2,3]]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, effect ? "18\n" : "15\n");
  }
});

test("fusion rejects Boolean operands even when asserted to be numbers", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run(xs: number[]) {
      return xs.map(value => ((value > 0) as unknown as number) + 2)
        .reduce((sum, value) => sum + value, 0);
    }
  `, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /collection-fusion/);
  const result = run("[[-1,0,1,2]]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "10\n");
});

test("numeric reversal guards late failures and keeps packed doubles unboxed", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run(xs: number[]) {
      return xs.map(x => 3 - x).toReversed().reduce((a, b) => a / 2 + b, 1);
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /collection-fusion stages=1 reversed=1/);
  const large = Array.from({ length: 2048 }, (_, i) => i + 0.5);
  const expected = large.map(x => 3 - x).toReversed().reduce((a, b) => a / 2 + b, 1);
  const result = run("[[1,2,3]]", JSON.stringify([large]), '[["1",2,3]]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `2.625\n${expected}\n2.625\n`);
  checkRetirement(result, 3);
  const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)];
  assert.ok(Number(bytes[1]?.[1]) < 512, result.stderr);
});

test("fusion keeps shared receivers, observable initializers and indexed reversal intact", t => {
  const { run } = compileFixture(t, `
    export function run(xs: number[]) {
      const alias = xs.map(x => x + 1);
      const sum = alias.reverse().reduce((a, b) => a + b, 0);
      const digits = xs.map((x, i) => i).toReversed().reduce((a, b) => a * 10 + b, 0);
      let calls = 0;
      const seed = { valueOf() { calls++; xs[1] = 100; return 10; } };
      const total = xs.map(x => x * 2).reduce((a, b) => +a + b, seed as unknown as number);
      return [alias[0], sum, digits, total, calls, xs[1]].join(",");
    }
  `, "--module", "run");
  const result = run("[[1,2,3]]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4,9,210,22,1,100\n");
});

test("eager exit after two numeric elements does not replay a preceding call", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run() {
      let calls = 0;
      const xs = [1, 2, { valueOf() { ++calls; return 3; } }];
      function mark() { calls += 10; return xs; }
      const sum = mark().map(x => +x).reduce((a, b) => a + b, 0);
      return 100 * calls + sum;
    }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /collection-fusion stages=1 reversed=0/);
  const result = run("[]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 1);
  assert.equal(result.stdout, "1106\n");
});

test("a throwing coercion under a local handler retains the original exception edge", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function run() {
      let log = 0;
      const xs = [1, 2, { valueOf() { ++log; throw new Error("stop"); } }];
      function mark() { log += 10; return xs; }
      try {
        return mark().map(x => +x).reduce((a,b) => a+b, 0);
      } catch (e) {
        return log;
      }
    }
  `, "--module", "run", ["--explain"]);
  // Calls under a local exception handler must keep their original edges.
  assert.doesNotMatch(diagnostics, /collection-fusion/);
  const result = run("[]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n");
});

test("collection fusion composes with sorting, reversal and Object.values", t => {
  const { run } = compileFixture(t, `
    interface Vec3 { x: number; y: number; z: number; }
    export function pipeline(arr: number[]): number {
      return arr.filter(x => x > 0).map((x, idx) => x * 2 + idx).reduce((a, b) => a + b, 0);
    }
    export function sortedDesc(arr: number[]): number[] {
      return arr.filter(x => x > 0).map(x => x * 2).toSorted((a, b) => a - b).reverse();
    }
    export function revReduce(arr: number[]): number {
      return arr.map(x => x + 1).toReversed().reduce((a, b) => a * 10 + b, 0);
    }
    export function sumVec(v: Vec3): number {
      return Object.values(v).filter(x => x > 2).map(x => x * 10).reduce((a, b) => a + b, 0);
    }
    export function splitVars(arr: number[]): number {
      const filtered = arr.filter(x => x > 0);
      const mapped = filtered.map(x => x * 3);
      return mapped.reduce((a, b) => a + b, 0);
    }
    export function barrierPipeline(arr: number[]): number {
      return arr.filter(x => x > 0).toSorted((a, b) => a - b).map(x => x * 2).reduce((a, b) => a + b, 0);
    }
    export function run(scale: number) {
      const data: number[] = [-3, 1, -1, 4, 2];
      const small: number[] = [1, 2, 3];
      const v: Vec3 = { x: 1.5 * scale, y: 2.5 * scale, z: 3.5 * scale };
      const top = sortedDesc(data);
      return pipeline(data) + top[0] + top[2] + revReduce(small) + sumVec(v)
        + splitVars(data) + barrierPipeline(data) + data[0];
    }
  `, "--module", "run");
  const result = run("[1]", "[2]");
  assert.equal(result.status, 0, result.stderr);
  checkNativeEntry(result, 2);
  // pipeline=17, top=[8,4,2] -> top[0]+top[2]=10, revReduce([1,2,3])=[4,3,2]->432,
  // splitVars(data)=21, barrierPipeline(data)=14, data[0]=-3
  // scale=1: sumVec=60 -> 17+10+432+60+21+14-3 = 551
  // scale=2: sumVec=150 -> 17+10+432+150+21+14-3 = 641
  assert.equal(result.stdout, "551\n641\n");
});

test("collection fusion handles fresh literals, cross-helper pipelines, indirect Object.values, and holey arrays", t => {
  const { run } = compileFixture(t, `
    interface Vec3 { x: number; y: number; z: number; }
    export function positive(arr: number[]): number[] {
      return arr.filter(x => x > 0);
    }
    export function crossHelper(arr: number[]): number {
      return positive(arr).map(x => x * 2).reduce((a, b) => a + b, 0);
    }
    export function literalChain(): number {
      return [1, -2, 3, -4, 5].filter(x => x > 0).map(x => x * 2).reduce((a, b) => a + b, 0);
    }
    export function indirectValues(v: Vec3): number {
      const xs: number[] = Object.values(v);
      return xs.filter(x => x > 1).map(x => x * 10).reduce((a, b) => a + b, 0);
    }
    export function holeyChain(): number {
      const ys: number[] = [10, , 20] as unknown as number[];
      return ys.filter(x => x > 5).map(x => x + 1).reduce((a, b) => a + b, 0);
    }
    export function run(scale: number) {
      const data: number[] = [-3, 1, 2, -1, 4];
      const v: Vec3 = { x: 1 * scale, y: 2 * scale, z: 3 * scale };
      return crossHelper(data) + literalChain() + indirectValues(v) + holeyChain();
    }
  `, "--module", "run");
  const result = run("[1]", "[2]");
  assert.equal(result.status, 0, result.stderr);
  checkNativeEntry(result, 2);
  // crossHelper=(1+2+4)*2=14, literalChain=(1+3+5)*2=18, holeyChain=11+21=32
  // scale=1: indirectValues=(2+3)*10=50 -> 14+18+50+32 = 114
  // scale=2: indirectValues=(2+4+6)*10=120 -> 14+18+120+32 = 184
  assert.equal(result.stdout, "114\n184\n");
});
