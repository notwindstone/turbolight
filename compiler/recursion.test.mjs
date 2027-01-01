import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cacheFlags } from "./flags.ts";
import { checkNativeEntryCalls, compileFixture, frozenEnv, host, root } from "./test-support.mjs";

test("closed recursive calls store doubles inline and recover on overflow", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/trees/fixture.ts"), "utf8");
  const { diagnostics, run, image } = compileFixture(t, source, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /closed-call=run functions=3 record-bytes=16/);
  assert.match(diagnostics, /region-fallback=entry function=run at=0/);
  const result = run("[8,0.01]", "[14,0.01]", "[15,0.01]", "[8,1]", '[1,"x"]', "[8,0.01]");
  assert.match(result.stderr, /^inlinees=0$/m);
  checkNativeEntryCalls(result,
    ["5384.109999999999", "639306.6699999999", "1376914.3499999999", "5890", "xx100x200", "5384.109999999999"]);
  const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
  assert.deepEqual(bytes.slice(0, 4), ["12", "12", "12", "0"]); // Public JS result only.
  assert.equal(bytes[5], "12");
  assert.equal(result.stderr.match(/success=1 full=0/g)?.length, 5, result.stderr);

  for (const [calls, expected] of [
    [["[17,0.01]", "[18,0.01]", '[2,"4"]', "[8,1]"],
      ["6294080.43", "13374589.87", "4414110041200424210042200", "5890"]],
    [['[2,"4"]', "[18,0.01]", "[8,1]"], ["4414110041200424210042200", "13374589.87", "5890"]],
  ]) {
    const mixed = run(...calls);
    checkNativeEntryCalls(mixed, expected);
    assert.equal(mixed.stderr.match(/success=0 full=1/g)?.length, 1, mixed.stderr);
    assert.match(mixed.stderr, /full=1[\s\S]*peak_bytes=8176 .*success=1 full=0/);
  }

  const sequence = run("[17,0.01]", "[18,0.01]", ...Array(9).fill("[8,1]"), "[15,0.01]");
  assert.equal(sequence.status, 0, sequence.stderr);
  assert.deepEqual(sequence.stdout.trim().split("\n"),
    ["6294080.43", "13374589.87", ...Array(9).fill("5890"), "1376914.3499999999"]);
  const reports = sequence.stderr.split("\n").filter(line => line.startsWith("region_reserved="));
  assert.match(reports[0], /region_reserved=4194304 peak_bytes=4194288 .*success=1 full=0/);
  assert.match(reports[1], /peak_bytes=4194288 .*success=0 full=1 budget=0/);
  assert.match(reports[2], /peak_bytes=8176 .*success=1 full=0/);
  assert.match(reports[11], /peak_bytes=1048560 .*success=1 full=0/);
  const resident = Number(/resident_bytes=(-?\d+)/.exec(reports[10])[1]);
  assert.ok(resident >= 0 && resident <= 512 * 1024);

  const disabled = spawnSync(path.join(root, "scripts/run_image.sh"),
    ["--trace", image, "[8,0.01]"], { encoding: "utf8", env: { ...process.env, TURBOLIGHT_NO_REGION: "1" } });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stdout, "5384.109999999999\n");
  assert.match(disabled.stderr, /region_reserved=0/);
  assert.match(disabled.stderr, /young_bytes=30648/);

  const control = compileFixture(t, source, "--module", "run", ["--no-unboxed-calls", "--explain"]);
  assert.doesNotMatch(control.diagnostics, /closed-call=/);
  assert.match(control.run("[8,0.01]").stderr, /young_bytes=30648/);
});

test("private record ownership ends on work exhaustion before ordinary fallback", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function visit(depth: number, pair: { value: number }): number {
      if (depth === 0) return pair.value;
      return visit(depth - 1, pair) + visit(depth - 1, pair);
    }
    export function run(depth: number, value: number) {
      return visit(depth, { value });
    }`, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /closed-call=run functions=2 record-bytes=8/);
  const result = run("[20,0.5]", "[3,1.25]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "524288\n10\n");
  assert.match(result.stderr, /peak_bytes=8 .*success=0 full=0 budget=1/);
  assert.match(result.stderr, /peak_bytes=8 .*success=1 full=0 budget=0/);
});

test("closed comparisons normalize greater-than without reversing arithmetic", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function run(count: number, value: number): number {
      if (count > 0) return run(count - 1, (12 - value) / 2);
      return value;
    }`, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /closed-call=run functions=1 record-bytes=0/);
  const result = run("[3,8]", "[0,5]", "[-1,7]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3.5\n5\n7\n");
});

