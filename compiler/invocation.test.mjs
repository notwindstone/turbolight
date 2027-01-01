import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cacheFlags } from "./flags.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import {
  checkEntryExecution, checkNativeEntryCalls, compileFixture, enableGcForImage,
  frozenEnv, host,
} from "./test-support.mjs";

test("installed guard records must agree with the exit and the incoming argument", t => {
  const { image, run } = compileFixture(t,
    "export function run(x: number, y: number) { return x * y; }", "--module", "run");
  const payload = fs.readFileSync(image).subarray(0, -32);
  const entry = fs.readFileSync(path.join(path.dirname(image), "entry.aot"));
  // Two protected literals. The bytecode is followed by two input guards.
  // The pinned V8 reason codes are NotANumberOrOddball (39) and NotANumber (36).
  const table = Buffer.from([2, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 39, 1, 0, 1, 0, 39]);
  assert.ok(payload.includes(entry) && entry.includes(table));
  const second = payload.indexOf(entry) + entry.indexOf(table) + 13;
  function change(field, value) {
    const data = Buffer.from(payload);
    data[second + field] = value;
    fs.writeFileSync(image, Buffer.concat([data, createHash("sha256").update(data).digest()]));
    return run('[2,"4"]', "[3,4]");
  }
  for (const [field, value, error] of [
    [0, 0, /Invalid input guard/], // Duplicate exit.
    [0, 99, /Invalid deoptimization exit counts/],
    [2, 2, /Invalid input guard/], // Past the last formal.
    [4, 255, /Invalid input guard/],
  ]) {
    const result = change(field, value);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
  // In-range records can still be wrong. The relocation reason and
  // original tagged argument are independent evidence at deoptimization.
  for (const [field, value] of [[2, 0], [4, 36]]) {
    const result = change(field, value);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "8\n12\n");
    checkRecovery(parseTrace(result.stderr, 2), { attached: [false, false],
      execution: [{ exit: 1, input: -1, reason: "not a Number or Oddball", recovery: "v8" }, "ignition"] });
  }
});