test("closed recursive numeric entry preserves double arithmetic", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function run(n: number, x: number): number {
      if (n === 0) return 1 / x;
      return run(n - 1, x * 0.5);
    }`, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /closed-call=run functions=1 record-bytes=0/);
  const result = run("[4,2]", "[3,-0]", "[10,3]");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), ["8", "-Infinity", String(1024 / 3)]);
  assert.deepEqual([...result.stderr.matchAll(/young_bytes=(\d+)/g)].map(m => m[1]),
    ["0", "12", "12"]);
  const overflow = run("[1000000,1]");
  assert.notEqual(overflow.status, 0);
  assert.match(overflow.stderr, /RangeError: Maximum call stack size exceeded/);
});

test("mutual recursion keeps numeric and private reference parameters distinct", t => {
  const { diagnostics, run } = compileFixture(t, `
    interface Pair { a: number; b: number }
    export function even(n: number, p: Pair): number {
      if (n === 0) return p.a;
      return odd(n - 1, p) + p.b;
    }
    export function odd(n: number, p: Pair): number {
      if (n === 0) return p.b;
      return even(n - 1, p) - p.a;
    }
    export function run(n: number, x: number) {
      const pair = { b: x + 1, a: x };
      return even(n, pair);
    }`, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /closed-call=run functions=3 record-bytes=16/);
  const result = run("[2,0.25]", "[3,0.25]", "[100,0.25]");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), ["1.25", "3.5", "50.25"]);
  assert.equal((result.stderr.match(/young_bytes=12\n/g) ?? []).length, 3);
});

test("recursive effects retain ordinary JS evaluation and object identity", t => {
  const { diagnostics, run } = compileFixture(t, `
    let last = { x: 0 };
    export function visit(n: number, x: number): number {
      last = { x };
      if (n === 0) return last.x;
      return visit(n - 1, x + 1);
    }
    export function run(n: number, x: number) {
      const before = last;
      return visit(n, x) + before.x;
    }`, "--module", "run", ["--explain"]);
  assert.doesNotMatch(diagnostics, /closed-call=/);
  const result = run("[2,0.25]", "[3,0.25]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "2.25\n5.5");
});

test("closed calls check transitive targets before private execution", t => {
  const { diagnostics, image } = compileFixture(t, `
    export function increment(x: number) { return x + 1; }
    export function count(n: number): number {
      if (n === 0) return 0;
      return increment(count(n - 1));
    }
    export function run(n: number) { return count(n); }
    const original = increment;
    export function replace() {
      // @ts-expect-error Reassign the live JS binding.
      increment = increment === original ? (x: number) => x + 2 : original;
    }`, "--module", "run,replace", ["--explain"]);
  assert.match(diagnostics, /closed-call=run/);
  const output = execFileSync(host, [...cacheFlags, "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    const other = Turbolight.loadImage(arguments[0]);
    for (let i = 0; i < 3; i++) {
      print(app.run(5), Turbolight.isOptimized(app.run), other.run(5));
      app.replace();
    }
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "5 true 5\n10 true 5\n5 true 5\n");
});

test("null reads leave private execution and preserve the original exception", t => {
  const { diagnostics, image } = compileFixture(t, `
    interface Item { x: number }
    export function read(n: number, item: Item | null): number {
      if (n === 0) return item!.x;
      return read(n - 1, null);
    }
    export function run(n: number) { return read(n, { x: 2.5 }); }
  `, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /closed-call=run/);
  const output = execFileSync(host, [...cacheFlags, "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(0));
    try { app.run(1); } catch (e) { print(e instanceof TypeError); }
    print(app.run(0));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "2.5\ntrue\n2.5\n");
});