for (const profile of [[], ["--compat"]]) {
  const mode = profile.length ? "compat" : "frozen";
  const options = ["--explain", ...profile];
  test(`installed exits distinguish both operands and survive repeated misses (${mode})`, t => {
    const { run } = compileFixture(t, `
      export function run(x: number, y: number) { return x * y; }
    `, "--module", "run", options);
    const result = run("[2,3]", '[2,"4"]', '["5",3]', "[true,null]", "[]",
                       ...Array(6).fill('[2,"6"]'), "[3,4]");
    assert.equal(result.stdout, ["6", "8", "15", "0", "NaN", ...Array(6).fill("12"), "12"].join("\n") + "\n");
    const calls = checkEntryExecution(result, [
      "native", invocation(1), invocation(0), "native", "native", ...Array(6).fill(invocation(1)), "native",
    ]);
    const events = calls.flatMap(call => call.events);
    assert.equal(events.length, 8);
    for (const event of events) assert.equal(event.reason, "not a Number or Oddball");
    assert.notEqual(events[0].exit, events[1].exit);
    assert.equal(events[0].offset, events[1].offset);
    assert.ok(events.slice(2).every(e => e.exit === events[0].exit));
  });

  test(`six distinct guards survive the expansion limit and extra arguments (${mode})`, t => {
    const formals = Array.from({length: 17}, (_, i) => `x${i}: number`);
    const { run } = compileFixture(t, `
      export function run(${formals.join(", ")}) { return x16 * x0 - x1 * x2 - x3 * x4; }
    `, "--module", "run", options);
    const args = [...Array(17).fill(2), 3, 4];
    const inputs = [16, 0, 1, 2, 3, 4];
    const result = run(...inputs.map(i => JSON.stringify(args.with(i, "5"))), JSON.stringify(args));
    const calls = checkEntryExecution(result, [...inputs.map(invocation), "native"]);
    assert.equal(result.stdout, "2\n2\n-10\n-10\n-10\n-10\n-4\n");
    assert.equal(new Set(calls.flatMap(call => call.events.map(e => e.exit))).size, inputs.length);
  });

  test(`Ignition resumes after the prior effect and the next call enters TurboFan (${mode})`, t => {
    const { image, run } = compileFixture(t, `
      let calls = 0;
      export function run(x: number, tier: () => string = () => "runner") {
        const before = tier();
        const id = ++calls;
        const pair = {id};
        const alias = pair;
        try {
          const value = x * 2;
          return [before, tier(), id, value, pair === alias].join("/");
        } catch (error) {
          return [before, tier(), id, error === x, pair === alias].join("/");
        } finally {
          ++calls;
        }
      }
    `, "--module", "run", options);
    const env = profile.length ? process.env : frozenEnv;
    // Run the unmodified release image on both sides before enabling GC
    // (which changes the cache tag). Each sequence uses a single instance.
    const result = run("[2]", '["4"]', "[3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "runner/runner/1/4/true\nrunner/runner/3/8/true\nrunner/runner/5/6/true\n");
    const trace = parseTrace(result.stderr, 3, profile.length ? "compat" : "default");
    checkRecovery(trace, { nativePrefix: 3 });
    checkRecovery(trace, { nativePrefix: 3, execution: ["native", invocation(0), "native"] });
    assert.throws(() => checkRecovery(trace, { nativePrefix: 3, execution: "native" }), /batch call 2/);
    assert.throws(() => checkRecovery(trace, { nativePrefix: 3, execution: ["native", "generic", "native"] }),
      /batch call 2/);
    const frames = execFileSync(host, [...cacheFlags, "-e", `
      const a = Turbolight.loadImage(arguments[0]);
      for (const x of [2, "4", 3]) print(a.run(x, Turbolight.callerTier), Turbolight.isOptimized(a.run));
    `, "--", image], { env, encoding: "utf8" });
    assert.equal(frames, "turbofan/turbofan/1/4/true true\nturbofan/ignition/3/8/true true\n" +
      "turbofan/turbofan/5/6/true true\n");

    enableGcForImage(image, env);
    const output = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
      const a = Turbolight.loadImage(arguments[0]);
      const b = Turbolight.loadImage(arguments[0]);
      const tier = Turbolight.callerTier;
      let effects = 0;
      const bad = {valueOf() { ++effects; gc(); throw this; }};
      print(a.run(2, tier));
      gc();
      print(a.run("4", tier));
      print(a.run(3, tier));
      print(a.run(bad, tier));
      gc();
      print(a.run(5, tier), effects);
      print(b.run(7, tier));
    `, "--", image], { env, encoding: "utf8" });
    assert.equal(output, "turbofan/turbofan/1/4/true\nturbofan/ignition/3/8/true\n" +
      "turbofan/turbofan/5/6/true\nturbofan/ignition/7/true/true\n" +
      "turbofan/turbofan/9/10/true 1\nturbofan/turbofan/1/14/true\n");
  });

  test(`a numeric check on a computed value cannot claim an unrelated argument (${mode})`, t => {
    const { run } = compileFixture(t, `
      let count = 0;
      export function run(x: number, y: number) {
        const value = (++count, x + 1);
        return [value * 2, count, typeof y].join("/");
      }
    `, "--module", "run", options);
    const result = run("[3,4]", '["4","bad"]', "[5,6]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "8/1/number\n82/2/string\n12/3/number\n");
    const trace = parseTrace(result.stderr, 3);
    checkRecovery(trace, { attached: [true, false, false], execution: [
      "native", { kind: "deopt-eager", input: -1, recovery: "v8" }, "ignition",
    ] });
  });

  test(`a store in resumed bytecode can still invalidate dependent entries (${mode})`, t => {
    const { image, run } = compileFixture(t, `
      let calls = 0;
      export function run(x: number) {
        const id = ++calls;
        const pair = {id, x};
        const alias = pair;
        return [pair.x, pair === alias, x * 2, id].join("/");
      }
    `, "--module", "run", options);
    const result = run("[2]", '["4"]', "[3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "2/true/4/1\n4/true/8/2\n3/true/6/3\n");
    const trace = parseTrace(result.stderr, 3);
    checkRecovery(trace, { attached: [true, false, false],
      execution: ["native", { ...invocation(0), reason: "not a Number" }, "ignition"] });
    // Both installations depend on the same numeric field representation.
    const output = execFileSync(host, [...cacheFlags, "-e", `
      const a = Turbolight.loadImage(arguments[0]);
      const b = Turbolight.loadImage(arguments[0]);
      for (const x of [2, "4", 3])
        print(a.run(x), Turbolight.isOptimized(a.run), Turbolight.isOptimized(b.run));
      print(b.run(7));
    `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
    assert.equal(output, "2/true/4/1 true true\n4/true/8/2 false false\n" +
      "3/true/6/3 false false\n7/true/14/1\n");
  });

  test(`an uncaught coercion failure leaves the next invocation native (${mode})`, t => {
    const { image } = compileFixture(t, `
      let effects = 0;
      export function run(x: number) {
        const saved = x;
        x = ++effects;
        return saved * x;
      }
    `, "--module", "run", options);
    const output = execFileSync(host, [...cacheFlags, "-e", `
      const a = Turbolight.loadImage(arguments[0]);
      let count = 0;
      const bad = {valueOf() { ++count; throw this; }};
      try { a.run(bad); } catch (e) { print(e === bad, count); }
      print(Turbolight.isOptimized(a.run), a.run(4));
    `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
    assert.equal(output, "true 1\ntrue 8\n");
  });

  test(`a recursive invocation resumes without retiring suspended scalar callers (${mode})`, t => {
    const { run } = compileFixture(t, `
      let visits = 0;
      export function run(n: number, x: number): number {
        ++visits;
        if (n > 0) return run(n - 1, x) + 1;
        return x * 2 + visits;
      }
    `, "--module", "run", [...options, "--no-inline"]);
    const result = run("[2,1]", '[3,"4"]', "[1,5]");
    checkEntryExecution(result, ["native", invocation(1), "native"]);
    assert.equal(result.stdout, "7\n18\n20\n");
  });

  test(`local addition recovers without retiring the entry (${mode})`, t => {
    const scripts = [
      ["test.ts", "x: unknown", "(x as number)", true],
      ["test.ts", "x: number", "x", true],
      ["test.ts", "x: any", "x", false],
      ["test.js", "x", "x", false],
    ].map(([file, param, value, predicted]) => {
      const { diagnostics, run, image } = compileFixture(t,
        `export function run(${param}) { return ${value} + 1; }`,
        "--module", "run", options, file);
      if (predicted) assert.match(diagnostics, /local-fallback=NumberAdd/);
      checkNativeEntryCalls(run("[1]", '["4"]', "[2]", "[false]", "[null]", "[1.5]"),
                       ["2", "41", "3", "1", "1", "2.5"]);
      return fs.readFileSync(path.join(path.dirname(image), "module.mjs"), "utf8");
    });
    assert.equal(new Set(scripts).size, 1);
  });

  test(`a contradictory constant supersedes the prediction (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run() {
        const x = "4" as unknown as number;
        const y = x + 1;
        return typeof y + "/" + y;
      }
    `, "--module", "run", options);
    assert.doesNotMatch(diagnostics, /local-fallback=NumberAdd/);
    checkNativeEntryCalls(run("[]", "[]"), ["string/41", "string/41"]);
  });

  test(`strict equality only folds a mismatch with a proven operand (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(x: "a" | "b", y: string, a: number, b: number) {
        return [x === "a", x === y, a === b].join("/");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /local-fallback=StringEqual/);
    assert.match(diagnostics, /local-fallback=NumberEqual/);
    checkNativeEntryCalls(run('["a","b",0,-0]', '[4,4,"5","5"]', '[null,0,"5",5]', '["a","a",2,3]'),
                     ["true/false/true", "false/true/true", "false/false/false", "true/true/false"]);
  });

  test(`local recovery bounds expansion and preserves the remaining guards (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(x: number, y: number) {
        return [x + 1, x + 2, x + 3, x + 4, y + 5].join("/");
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/local-fallback=NumberAdd/g)?.length, 4, diagnostics);
    checkNativeEntryCalls(run('["a",1]', "[0,2]"), ["a1/a2/a3/a4/6", "1/2/3/4/7"]);
    const spill = run('[0,"b"]');
    assert.equal(spill.status, 0, spill.stderr);
    assert.equal(spill.stdout, "1/2/3/4/b5\n");
    checkEntryExecution(spill, [invocation(1)]);
  });

  test(`local addition reuses evaluated operands and catches coercion once (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(fail: boolean) {
        let log = "";
        const o: any = {
          get left() {
            log += "L";
            return { valueOf() { log += "l"; return "4"; } };
          },
          get right() {
            log += "R";
            return { valueOf() {
              log += "r";
              if (fail) throw "stop";
              return 1;
            }};
          }
        };
        try {
          const v = (o.left as number) + (o.right as number);
          return v + "/" + log;
        } catch (e) {
          return String(e) + "/" + log;
        }
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /local-fallback=NumberAdd/);
    checkNativeEntryCalls(run("[false]", "[true]", "[false]"), ["41/LRlr", "stop/LRlr", "41/LRlr"]);
  });

  for (const policy of [[], ["--no-inline"], ["--unboxed-calls"]]) {
    const flags = [...profile, ...policy, "--explain"];
    test(`erased assertions preserve private call selection and recovery ${flags.join(" ")}`, t => {
      const probe = expression => {
        const { run, image, diagnostics, ir } = compileFixture(t, `
          export function inc(x: number) { return ${expression}; }
          export function run(x: number) {
            const result = inc(x);
            return typeof result + ":" + result;
          }
        `, "--module", "run", flags);
        const result = run("[1]", '["4"]', "[2]");
        checkNativeEntryCalls(result, ["number:2", "string:41", "number:3"]);
        const specialized = /unboxed-call=inc f64=1 result=f64/.test(diagnostics);
        assert.equal(specialized, policy.length > 0, diagnostics);
        assert.equal(diagnostics.includes("region-fallback=call"), specialized, diagnostics);
        if (specialized) assert.match(result.stderr, /inlinees=0\b/);
        return { javascript: fs.readFileSync(path.join(path.dirname(image), "module.mjs"), "utf8"),
          hints: ir.callHints, specialized, inlinees: result.stderr.match(/inlinees=\d+/)?.[0] };
      };
      const plain = probe("x + 1");
      assert.deepEqual(probe("x + 1 as number"), plain);
      assert.deepEqual(probe("x + 1 satisfies number"), plain);
    });
  }
}
