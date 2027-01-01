import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import { encodeImage } from "./image.ts";
import { encodeSites } from "./sites.ts";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const host = path.join(root, "v8/out/x64.release/runtime/tlcompile");
const frozenEnv = { ...process.env, TURBOLIGHT_FROZEN: "1" };
const flags = ["--no-sparkplug", "--no-maglev", "--no-turbofan",
    "--no-use-ic", "--no-concurrent-recompilation", "--regexp-interpret-all"];

test("deploy a standalone image, reconstruct state and deopt into cached bytecode", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.ts");
  const build = path.join(dir, "build");
  const image = path.join(dir, "relocated.tli");
  const fixture = fs.readFileSync(path.join(root, "benchmarks/milestone1/fixture.ts"), "utf8");
  fs.writeFileSync(input, fixture.replace("outer.value = initial;", "outer.value = initial + bias;")
    .replace("return { outer, run };", "return { outer, run, url: import.meta.url };")
    .replace("export interface MilestoneFixture {", "export interface MilestoneFixture { url: string;")
    + "\nconst bias = 0.25; // 🐈\n");
  execFileSync(process.execPath, [path.join(here, "compile.mjs"), input,
    "makeMilestoneFixture", "run", "[1]", build]);
  const exercise = `
    const native = arguments[0];
    const f = native ? Turbolight.loadImage(native) : app.makeMilestoneFixture(1);
    function checkTier() {
      if (native && !Turbolight.isOptimized(f.run)) throw Error("wrong tier");
    }
    if (native && !f.url.endsWith("relocated.tli")) throw Error("wrong module origin");
    checkTier();
    print(f.outer.value, f.run(1000, 0.01), f.outer.value);
    checkTier();
    print(f.run("5", 0.01), f.outer.value);
    checkTier();
    print(f.run(10, 0.25), f.outer.value);
    checkTier();
  `;
  const run = args => execFileSync(host, args, { cwd: dir, env: frozenEnv, encoding: "utf8" });
  const expected = run(["--jitless", "--module", "build/load.mjs", "-e", exercise]);
  // Exposing gc changes the V8 cache tag. Produce matching test-only
  // bytecode while reusing exactly the same native section.
  run([...flags, "--expose-gc", "-e",
    'writeFile("gc.cache", Turbolight.cacheModule(read("build/module.mjs")))']);
  const gcImage = encodeImage({
    frozen: true,
    javascript: fs.readFileSync(path.join(build, "module.mjs")),
    factory: "makeMilestoneFixture", member: "run", json: "[1]",
    bytecode: fs.readFileSync(path.join(dir, "gc.cache")),
    native: fs.readFileSync(path.join(build, "entry.aot")),
  });
  fs.unlinkSync(path.join(dir, "gc.cache"));
  fs.renameSync(path.join(build, "app.tli"), image);
  fs.rmSync(build, { recursive: true });
  fs.unlinkSync(input);
  assert.deepEqual(fs.readdirSync(dir), ["relocated.tli"]);
  assert.equal(run([...flags, "-e", exercise, "--", image]), expected);
  assert.equal(run([...flags, "-e", `
    const a = Turbolight.loadImage(arguments[0]);
    const b = Turbolight.loadImage(arguments[0]);
    print(a.run(10, 0.01), b.outer.value, Turbolight.isOptimized(b.run));
  `, "--", image]).trim(), "10.999791120668457 1.25 true");
  assert.equal(execFileSync(path.join(root, "scripts/run_image.sh"), [image, "[10,0.01]"],
    { cwd: dir, encoding: "utf8" }).trim(), "10.999791120668457");
  const trace = spawnSync(path.join(root, "scripts/run_image.sh"),
    ["--trace", image, "[1000,0.01]", '["5",0.01]', "[10,0.25]"],
    { cwd: dir, encoding: "utf8" });
  assert.equal(trace.status, 0, trace.stderr);
  checkExecution(trace, ["native", invocation(0), "native"]);

  const bytes = fs.readFileSync(image);
  fs.writeFileSync(image, gcImage);
  assert.equal(run([...flags, "--expose-gc", "-e", `
    const f = Turbolight.loadImage(arguments[0]);
    gc();
    f.run(3, 0.01);
    print(Turbolight.isOptimized(f.run));
    f.outer.extra = 2;
    gc();
    print(f.run(10, 0.01), Turbolight.isOptimized(f.run));
  `, "--", image]).trim(), "true\n10.269018698030777 false");

  function reject(data, pattern, options = flags) {
    fs.writeFileSync(image, data);
    const result = spawnSync(host, [...options, "-e", "Turbolight.loadImage(arguments[0])",
      "--", image], { cwd: dir, env: frozenEnv, encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, pattern);
  }
  reject(bytes, /Incompatible Turbolight module bytecode/, []);
  reject(bytes.subarray(0, -1), /checksum mismatch/);
  const payload = bytes.subarray(0, -32);
  function changed(offset) {
    const copy = Buffer.from(payload);
    copy[offset] ^= 1;
    return Buffer.concat([copy, createHash("sha256").update(copy).digest()]);
  }
  reject(changed(0), /Invalid Turbolight image format/);
  let offset = 8;
  for (let i = 0; i < 4; ++i) offset += 4 + payload.readUInt32LE(offset);
  reject(changed(offset + 4), /Incompatible Turbolight module bytecode/);
  offset += 4 + payload.readUInt32LE(offset);
  reject(changed(offset + 4), /Invalid artifact magic/);
});

test("incomplete or asynchronous module graphs are rejected at build time", () => {
  for (const [source, error] of [
    ["import './missing.mjs';", /standalone module/],
    ["await 0;", /Top-level await/],
  ]) {
    const result = spawnSync(host, [...flags, "-e", "Turbolight.cacheModule(arguments[0])",
      "--", source], { encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, error);
  }
});

function compileFixture(t, source, mode, names, options = [], filename = "test.ts") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-functions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, filename);
  const output = path.join(dir, "build");
  fs.writeFileSync(input, source);
  const build = spawnSync(process.execPath, [path.join(here, "compile.mjs"), ...options,
    input, mode, names, "[]", output], { encoding: "utf8" });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const image = path.join(output, "app.tli");
  const ir = JSON.parse(fs.readFileSync(path.join(output, "module.ir.json")));
  const run = (...args) => spawnSync(path.join(root, "scripts/run_image.sh"),
    ["--trace", image, ...args], { encoding: "utf8" });
  return { image, ir, run, diagnostics: build.stderr };
}

function checkExecution(result, execution, helpers) {
  assert.equal(result.status, 0, result.stderr);
  const trace = parseTrace(result.stderr, execution.length);
  checkRecovery(trace, { nativePrefix: execution.length, execution, helpers });
  return trace.calls;
}

function checkNative(result, count, helpers) {
  checkRecovery(parseTrace(result.stderr, count), { nativePrefix: count, execution: "native", helpers });
}

function checkNativeCalls(result, lines, helpers) {
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, lines.length, helpers);
  assert.equal(result.stdout, lines.join("\n") + "\n");
}

// An ordinary entry exit retires native code on the given one-based call.
// Keep invocation recovery and coordinated helper exits explicit at their sites.
function checkRetirement(result, exitCall, count = exitCall) {
  const execution = [
    ...Array(exitCall - 1).fill("native"), { recovery: "v8" }, ...Array(count - exitCall).fill("ignition"),
  ];
  checkRecovery(parseTrace(result.stderr, count), {
    attached: execution.map((_, i) => i < exitCall - 1), execution,
  });
}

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
    const calls = checkExecution(result, [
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
    const calls = checkExecution(result, [...inputs.map(invocation), "native"]);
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
    const frames = execFileSync(host, [...flags, "-e", `
      const a = Turbolight.loadImage(arguments[0]);
      for (const x of [2, "4", 3]) print(a.run(x, Turbolight.callerTier), Turbolight.isOptimized(a.run));
    `, "--", image], { env, encoding: "utf8" });
    assert.equal(frames, "turbofan/turbofan/1/4/true true\nturbofan/ignition/3/8/true true\n" +
      "turbofan/turbofan/5/6/true true\n");

    enableGcForImage(image, env);
    const output = execFileSync(host, [...flags, "--expose-gc", "-e", `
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
    const output = execFileSync(host, [...flags, "-e", `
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
    const output = execFileSync(host, [...flags, "-e", `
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
    checkExecution(result, ["native", invocation(1), "native"]);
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
      checkNativeCalls(run("[1]", '["4"]', "[2]", "[false]", "[null]", "[1.5]"),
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
    checkNativeCalls(run("[]", "[]"), ["string/41", "string/41"]);
  });

  test(`strict equality only folds a mismatch with a proven operand (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(x: "a" | "b", y: string, a: number, b: number) {
        return [x === "a", x === y, a === b].join("/");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /local-fallback=StringEqual/);
    assert.match(diagnostics, /local-fallback=NumberEqual/);
    checkNativeCalls(run('["a","b",0,-0]', '[4,4,"5","5"]', '[null,0,"5",5]', '["a","a",2,3]'),
                     ["true/false/true", "false/true/true", "false/false/false", "true/true/false"]);
  });

  test(`local recovery bounds expansion and preserves the remaining guards (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function run(x: number, y: number) {
        return [x + 1, x + 2, x + 3, x + 4, y + 5].join("/");
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/local-fallback=NumberAdd/g)?.length, 4, diagnostics);
    checkNativeCalls(run('["a",1]', "[0,2]"), ["a1/a2/a3/a4/6", "1/2/3/4/7"]);
    const spill = run('[0,"b"]');
    assert.equal(spill.status, 0, spill.stderr);
    assert.equal(spill.stdout, "1/2/3/4/b5\n");
    checkExecution(spill, [invocation(1)]);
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
    checkNativeCalls(run("[false]", "[true]", "[false]"), ["41/LRlr", "stop/LRlr", "41/LRlr"]);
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
        checkNativeCalls(result, ["number:2", "string:41", "number:3"]);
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

for (const profile of [[], ["--compat"]]) {
  const options = ["--explain", "--no-inline", ...profile];
  const mode = profile.length ? "compat" : "frozen";
  for (const policy of ["--no-inline", "--unboxed-calls"]) {
    test(`private calls keep intermediate doubles unboxed across a miss (${mode} ${policy})`, t => {
      const { diagnostics, run } = compileFixture(t, `
        export function mul(x: number) { return x * 1.5; }
        export function run(x: number) { return mul(mul(mul(mul(x)))); }
      `, "--module", "run", ["--explain", ...profile, policy]);
      assert.equal(diagnostics.match(/unboxed-call=mul /g)?.length, 4, diagnostics);
      assert.match(diagnostics, /region-fallback=call function=run /);
      const result = run("[1.125]", '["4"]', "[2.25]");
      checkNativeCalls(result, ["5.6953125", "20.25", "11.390625"]);
      const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
      assert.deepEqual([bytes[0], bytes[2]], ["12", "12"], result.stderr);
    });
  }

  test(`private calls merge early and late misses with live aliases (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function add(x: number, y: number) { return x + y; }
      export function run(x: number, y: number, z: number) {
        const first = add(x, 0.125);
        const second = add(first, y);
        const third = add(second, z);
        return add(third, first);
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 4, diagnostics);
    const result = run("[1,2,3]", '[1,2,"3"]', '[1,"2",3]', '["1",2,3]', "[1,2,3]");
    checkNativeCalls(result, ["7.25", "3.12531.125", "1.125231.125", "10.1252310.125", "7.25"]);
    assert.equal(result.stderr.match(/^young_bytes=12$/gm)?.length, 2, result.stderr);
  });

  test(`local Number guards keep inlined results unboxed (${mode})`, t => {
    const { run } = compileFixture(t, `
      export function square(x: number) { return x * x; }
      export function run(x: number, y: number) { return square(x) + square(y); }
    `, "--module", "run", profile);
    const result = run("[1.25,2.25]", "[2.5,0.5]");
    checkNativeCalls(result, ["6.625", "6.5"]);
    assert.match(result.stderr, /inlinees=[1-9]\d*\b/);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual(bytes, ["12", "12"], result.stderr);
  });

  test(`arithmetic consumes private results without boxing them (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number) {
        return (inc(x) + inc(y)) * 2;
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/unboxed-call=inc /g)?.length, 2, diagnostics);
    const result = run("[0.25,1.5]", '["4",1]', '[1,"4"]', "[0.25,1.5]");
    checkNativeCalls(result, ["7.5", "824", "482", "7.5"]);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual([bytes[0], bytes[3]], ["12", "12"], result.stderr);
  });

  test(`private fallback shares the split budget and preserves later deoptimization (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      let calls = 0;
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number) {
        const a = inc((++calls, x));
        const b = x + 2;
        const c = inc(x);
        const d = x + 3;
        return [a, b, c, d, inc((++calls, y)), calls].join("/");
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 2, diagnostics);
    const result = run('["x",0]', '[0,"y"]', "[1,2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "x1/x2/x1/x3/1/2\n1/2/1/3/y1/4\n2/3/2/4/3/6\n");
    checkExecution(result, ["native", invocation(1), "native"]);
  });

  test(`private fallback preserves aliased arguments, throws and later effects (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function join(x: number, y: number) { return x + y; }
      export function run(fail: boolean, scale: number) {
        let log = "";
        const arg = {
          valueOf() {
            log += "v";
            if (fail) throw "stop";
            return log;
          }
        } as unknown as number;
        let result;
        try { result = join((log += "L", arg), (log += "R", arg)); }
        catch (e) { result = e; }
        finally { log += "f"; }
        return [result, log, scale - 1].join("/");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /region-fallback=call function=run /);
    checkNativeCalls(run("[false,1]", "[true,2]", "[false,3]"),
      ["LRvLRvv/LRvvf/0", "stop/LRvf/1", "LRvLRvv/LRvvf/2"]);
    const later = run('[false,"3"]');
    assert.equal(later.stdout, "LRvLRvv/LRvvf/2\n", later.stderr);
    checkExecution(later, [invocation(1)]);
  });

  for (const policy of [[], ["--no-inline"]]) {
    test(`closed region fallback runs original arithmetic once (${mode} ${policy[0] ?? "inline"})`, t => {
      const { diagnostics, image, run } = compileFixture(t, `
        export function run(n: number, x: number): number {
          if (n <= 0) return x;
          return run(n - 1, x + 1);
        }
      `, "--module", "run", ["--explain", ...profile, ...policy]);
      assert.match(diagnostics, /closed-call=run functions=1/);
      assert.match(diagnostics, /region-fallback=entry function=run at=0/);
      assert.doesNotMatch(diagnostics, /local-fallback=|region-fallback=call/);
      checkNativeCalls(run("[2,2]", '[2,"4"]', '["2",2]', "[2,null]", "[1,4]"),
        ["4", "411", "4", "2", "5"]);
      const output = execFileSync(host, [...flags, "-e", `
        const app = Turbolight.loadImage(arguments[0]);
        let log = "";
        const n = { valueOf() { log += "n"; return 1; } };
        const x = { valueOf() { log += "x"; throw n; } };
        try { app.run(n, x); }
        catch (e) { print(e === n, log, Turbolight.isOptimized(app.run)); }
        print(app.run(n, n), log, app.run(2, 1), Turbolight.isOptimized(app.run));
      `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
      assert.equal(output, "true nnx true\n2 nnxnnn 3 true\n");
    });
  }

  test(`scalar definitions compose across calls, recursion and fusion (${mode})`, async t => {
    const { image, diagnostics, run } = compileFixture(t, `
      export function pick(x: number, y: number) {
        const d = x / y;
        return d >= 1 ? -(d ** 2) : x - y;
      }
      export function again(n: number, x: number): number {
        if (n <= 0) return x;
        return again(--n, -(x ** 2));
      }
      export function run(x: number, y: number) {
        const xs = [x, y];
        const sum = xs.map(v => -(v ** 2)).reduce((a, b) => a - b, 0);
        return [pick(x, y), 1 / again(2, x), sum].join(",");
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /unboxed-call=pick f64=2 result=f64/);
    assert.match(diagnostics, /closed-call=again functions=1 record-bytes=0/);
    assert.equal(diagnostics.includes("collection-fusion stages=1"), !profile.length, diagnostics);
    const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
    const inputs = ["[0,0]", "[-0,1]", "[2,2]", "[3,2]", "[1,2]", "[1e308,2]", '["4",1]', "[1,-1]"];
    const result = run(...inputs);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
    // Frozen fusion fails on a computed element. In compat the direct
    // input check in the scalar call is eligible for invocation recovery.
    const compat = profile.length > 0;
    checkRecovery(parseTrace(result.stderr, inputs.length), {
      attached: inputs.map((_, i) => i < 6 || compat),
      execution: [...Array(6).fill("native"), compat ? invocation(0) : { recovery: "v8" },
                  compat ? "native" : "ignition"],
      helpers: inputs.map(() => []).with(6, [{ name: "pick", ...invocation(0) }]),
    });
  });

  test(`dead arithmetic still requires a proof before a private call (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      let log = "";
      export function first(x: number, y: number) {
        const ignored = -(y ** 2);
        return x === 0 ? 1 / x : x;
      }
      export function run(fail: boolean) {
        const arg = { valueOf() {
          log += "v";
          if (fail) throw new RangeError();
          return 4;
        }};
        try {
          const value = first(-0, (log += "a", arg as unknown as number));
          return value + "/" + log;
        } catch (e) {
          return (e as Error).name + "/" + log;
        }
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /unboxed-call=first f64=2 result=f64/);
    assert.match(diagnostics, /region-fallback=call function=run /);
    // The public helper's exponentiation can itself deoptimize. With a
    // borrowed object, coordinated recovery must still include this caller.
    for (const [calls, log] of [
      [["[false]", "[true]", "[false]"], ["-Infinity/av", "RangeError/avav", "-Infinity/avavav"]],
      [["[true]"], ["RangeError/av"]],
    ]) {
      const result = run(...calls);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, log.join("\n") + "\n");
      checkRecovery(parseTrace(result.stderr, calls.length), {
        attached: calls.map(() => false),
        execution: calls.map(() => "ignition").with(0, { kind: "deopt-lazy", recovery: "v8" }),
        helpers: calls.map(() => []).with(0, [{ name: "first", input: 1, recovery: "coordinated" }]),
      });
    }
  });

  for (const policy of ["--no-inline", "--unboxed-calls"]) {
    test(`private fallback allows independent helper deoptimization (${mode} ${policy})`, t => {
      const { diagnostics, image, run } = compileFixture(t, `
        export function times(x: number) { return x * 2; }
        export function run(x: number) { return times(x); }
      `, "--module", "run,times", ["--explain", ...profile, policy]);
      assert.match(diagnostics, /region-fallback=call function=run /);
      const result = run("[1]", '["4"]', "[2]");
      checkNativeCalls(result, ["2", "8", "4"], [[], [{ name: "times", ...invocation(0) }], []]);
      const output = execFileSync(host, [...flags, "-e", `
        const a = Turbolight.loadImage(arguments[0]);
        for (const x of [1, "4", 2, "5"]) {
          print(a.run(x), Turbolight.isOptimized(a.run), Turbolight.isOptimized(a.times));
        }
      `, "--", image], { env: profile.length ? process.env : frozenEnv, encoding: "utf8" });
      assert.equal(output, "2 true true\n8 true true\n4 true true\n10 true true\n");
    });
  }

  test(`private call budget ends before a fifth input miss (${mode})`, t => {
    // Pure multiplication cannot produce a non-number on four numeric hits.
    // Supply the unexpected value as an independent operand of call five.
    const { diagnostics, run } = compileFixture(t, `
      export function mul(x: number, y: number) { return x * y; }
      export function run(x: number, y: number) {
        return mul(mul(mul(mul(mul(x, 1.5), 1.5), 1.5), 1.5), y);
      }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/unboxed-call=mul /g)?.length, 5, diagnostics);
    const result = run("[1.125,1.5]", '[2,"4"]', "[1,2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "8.54296875\n40.5\n10.125\n");
    checkExecution(result, ["native", invocation(1), "native"], [[], [{ name: "mul", ...invocation(1) }], []]);
    assert.equal(result.stderr.match(/^young_bytes=(\w+)$/m)?.[1], "24", result.stderr);
  });

  test(`three calls and two additions share the expansion budget (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function run(x: number, y: number, z: number) { return inc(x) + inc(y) + inc(z); }
    `, "--module", "run", options);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 3, diagnostics);
    const result = run("[1,2,3]", '[1,2,"4"]', "[1,2,3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "9\n541\n9\n");
    checkRecovery(parseTrace(result.stderr, 3), { attached: [true, false, false],
      execution: ["native", { recovery: "v8" }, "ignition"] });
  });

  test(`a declined private call joins without charging for a second emission (${mode})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function inc(x: number) { return x + 1; }
      export function mul(x: number) { return x * 2; }
      export function run(x: number, y: number) {
        const first = inc(x);
        const middle = (mul as any)(first, 0);
        return inc(inc(inc(y))) + "/" + middle;
      }
    `, "--module", "run", options);
    assert.doesNotMatch(diagnostics, /unboxed-call=mul /);
    assert.equal(diagnostics.match(/guard-call=mul caller=run /g)?.length, 1, diagnostics);
    assert.equal(diagnostics.match(/region-fallback=call function=run /g)?.length, 4, diagnostics);
    checkNativeCalls(run("[1,2]", '["4","5"]', "[2,3]"), ["5/4", "5111/82", "6/6"]);
  });

  test(`three-way joins retain only unanimous module bindings (${mode})`, t => {
    for (const last of ["leaf", "other"]) {
      const { diagnostics, run } = compileFixture(t, `
        export function leaf(x: number) { return x + 1; }
        export function other(x: number) { return x - 1; }
        const original = leaf;
        export function run(path: number, x: number) {
          let fn;
          if (path === 0) fn = leaf;
          else if (path === 1) fn = leaf;
          else fn = ${last};
          // @ts-expect-error The selected target was already loaded.
          leaf = path === 1 ? other : original;
          return fn(x);
        }
      `, "--module", "run", options);
      assert.equal(diagnostics.includes("unboxed-call=leaf "), last === "leaf", diagnostics);
      checkNativeCalls(run("[0,3]", "[1,4]", "[0,5]", "[2,6]"),
        ["4", "5", "4", last === "leaf" ? "7" : "5"]);
    }
  });

  test(`wide signatures check middle, unused and final stack arguments (${mode})`, t => {
    const slots = Array.from({ length: 252 }, (_, i) => i);
    const args = slots.map(i => ({ 127: "middle", 128: "a", 250: "b", 251: "last" })[i] ?? i);
    const { diagnostics, run } = compileFixture(t, `
      export function wide(${slots.map(i => `x${i}: number`)}) { return x1 + x127 + x251; }
      export function run(middle: number, a: number, b: number, last: number) {
        return wide(${args});
      }
    `, "--module", "run", options);
    assert.match(diagnostics, /aggregate-call=wide inputs=D{252} outputs=D stack-in=[1-9]/);
    assert.match(diagnostics, /region-fallback=call function=run /);
    const guarded = [...diagnostics.matchAll(/region-guard=Number function=run at=\d+ input=(\d+)/g)];
    assert.deepEqual(guarded.map(m => Number(m[1])), [127, 128, 250, 251], diagnostics);
    const result = run("[2,3,3,4]", '[2,"unused",3,4]', '[2,3,"unused",4]',
                       '["x",3,3,4]', '[2,3,3,"4"]', "[3,4,4,5]");
    checkNativeCalls(result, ["7", "7", "7", "1x4", "34", "9"]);
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
    assert.deepEqual([bytes[0], bytes[1], bytes[2], bytes[5]], ["0", "0", "0", "0"], result.stderr);
  });
}

test("private fallback checks the final stack argument and leaves numeric hits allocation-free", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function mix(a:number,b:number,c:number,d:number,e:number,
                        f:number,g:number,h:number,i:number,j:number) {
      return a + b + c + d + e + f + g + h + i + j;
    }
    export function run(x: number) { return mix(1,2,3,4,5,6,7,8,9,x); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=mix inputs=DDDDDDDDDD outputs=D stack-in=[1-9]/);
  assert.match(diagnostics, /region-fallback=call function=run /);
  const result = run("[1]", '["4"]', "[2]");
  checkNativeCalls(result, ["46", "454", "47"]);
  assert.equal(result.stderr.match(/^young_bytes=0$/gm)?.length, 2, result.stderr);
});

test("a scalar proof rejects hidden effects and unsupported helper calls", t => {
  const { diagnostics, run } = compileFixture(t, `
    let count = 0;
    export function leaf(x: number) { return x % 3; }
    export function recur(n: number, x: number): number {
      if (n <= 0) return x;
      return recur(n - 1, x % n);
    }
    export function run(x: number, y: number) {
      const xs = [x, y];
      const sum = xs.map(v => { ++count; return -(v ** 2); }).reduce((a, b) => a + b, 0);
      const mod = [x, y].map((v, i) => v % (i + 3)).reduce((a, b) => a + b, 0);
      return [sum, count, mod, leaf(xs[0]), recur(2, xs[0])].join(",");
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=leaf|closed-call=recur/);
  assert.equal(diagnostics.match(/collection-fusion stages=1/g)?.length, 1, diagnostics);
  const result = run("[5,7]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-74,2,5,2,0\n");
});

test("a private call follows bytecode definitions through locals and erased receivers", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function pack(this: void, v: number) {
      const twice = v! * 2;
      const pair = {a: twice, b: twice - (v as number)};
      return pair;
    }
    export function use(p: ReturnType<typeof pack>) {
      const x = p.a;
      return x + p["b"];
    }
    export function run(v: number) { return (use as typeof use)(pack(v)!); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=pack f64=1 result=f64,f64/);
  assert.match(diagnostics, /unboxed-call=use f64=2 result=f64/);
  const result = run("[4]", '["5"]', "[6]");
  assert.equal(result.stdout, "12\n15\n18\n", result.stderr);
});

test("private arguments and returns use bytecode when literal hints are absent", t => {
  const { run, diagnostics, ir } = compileFixture(t, `
    export function pack(x: number) { return {"x": x, "y": x + 1}; }
    export function sum(p: ReturnType<typeof pack>) { return p.x + p.y; }
    export function run(x: number) {
      const other = {"x": x, "y": x + 1};
      return sum(pack(x)) + sum(other);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.ok(!ir.generatedSites.some(s => s.operation.startsWith("literal:")));
  assert.match(diagnostics, /unboxed-call=pack f64=1 result=f64,f64/);
  assert.equal(diagnostics.match(/unboxed-call=sum f64=2 result=f64/g)?.length, 2, diagnostics);
  const result = run("[1]", '["4"]', "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n441441\n10\n");
});

test("bytecode rejects hidden effects, unsupported control flow and shared result identities", t => {
  const { run, diagnostics } = compileFixture(t, `
    let captured = 1;
    export function state(x: number) { return x + captured; }
    export function hidden(x: number) { ++captured; return x * 2; }
    export function defaults(x = 1) { return x + 1; }
    export function nested(x: number) { return hidden(x); }
    export function pair(x: number) { const a = {x}; return {a, b: a}; }
    export function branch(x: number) { if (x < 0) ++captured; return x; }
    export function run(x: number) {
      const p = pair(x);
      return [state(x), defaults(x), nested(x), branch(x), captured, p.a === p.b].join();
    }
  `, "--module", "run", ["--no-inline", "--explain"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=|aggregate-call=/);
  const result = run("[2]", "[-1]");
  assert.equal(result.stdout, "3,3,4,2,2,true\n1,0,-2,-1,4,true\n", result.stderr);
});

test("over-budget paths and unguarded dead property reads keep the JS call", t => {
  const fields = Array.from({ length: 253 }, (_, i) => `k${i}`);
  const { diagnostics, run } = compileFixture(t, `
    export function wide(p: { ${fields.map(f => f + ": number").join(";")} }) {
      return ${fields.map(f => "p." + f).join(" + ")};
    }
    export function unsafe(p: {x:number, child:object}) {
      const discarded = p.child;
      p.x++;
      return p.x;
    }
    export function run(x: number) {
      const p = {x, child: {}};
      return unsafe(p) + wide({${fields.map(f => f + ": x").join(",")}});
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.doesNotMatch(diagnostics, /unboxed-call=|aggregate-call=|writebacks=/);
  const result = run("[2]");
  assert.equal(result.stdout, "509\n", result.stderr);
});

for (const [operand, expected] of [
  ["n", "9 true true\n11 true true\n17 true true\n"],
  // The multiplication checks a computed string. Retirement must redirect
  // the caller's relocated dispatch handle to the interpreted helper.
  ["(n + 0)", "9 true true\n101 true false\n17 true false\n"],
]) {
  test(`a relocated dispatch handle follows the helper after a miss on ${operand}`, t => {
    const { image } = compileFixture(t, `
      export function make() {
        function twice(n: number) { return ${operand} * 2; }
        function run(n: number) { return twice(n) + 1; }
        return { run, twice };
      }`, "make", "run,twice");
    const output = execFileSync(host, [...flags, "-e", `
      const f = Turbolight.loadImage(arguments[0]);
      for (const n of [4, "5", 8])
        print(f.run(n), Turbolight.isOptimized(f.run), Turbolight.isOptimized(f.twice));
    `, "--", image], { env: frozenEnv, encoding: "utf8" });
    assert.equal(output, expected);
  });
}

test("native module initializer and reachable exports share live state", t => {
  const { run, ir, image } = compileFixture(t, `
    let seed = 0;
    for (let i = 0; i < 10; i++) seed += i;
    export function twice(n: number) { return n * 2; }
    export function run(n: number) { return twice(n) + seed; }
    export function unused() { return 7; }`, "--module", "run");
  assert.deepEqual(ir.nativeEntries, ["run", "twice"]);
  assert.ok(ir.moduleSites.length);
  const result = run("[4]", '["5"]', "[8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "53\n55\n61\n");
  assert.match(result.stderr, /initializer_native=1/);
  const tiers = execFileSync(host, [...flags, "-e", `
    const f = Turbolight.loadImage(arguments[0]);
    print(Turbolight.isOptimized(f.twice), Turbolight.isOptimized(f.unused));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(tiers, "true false\n");
});

test("module statements only execute at load", t => {
  const { run } = compileFixture(t, "throw 42; export function run() { return 0; }",
    "--module", "run");
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\b42\b/);
});

test("native async resumes twice and falls back after await without feedback", t => {
  const { run } = compileFixture(t, `
    export async function run(n: number) {
      const first = await n;
      const second = await first;
      return second * 2;
    }`, "--module", "run");
  const result = run("[4]", '["5"]', "[8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "8\n10\n16\n");
  checkRecovery(parseTrace(result.stderr, 3), { attached: [true, false, false],
    execution: ["native", { recovery: "v8", resume: "ignition" }, "ignition"] });
});

test("exit ownership follows a reassigned native entry on the next call", t => {
  const { run } = compileFixture(t, `
    export function replacement(x: number) { return x * 3; }
    export function run(x: number) {
      // @ts-expect-error Exercise legal JS function reassignment.
      run = replacement;
      return x;
    }
  `, "--module", "run,replacement", ["--no-inline"]);
  const result = run("[2]", '["4"]', "[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\n12\n9\n");
  // parseTrace requires the original entry and bytecode across all calls.
  // This test deliberately changes the entry after the first call.
  assert.match(result.stderr, /^deopt=deopt-eager function=replacement .* recovery=invocation call=2 owner=entry$/m);
  assert.deepEqual(result.stderr.match(/^call=.*$/gm), [
    "call=1 dispatch=turbofan deopts=0", "call=2 dispatch=turbofan deopts=1",
    "call=3 dispatch=turbofan deopts=0",
  ]);
  assert.deepEqual([...result.stderr.matchAll(/native=1 feedback=0 unchanged=(\d)$/gm)].map(m => m[1]),
    ["1", "0", "0"]);
});

test("stringifying a result can deoptimize outside both calls", t => {
  const { run } = compileFixture(t, `
    export function convert(x: number) { return x * 2; }
    export function run(x: number) { return { toString() { return String(convert(x)); } }; }
  `, "--module", "run,convert", ["--no-inline"]);
  const result = run('["4"]', "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "8\n4\n");
  const trace = parseTrace(result.stderr, 2);
  assert.deepEqual(trace.outside.map(e => e.name), ["convert"]);
  checkRecovery(trace, { nativePrefix: 2, execution: "native", helpers: [[], []] });
});

test("initializer deopt resumes after the prior effect and keeps the entry native", t => {
  const { run } = compileFixture(t, `
    let counter = 0;
    export function getNumber(): number {
      counter++;
      return "4" as unknown as number;
    }
    let seed = getNumber() * 2;
    export function run() { return seed + counter; }`, "--module", "run");
  const result = run("[]", "[]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "9\n9\n");
  assert.match(result.stderr, /initializer_native=0/);
  const trace = parseTrace(result.stderr, 2);
  assert.equal(trace.outside.length, 1);
  checkRecovery(trace, { nativePrefix: 2, execution: "native", helpers: [[], []] });
});

test("private helpers can remain interpreted in direct mode", t => {
  const { run, ir } = compileFixture(t, `
    function twice(n: number) { return n * 2; }
    export function run(n: number) { return twice(n); }`, "--module", "run");
  assert.deepEqual(ir.nativeEntries, ["run"]);
  const result = run("[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n");
  assert.match(result.stderr, /initializer_native=1/);
});

test("rejected and pending entries report errors instead of printing Promises", t => {
  for (const [body, message] of [
    ["await 1; throw 73;", /\b73\b/],
    ["return await new Promise(() => {});", /pending after draining microtasks/],
  ]) {
    const { run } = compileFixture(t, `export async function run() { ${body} }`,
      "--module", "run");
    const result = run();
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

test("the image writer rejects duplicate entries and mismatched initializers", () => {
  const code = Buffer.from([1]);
  const image = { javascript: "export function run() {}", factory: "make",
    member: "run", json: "[]", bytecode: code, native: code };
  assert.throws(() => encodeImage({ ...image, direct: true }), /function table/);
  assert.throws(() => encodeImage({ ...image, initializer: code }), /function table/);
  assert.throws(() => encodeImage({ ...image, siblings: [{ name: "run", code }] }),
    /function table/);
});

test("batch emission and installation reject two names for one closure", t => {
  const { image, run } = compileFixture(t, `
    export function run() { return 42; }
    export { run as alias };
  `, "--module", "run");
  const dir = path.dirname(image);
  const duplicate = spawnSync(host, ["--no-enable-lazy-source-positions",
    "--minimum-invocations-before-optimization=0", "--no-concurrent-recompilation",
    "-e", 'Turbolight.cacheModule(read("module.mjs"), "duplicate", false, ["run", "alias"])'],
    { cwd: dir, env: frozenEnv, encoding: "utf8" });
  assert.equal(duplicate.signal, null);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stdout + duplicate.stderr, /Missing or duplicate closure/);

  // Use the same real native body for both names in an otherwise valid image.
  const bytes = fs.readFileSync(image);
  let offset = 8;
  function section() {
    const length = bytes.readUInt32LE(offset);
    offset += 4 + length;
    return bytes.subarray(offset - length, offset);
  }
  const javascript = section(), factory = section(), member = section().toString();
  const json = section(), bytecode = section(), native = section();
  assert.equal(bytes[offset++], 1);
  const initializer = section();
  fs.writeFileSync(image, encodeImage({ javascript, factory, member, json, bytecode,
    native, initializer, frozen: true, direct: true, siblings: [{ name: "alias", code: native }] }));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Duplicate Turbolight function/);
});

function enableGcForImage(image, env = frozenEnv) {
  // Change only the bytecode cache for the GC-enabled host. Retain the
  // original native bodies, positions and linked module recipe.
  const bytes = fs.readFileSync(image);
  let offset = 8;
  for (let i = 0; i < 4; ++i) offset += 4 + bytes.readUInt32LE(offset);
  const cache = image + ".cache";
  execFileSync(host, [...flags, "--expose-gc", "-e",
    "writeFile(arguments[1], Turbolight.cacheModule(read(arguments[0])))",
    "--", path.join(path.dirname(image), "module.mjs"), cache], { env });
  const replacement = fs.readFileSync(cache);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(replacement.length);
  const payload = Buffer.concat([bytes.subarray(0, offset), length, replacement,
    bytes.subarray(offset + 4 + bytes.readUInt32LE(offset), -32)]);
  fs.writeFileSync(image, Buffer.concat([payload, createHash("sha256").update(payload).digest()]));
}

test("inlined BigInt literals resolve in the defining helper's pool", t => {
  const { run } = compileFixture(t, `
    export function offset(n: bigint) { return n + 123456789012345678901234567890n }
    export function run(text: string) { return String(offset(BigInt(text)) + 11n) }
  `, "--module", "run");
  const result = run('["-11"]', '["1"]');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=1\b/);
  assert.equal(result.stdout, "123456789012345678901234567890\n123456789012345678901234567902\n");
  checkNative(result, 2);
});

test("nested inline frames resume after the last visible effect", t => {
  const { run, image } = compileFixture(t, `
    let count = 0;
    export function twice(n: number) { count++; return n * 2; }
    export function middle(n: number) { return twice(n) + count; }
    export function run(n: number) { return middle(n) + 10; }
  `, "--module", "run");
  const result = run("[4]", '["5"]', "[8]");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=2\b/);
  assert.equal(result.stdout, "19\n22\n29\n");
  checkRetirement(result, 2, 3);

  enableGcForImage(image);

  // Only the caller's copy of the helper failed its guard.
  const tiers = execFileSync(host, [...flags, "--expose-gc", "-e", `
    const f = Turbolight.loadImage(arguments[0]);
    gc();
    print(f.run("5"), Turbolight.isOptimized(f.run),
          Turbolight.isOptimized(f.middle), Turbolight.isOptimized(f.twice));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(tiers, "21 false true true\n");
});

test("inlining checks the live export before entering the helper", t => {
  const { run } = compileFixture(t, `
    export function twice(n: number) { return n * 2; }
    export function other(n: number) { return n + 1; }
    export function run(n: number) {
      if (n === 5) {
        // @ts-expect-error JavaScript permits replacing a function declaration.
        twice = other;
      }
      return twice(n);
    }
  `, "--module", "run");
  const result = run("[4]", "[5]", "[8]");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=1\b/);
  assert.equal(result.stdout, "8\n6\n9\n");
  checkRetirement(result, 2, 3);
});

test("frozen profile applies before initialization, including eval and Function", t => {
  const { run, diagnostics, ir, image } = compileFixture(t, `
    export function run(n: number) { return Math.sqrt(n); }
    function check(ok: boolean) { if (!ok) throw Error("intrinsics changed"); }
    check(Object.isFrozen(Array.prototype));
    check(Object.isFrozen(Array.prototype.map));
    check(!Reflect.set(globalThis, "Array", null));
    check(!Reflect.deleteProperty(Object.prototype, "toString"));
    check(!Function("return Reflect.set(Math, 'sqrt', null)")());
    check(!eval("Reflect.set(Array.prototype, 'map', null)"));
    check(Reflect.set(globalThis, "myOwnGlobal", 1));
  `, "--module", "run", ["--explain"]);
  assert.equal(ir.frozenIntrinsics, true);
  assert.match(diagnostics, /frozen-call=Math\.sqrt function=run bytecode=\d+/);
  const result = run("[16]", '["9"]', "[25]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4\n3\n5\n");
  assert.match(result.stderr, /intrinsics=frozen freeze_us=0\b/);
  checkExecution(result, ["native", invocation(0), "native"]);

  // A recomputed envelope digest cannot silently downgrade the native contract.
  const data = fs.readFileSync(image).subarray(0, -32);
  data.write("TLIMG002", 0);
  fs.writeFileSync(image, Buffer.concat([data, createHash("sha256").update(data).digest()]));
  const mismatch = run("[16]");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /intrinsics profile mismatch/);
});

test("factory host and runner use the same frozen profile", t => {
  const { run } = compileFixture(t, `
    export function make() {
      if (!Object.isFrozen(Math) || !Object.isFrozen(Function.prototype) ||
          Reflect.defineProperty(Array.prototype, "map", { value: null }))
        throw Error("intrinsics mutable");
      function run(n: number) { return Math.abs(n); }
      return { run };
    }
  `, "make", "run");
  const result = run("[-42]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "42\n");
});

test("strict writes fail in frozen images and remain observable in compatibility mode", t => {
  const source = `
    Math.sqrt = () => 55;
    export function run(n: number) { return Math.sqrt(n); }
  `;
  const frozen = compileFixture(t, source, "--module", "run").run("[9]");
  assert.equal(frozen.status, 1);
  assert.match(frozen.stderr, /TypeError.*sqrt/);
  const compat = compileFixture(t, source, "--module", "run", ["--compat", "--explain"]);
  assert.equal(compat.ir.frozenIntrinsics, false);
  assert.doesNotMatch(compat.diagnostics, /frozen-call=/);
  const result = compat.run("[9]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "55\n");
  assert.match(result.stderr, /intrinsics=compatible freeze_us=0/);
  checkNative(result, 1);
});

test("Array.isArray handles arrays and lookalikes in native code", t => {
  const { run, diagnostics } = compileFixture(t,
    "export function run(x: unknown) { return Array.isArray(x); }",
    "--module", "run", ["--explain"]);
  assert.match(diagnostics, /frozen-call=Array\.isArray/);
  const result = run("[[]]", '[{"length":1}]', "[null]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\nfalse\nfalse\n");
  checkNative(result, 3);
});

test("frozen startup contexts preserve late builtins and fresh realms", () => {
  const script = `
    function inspect() {
      return [
        Object.isFrozen(Array.prototype),
        Object.isFrozen(Math),
        typeof SharedArrayBuffer,
        Error.stackTraceLimit,
        Reflect.set(globalThis, "Array", null),
      ].join(",");
    }
    const realm = Realm.create();
    print(Realm.eval(realm, "(" + inspect + ")()"));
    print(inspect());
  `;
  const env = { ...process.env };
  delete env.TURBOLIGHT_FROZEN;
  for (const [profile, expected] of [[frozenEnv, "true,true,function,10,false"],
                                     [env, "false,false,function,10,true"]]) {
    const result = execFileSync(host, ["-e", script], { env: profile, encoding: "utf8" });
    assert.equal(result, expected + "\n" + expected + "\n");
  }
});

test("non-inlined scalar calls preserve field order, original entry and deopt state", t => {
  const { run, diagnostics, ir, image } = compileFixture(t, `
    let count = 0;
    function next() { return ++count; }
    export function score(p: {x: number, y: number}) { return p.x * 10 + p.y; }
    export function run(x: number) {
      const p = {y: next(), x: x};
      const alias = p;
      return score(alias);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=score f64=2 result=f64/);
  assert.equal(ir.callHints.mode, "unboxed");
  const result = run("[3]", '["4"]', "[5]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "31\n42\n53\n");
  assert.match(result.stderr, /inlinees=0/);
  checkExecution(result, ["native", invocation(0), "native"]);
  const original = execFileSync(host, [...flags, "-e",
    "print(Turbolight.loadImage(arguments[0]).score({x: 2, y: 1}))", "--", image],
    { encoding: "utf8", env: frozenEnv });
  assert.equal(original, "21\n");
});

test("replacing a scalar call target materializes the object for Ignition", t => {
  const { run, diagnostics } = compileFixture(t, `
    type P = { x: number, y: number };
    export function score(p: P) { return p.x + p.y; }
    export function other(p: P) { return Object.keys(p).join() + p.x + p.y; }
    export function run(x: number) {
      const p = {x: x, y: 2};
      if (x === 3) {
        // @ts-expect-error Reassign the live JS binding.
        score = other;
      }
      return score(p);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=score f64=2 result=f64/);
  assert.doesNotMatch(diagnostics, /region-fallback=call/);
  const result = run("[1]", "[3]", "[4]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3\nx,y32\nx,y42\n");
  checkRetirement(result, 2, 3);
});

for (const abi of ["tagged", "unboxed", "pair-return", "wide", "wide-pruned", "nested", "paths", "composition", "mutation"]) {
  test(`non-inlined ${abi} calls eliminate the object in machine code`, t => {
    const dirName = ["paths", "nested", "composition", "mutation"].includes(abi) ? abi : abi.startsWith("wide") ? "wide" : abi === "pair-return" ? "returns" : "escape";
    const fixture = fs.readFileSync(path.join(root, "benchmarks", dirName, "fixture.ts"), "utf8");
    const options = ["--no-inline"];
    if (abi === "wide") options.push("--no-field-pruning");
    if (abi === "tagged") options.push("--no-unboxed-calls");
    const { ir, image, run } = compileFixture(t, fixture, "--module", "run", options);
    const dir = path.dirname(image);
    const input = path.join(dir, "module.mjs");
    const sites = path.join(dir, "sites");
    fs.writeFileSync(sites, encodeSites(fs.readFileSync(input, "utf8"),
      ir.generatedSites, ir.callHints));
    // Check the final x64 caller. A redirect in the graph alone does not
    // prove that TurboFan removed the allocation and its field stores.
    const dump = execFileSync(host, ["--print-opt-code", "--no-turbo-inlining",
      "--no-enable-lazy-source-positions", "--minimum-invocations-before-optimization=0",
      "--no-concurrent-recompilation", "-e", `
        const app = Turbolight.cacheModule(read(arguments[0]), arguments[1]);
        Turbolight.emitAot(app.run, arguments[2]);
      `, "--", input, path.join(dir, "init"), path.join(dir, "check")],
      { encoding: "utf8", env: { ...frozenEnv, TURBOLIGHT_SITES_FILE: sites } });
    const caller = dump.split("name = run\n")[1]?.split("--- End code ---")[0];
    assert.ok(caller);
    if (abi === "tagged") {
      assert.doesNotMatch(fs.readFileSync(input, "utf8"), /__tl_scalar_/);
      assert.deepEqual(ir.nativeEntries, ["run", "score"]);
      assert.equal(ir.callHints.mode, "tagged");
      assert.match(caller, /call 0x[0-9a-f]+ +<\+0x[0-9a-f]+>/);
      assert.match(caller, /mulsd[\s\S]*addsd/);
    } else {
      assert.deepEqual(ir.nativeEntries, abi === "composition" ? ["run", "score", "advance", "particle"]
        : abi === "mutation" ? ["run", "particle", "advance"]
        : abi === "paths" ? ["run", "particle", "distance"] : ["run", dirName === "nested" ? "particle" : dirName === "escape" ? "score" : "step"]);
      assert.doesNotMatch(caller, /JSFunction __tl_scalar_/);
      // Follow the relative call and inspect the private callee.
      const destinations = [...caller.matchAll(/call (0x[0-9a-f]+) +<\+0x[0-9a-f]+>/g)]
        .map(match => match[1]);
      assert.equal(new Set(destinations).size, abi === "composition" ? 3 : ["paths", "mutation"].includes(abi) ? 2 : 1, "peeled and loop calls must share a leaf");
      const [dest] = destinations;
      const leaf = caller.split("\n" + dest + " ")[1]?.split(/\bretl?\b/)[0];
      assert.ok(leaf);
      if (abi === "mutation") {
        assert.match(caller, /mulsd[\s\S]*addsd/);
        assert.doesNotMatch(caller, /Map\[|CreateObjectLiteral|GetProperty|SetProperty/);
      } else if (abi === "composition") {
        assert.match(caller, /ucomisd/);
        assert.match(caller, /subsd/);
        assert.doesNotMatch(caller, /Map\[|CreateObjectLiteral|GetProperty/);
      } else if (abi === "paths") {
        assert.match(leaf, /mulsd/);
        const consumer = caller.split("\n" + destinations[1] + " ")[1]?.split(/\bretl?\b/)[0];
        assert.match(consumer, /mulsd[\s\S]*addsd[\s\S]*sqrtsd/);
        assert.doesNotMatch(consumer, /call |push |Allocate/);
        assert.doesNotMatch(caller, /Map\[|CreateObjectLiteral|GetProperty/);
      } else if (abi === "nested") {
        assert.match(leaf, /mulsd xmm0/);
        assert.doesNotMatch(caller, /Map\[24\]|CreateObjectLiteral|GetProperty/);
      } else if (abi === "wide") {
        assert.match(leaf, /movsd xmm\d+,\[rsp\+0x8\]/);
        assert.match(leaf, /mulsd[\s\S]*movsd \[rsp\+0x10\],xmm\d+/);
        assert.doesNotMatch(caller, /Map\[48\]/);
      } else if (abi === "wide-pruned") {
        assert.match(leaf, /mulsd xmm1,[\s\S]*mulsd xmm0,/);
        assert.doesNotMatch(leaf, /rsp|rbp/);
        assert.doesNotMatch(caller, /Map\[48\]/);
      } else if (abi === "pair-return") {
        assert.match(leaf, /mulsd xmm0,/);
        assert.doesNotMatch(leaf, /addsd|rsp|rbp/);
        assert.match(caller, /addsd .*xmm[01],xmm[01]/);
      } else {
        assert.match(leaf, /mulsd[\s\S]*addsd xmm0,/);
        assert.doesNotMatch(leaf, /rsp|rbp/);
      }
      assert.doesNotMatch(leaf, /call |push |Allocate/);
    }
    assert.match(caller, /Inlined functions \(count = 0\)/);
    assert.doesNotMatch(caller, /CreateObjectLiteral|Map\[20\]/);
    const result = run("[1000000,0.01]", '[5,"4"]');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, dirName === "paths" ? "2.2360744985912495\n45.87803732933936\n"
      : dirName === "wide" ? "1999.9112475823833\n84.99695005299954\n"
      : "999.9566452385321\n44.997754044839584\n");
    if (abi === "pair-return") {
      // Storing the string into step's result generalizes the field
      // representation and invalidates the dependent native caller.
      checkRecovery(parseTrace(result.stderr, 2), { attached: [true, false],
        execution: ["native", invocation(1)], helpers: [[], [{ name: "step", ...invocation(1) }]] });
    } else {
      checkExecution(result, ["native", invocation(1)]);
    }
  });
}

test("numeric leaves keep live values across multiple calls and a private fallback", t => {
  const { run, diagnostics } = compileFixture(t, `
    let calls = 0;
    function tick(x: number) { ++calls; return x; }
    export function sum(x: number, y: number) { return x + y; }
    export function diff(x: number, y: number) { return x - y; }
    export function run(x: number, y: number) {
      const first = diff(x, 1);
      const second = sum(tick(y), 2);
      return String(first) + "," + String(second) + "," + calls;
    }
  `, "--module", "run", ["--explain", "--unboxed-calls"]);
  assert.match(diagnostics, /unboxed-call=diff f64=2/);
  assert.match(diagnostics, /unboxed-call=sum f64=2/);
  checkNativeCalls(run("[3.5,4.25]", '[5,"4"]', "[6,7]"),
    ["2.5,6.25,1", "4,42,2", "5,9,3"]);
});

test("numeric leaf arguments preserve signed zero, NaN and infinities", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function div(x: number, y: number) { return x / y; }
    export function run(x: number, y: number) { return String(div(x, y)); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=div f64=2/);
  const result = run("[1,-0]", "[0,0]", "[1,0]", "[1,4]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-Infinity\nNaN\nInfinity\n0.25\n");
  checkNative(result, 4);
});

test("eight register arguments and nested arithmetic survive a loop", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function mix(a:number,b:number,c:number,d:number,e:number,f:number,g:number,h:number) {
      return (a + b - c) - (d * (e - (f / (g + h))));
    }
    export function run(n: number) {
      let x = 0;
      for (let i = 0; i < n; ++i) x = mix(x, 9, 2, 3, 1, 5, 2, 3);
      return x;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=mix f64=8/);
  assert.doesNotMatch(diagnostics, /region-fallback=call/);
  const result = run("[100000]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "700000\n");
  checkNative(result, 1);
});

test("a numeric target is captured before arguments change its export", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function add(x: number, y: number) { return x + y; }
    export function subtract(x: number, y: number) { return x - y; }
    function replace(x: number) {
      // @ts-expect-error Test a legal reassignment of a JS export.
      add = subtract;
      return x;
    }
    export function run(x: number) { return add(replace(x), 2); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=add f64=2/);
  checkNativeCalls(run("[3]", "[3]", "[4]"), ["5", "1", "2"]);
  checkNativeCalls(run('["4"]', "[5]"), ["42", "3"]);
});

test("compact result boundaries preserve independent subexpressions and shared inputs", async t => {
  const { image, run, diagnostics } = compileFixture(t, `
    export function split(left: number, right: number) {
      return { first: (left - right) * 3 + left, second: right / (left - 2) - left };
    }
    export function run(left: number, right: number) {
      const pair = split(left, right);
      return [pair.first, pair.second, 1 / pair.second].join(",");
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=split f64=2 result=f64,f64/);
  const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
  const inputs = ["[7,3]", "[2,0]", "[2,-1]", "[0,0]", '["4",5]'];
  const result = run(...inputs);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
  checkRecovery(parseTrace(result.stderr, 5), {
    attached: [true, true, true, true, false],
    execution: ["native", "native", "native", "native", invocation(0)],
    helpers: [[], [], [], [], [{ name: "split", ...invocation(0) }]],
  });
});

test("unused private results still clobber registers across live numeric calls", async t => {
  const { image, run, diagnostics } = compileFixture(t, `
    export function split(left: number, right: number) {
      return { first: right - left, second: (left + 3) * (right - 7) };
    }
    export function run(left: number, right: number) {
      const saved = left * right;
      const first = split(left, right).first;
      const second = split(right, left).second;
      const third = split(first, second).first;
      return (saved + first) * (second - third) + left / right;
    }
  `, "--module", "run", ["--explain", "--no-inline", "--no-field-pruning"]);
  assert.equal(diagnostics.match(/unboxed-call=split f64=2 result=f64,f64/g)?.length, 3);
  const reference = await import(pathToFileURL(path.join(path.dirname(image), "module.mjs")).href);
  const inputs = ["[4,9]", "[-0.125,7.5]", "[2,-2]", "[3,0]"];
  const result = run(...inputs);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, inputs.map(input => reference.run(...JSON.parse(input)) + "\n").join(""));
  checkNative(result, inputs.length);
});

test("pair returns reconstruct both fields at a later deopt without replaying effects", t => {
  const { run, diagnostics } = compileFixture(t, `
    let calls = 0;
    export function split(x: number, y: number) {
      return {b: y - x, a: x * 2 + y};
    }
    export function run(x: number, y: number, z: number, scale: number) {
      const pair = split(x, y);
      ++calls;
      const offset = z + 1;
      const factor = scale - 1;
      return (pair.a * factor + pair.b + calls) + offset;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=split f64=2 result=f64,f64/);
  checkNativeCalls(run("[2,5,3,101]", '[4,7,"s",101]', "[3,6,2,101]"), ["908", "1505s1", "1209"]);
  // Fail the subtraction after the addition has already recovered locally.
  const result = run("[2,5,3,101]", '[4,7,"s","101"]', "[3,6,2,101]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "908\n1505s1\n1209\n");
  checkExecution(result, ["native", invocation(3), "native"]);
});

test("escaping pair results keep identity, order, freshness and mutable fields", t => {
  const { run, diagnostics, image } = compileFixture(t, `
    export function split(x: number) { return {z: x + 1, a: x / 2}; }
    let saved: {z: number, a: number} | undefined;
    export function run(x: number) {
      const p = split(x);
      const old = saved;
      saved = p;
      p.z = x + 2;
      return Object.keys(saved).join() + ":" + saved.z + ":" + p.a + ":" +
        (old === p) + ":" + old?.z;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=split f64=1 result=f64,f64/);
  const result = run("[3]", "[6]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "z,a:5:1.5:false:undefined\nz,a:8:3:false:5\n");
  checkNative(result, 2);
  const original = execFileSync(host, [...flags, "-e",
    "print(JSON.stringify(Turbolight.loadImage(arguments[0]).split(5)))", "--", image],
    { encoding: "utf8", env: frozenEnv });
  assert.equal(original, '{"z":6,"a":2.5}\n');
  enableGcForImage(image);
  const collected = execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(3));
    gc();
    print(app.run(6));
    print(Turbolight.isOptimized(app.run));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(collected, result.stdout + "true\n");
});

test("a dead return register is still clobbered across repeated calls", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function split(x: number, y: number) { return {a: y - x, b: x + y}; }
    export function run(x: number, y: number) {
      const first = split(x, y);
      const second = split(y, x);
      return first.a * 100 + second.b;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.equal(diagnostics.match(/unboxed-call=split/g)?.length, 2);
  const result = run("[2,5]", "[5,2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "307\n-293\n");
  checkNative(result, 2);
});

test("shorthand pair returns preserve signed zero and nonfinite numbers", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function point(x: number, y: number) { return ({y, x}); }
    export function run(x: number, y: number) {
      const pair = point(x, y / 0);
      return String(1 / pair.x) + "," + pair.y;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=point f64=2 result=f64,f64/);
  const result = run("[-0,1]", "[0,0]", "[4,-1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "-Infinity,Infinity\nInfinity,NaN\n0.25,-Infinity\n");
  checkNative(result, 3);
});

test("mixed literals survive GC and preserve reference identity, constants and key order", t => {
  const { run, image, ir } = compileFixture(t, `
    let saved: object | undefined;
    export function run(x: number, tag: string, active: boolean, owner: object) {
      const row = { x, tag, active, owner, text: "a\\u0000b", ok: true, end: null };
      saved = row;
      return row;
    }
  `, "--module", "run");
  assert.ok(ir.generatedSites.some(s => s.operation === "literal:x,tag,active,owner,text,ok,end|DTTTTTT"));
  const result = run('[2.5,"t",true,{}]');
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 1);
  enableGcForImage(image);
  const check = execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    const ref = {};
    const row = app.run(-0, "red", true, ref);
    gc();
    const next = app.run(2, "blue", false, ref);
    gc();
    print(Object.keys(row).join(), Object.is(row.x, -0), row.owner === ref,
          row.tag, row.active, row.text.length, row.text.charCodeAt(1), row.ok, row.end);
    print(next !== row, next.owner === ref, next.active, Turbolight.isOptimized(app.run));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(check, "x,tag,active,owner,text,ok,end true true red true 3 0 true null\ntrue true false true\n");
});

test("same key order supports independently typed layouts and a numeric guard failure", t => {
  const { run } = compileFixture(t, `
    export function run(x: number, y: string) {
      const a = {x, y};
      const b = {x: y, y: x};
      const c = {x, y: x};
      return a.x + b.y + c.x + a.y + b.x;
    }
  `, "--module", "run");
  const result = run('[1.5,"q"]', '["t","q"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4.5qq\ntttqq\n");
  checkRecovery(parseTrace(result.stderr, 2), {
    attached: [true, false], execution: ["native", invocation(0)], helpers: [[], []],
  });
});

test("wide fixed layouts and literals beyond in-object capacity preserve every field", t => {
  for (const width of [24, 320]) {
    const fields = Array.from({length: width}, (_, i) => "k" + i + ": " + (i % 2 ? "tag" : "x"));
    const { run } = compileFixture(t, `
      export function run(x: number, tag: string) {
        const row = { ${fields.join(",")} };
        return Object.keys(row).length + ":" + row.k0 + row.k${width - 1};
      }
    `, "--module", "run");
    const result = run('[4,"z"]');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, width + ":4z\n");
    checkNative(result, 1);
  }
});

test("mixed aggregate results keep tagged stack slots and identity across GC", t => {
  const { run, diagnostics, image } = compileFixture(t, `
    export function pack(a: string, b: string, c: boolean, d: object, e: object,
                         x: number, y: number) {
      return { x: y - x, e, c, b, d, a, again: e, y: x + y };
    }
    let saved: ReturnType<typeof pack> | undefined;
    export function run(x: number) {
      const obj = {x};
      const p = pack("first", "second", true, {}, obj, x, 7);
      const old = saved;
      saved = p;
      return p.x + "," + p.y + "," + (p.e === obj) + "," + p.c + "," + p.b + "," +
             p.a + "," + (p.d !== obj) + "," + (p.again === p.e) + "," +
             (old?.again === old?.e) + "," + (old?.x ?? "");
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=pack inputs=TTTTTDD outputs=DTTTTTTD stack-in=1 stack-out=2/);
  const result = run("[3]", "[6]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4,10,true,true,second,first,true,true,true,\n1,13,true,true,second,first,true,true,true,4\n");
  checkNative(result, 2);
  enableGcForImage(image);
  assert.equal(execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(3));
    gc();
    print(app.run(6));
  `, "--", image], { env: frozenEnv, encoding: "utf8" }), result.stdout);
});

test("wide numeric calls consume stack results and deopt before a failed argument", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function pack(a:number,b:number,c:number,d:number,e:number,
                         f:number,g:number,h:number,i:number,j:number) {
      return {a, b, c, d, e, f, g, h, v:j+1, w:i*2};
    }
    export function run(x: number) {
      const p = pack(1,2,3,4,5,6,7,8,9,x);
      return p.a + p.v + p.w;
    }
  `, "--module", "run", ["--no-field-pruning", "--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=pack .*stack-in=2 stack-out=2/);
  const result = run("[7]", '["7"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "27\n17118\n");
  checkRecovery(parseTrace(result.stderr, 2), {
    attached: [true, false], execution: ["native", invocation(0)],
    helpers: [[], [{ name: "pack", recovery: "v8" }]],
  });
});

test("generalizing a private prefix invalidates its compiled reader on the first write", t => {
  const { image } = compileFixture(t, `
    export function make(x: number) {
      return { x, tag: "row", y: x + 1, active: true };
    }
    export function first(p: {x:number, tag:string, y:number, active:boolean}) {
      return p.x + 2;
    }
    export function middle(p: {x:number, tag:string, y:number, active:boolean}) {
      return p.y + 3;
    }
    export function other(x: number) {
      return { x, label: "other", y: x + 1, active: true };
    }
    export function independent(p: {x:number, label:string, y:number, active:boolean}) {
      return p.x + 4;
    }
  `, "--module", "make,first,middle,other,independent", ["--no-inline"]);
  enableGcForImage(image);
  const output = execFileSync(host, [...flags, "--expose-gc", "-e", `
    const { make, first, middle, other, independent } = Turbolight.loadImage(arguments[0]);
    const row = make(4);
    const sibling = other(5);
    print(first(row), middle(row), Turbolight.isOptimized(first), Turbolight.isOptimized(middle));
    gc();
    row.x = "a";
    print(Turbolight.isOptimized(first), first(row));
    row.y = "b";
    print(Turbolight.isOptimized(middle), middle(row));
    // Same capacity and first field, but a different private transition tree.
    print(Turbolight.isOptimized(independent), independent(sibling));
    sibling.x = "c";
    print(Turbolight.isOptimized(independent), independent(sibling));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "6 8 true true\nfalse a2\nfalse b3\ntrue 9\nfalse c4\n");
});

test("a mixed literal passes only the two fields read by the numeric consumer", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function sum(p: {a:number, b:number, c:number, d:number, e:number,
                             f:number, g:number, h:number, i:number, name:string}) {
      return p.i + p.b;
    }
    export function run(x:number) {
      const point = {a:1,b:2,c:3,d:4,e:5,f:6,g:7,h:8,i:x,name:"tag"};
      return sum(point);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=sum f64=2 result=f64/);
  const result = run("[9]", '["7"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11\n72\n");
  checkExecution(result, ["native", invocation(0)]);
});

test("single tagged results forward references without a numeric conversion", t => {
  const { run, diagnostics } = compileFixture(t, `
    export function wrap(value: object) { return {value}; }
    export function pick(p: {a:string, b:string, c:string, d:string, value:object}) {
      return p.value;
    }
    export function run(x: number) {
      const obj = {x};
      const boxed = wrap(obj);
      const record = {a:"a", b:"b", c:"c", d:"d", value:obj};
      return pick(record) === boxed.value;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=wrap inputs=T outputs=T/);
  assert.match(diagnostics, /aggregate-call=pick inputs=T outputs=T stack-in=0/);
  const result = run("[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\n");
  checkNative(result, 1);
});

test("the largest in-object return preserves the last stack slot", t => {
  const fields = Array.from({length: 252}, (_, i) => `p${i}: x + ${i}`);
  const { run, diagnostics } = compileFixture(t, `
    export function pack(x: number) { return { ${fields.join(", ")} }; }
    export function run(x: number) {
      const p = pack(x);
      return p.p0 + p.p251;
    }
  `, "--module", "run", ["--no-field-pruning", "--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=pack .*stack-in=0 stack-out=244/);
  const result = run("[3]", "[6]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "257\n263\n");
  checkNative(result, 2);
});

test("site input rejects corrupt predictions and retired executable formats", t => {
  const { image, ir } = compileFixture(t, `
    export function pack(x: number, tag: string) { return {x, tag}; }
    export function run(x: number) { return pack(x, "ok").x; }
  `, "--module", "run", ["--no-inline"]);
  const dir = path.dirname(image);
  const input = path.join(dir, "module.mjs");
  const source = fs.readFileSync(input, "utf8");
  const sites = path.join(dir, "bad-sites");
  const [decl] = ir.callHints.declarations;
  assert.equal(decl.parameters, "DT");
  const encode = (declarations, mode = "unboxed") =>
    encodeSites(source, ir.generatedSites, { declarations, mode, prune: false });
  const valid = encode([decl]);
  assert.equal(valid.subarray(0, 4).toString(), "TLSC");
  const stale = encodeSites(source, ir.generatedSites);
  stale.write("TLSB");
  for (const bytes of [
    Buffer.concat([stale, Buffer.alloc(4)]), valid.subarray(0, -1), Buffer.concat([valid, Buffer.alloc(1)]),
    encode([decl], "unsafe"), encode([decl, decl]), encode([{ ...decl, end: 0 }]),
    encode([{ ...decl, parameters: "" }]), encode([{ ...decl, parameters: "DX" }]),
    encode([{ ...decl, end: source.length + 1 }]),
  ]) {
    fs.writeFileSync(sites, bytes);
    const child = spawnSync(host, ["--no-enable-lazy-source-positions", "-e", `
      const app = Turbolight.cacheModule(read(arguments[0]), arguments[1]);
      Turbolight.emitAot(app.run, arguments[2]);
    `, "--", input, path.join(dir, "init"), path.join(dir, "check")],
    { encoding: "utf8", env: { ...frozenEnv, TURBOLIGHT_SITES_FILE: sites } });
    assert.equal(child.signal, null);
    assert.notEqual(child.status, 0);
    assert.match(child.stdout + child.stderr, /Invalid Turbolight sites/);
  }
});

test("pruned private results preserve argument effects, guards and public fields", t => {
  const { image, diagnostics, run } = compileFixture(t, `
    let count = 0;
    export function pack(x: number, tag: string, y: number) {
      return { extra: x * 7, tag, value: y + 1 };
    }
    export function run(x: number) {
      const p = pack(x, String(++count), 3);
      const alias = p;
      return alias.value + count;
    }
  `, "--module", "run", ["--no-inline", "--explain"]);
  assert.match(diagnostics, /field-demand=001 parameters=1 results=1/);
  const result = run("[2]", '["5"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "5\n6\n");
  checkExecution(result, ["native", invocation(0)]);
  assert.equal(execFileSync(host, [...flags, "-e", `
    print(JSON.stringify(Turbolight.loadImage(arguments[0]).pack(4, "name", 3)));
  `, "--", image], { env: frozenEnv, encoding: "utf8" }), '{"extra":28,"tag":"name","value":4}\n');
});

test("nested returns preserve sibling identity, mutation, booleans and GC roots", t => {
  const { image, diagnostics, run } = compileFixture(t, `
    export function pack(x: number, ref: object) {
      return {a: {p: {x, ref}}, b: {x, ref}, active: true, hidden: false};
    }
    let previous: ReturnType<typeof pack> | undefined;
    export function run(x: number) {
      const ref = {x};
      const value = pack(x, ref);
      const old = previous;
      previous = value;
      value.a.p.x = x + 1;
      return value.a.p.x + "," + value.b.x + "," + (value.a.p !== value.b) + "," +
        (value.b.ref === ref) + "," + value.active + "," + value.hidden + "," + old?.a.p.x;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=pack inputs=DT outputs=DTDT/);
  const result = run("[3]", "[6]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4,3,true,true,true,false,undefined\n7,6,true,true,true,false,4\n");
  checkNative(result, 2);
  enableGcForImage(image);
  assert.equal(execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(3));
    gc();
    print(app.run(6));
  `, "--", image], { env: frozenEnv, encoding: "utf8" }), result.stdout);
});

for (const options of [[], ["--no-scalar-calls"]]) {
  test(`inline nested literals preserve fallback semantics with ${options[0] ?? "recipes"}`, t => {
    const source = fs.readFileSync(path.join(root, "benchmarks/nested/fixture.ts"), "utf8");
    const { run } = compileFixture(t, source, "--module", "run", options);
    const result = run("[2,0.1]", '[5,"4"]');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "45.199099004500006\n44.997754044839584\n");
    assert.match(result.stderr, /inlinees=1\n/);
    checkRetirement(result, 2);
  });
}

test("nested argument paths preserve initializer effects through a number guard", t => {
  const { diagnostics, run } = compileFixture(t, `
    let calls = 0;
    function tick(x: number) { ++calls; return x; }
    export function sum(p: {point: {x: number, y: number}}) {
      return p.point.x + p.point.y + p.point.x;
    }
    export function run(x: number) {
      const p = {point: {x: tick(x), y: 1}, unused: tick(3)};
      return sum(p) + "," + calls;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=sum inputs=DD outputs=D/);
  const result = run("[2]", '["a"]', "[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "5,2\na1a,4\n7,6\n");
  checkRetirement(result, 2, 3);
});

test("path guards reload mutated children and resume before an accessor", t => {
  const { diagnostics, run } = compileFixture(t, `
    let reads = 0;
    export function pack(x: number) { return {point: {x}, other: x}; }
    export function twice(p: ReturnType<typeof pack>) {
      return p.point.x + p.point.x;
    }
    export function run(x: number) {
      const p = pack(x);
      p.point.x = x + 1;
      if (x < 0) p.point = {get x() { return ++reads; }};
      return twice(p);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=twice inputs=D outputs=D/);
  const result = run("[2]", "[-1]", "[-1]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "6\n3\n7\n");
});

test("compatibility mode calls the current Math.sqrt implementation", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function pack(x: number) { return {point: {x}}; }
    export function lengthOf(p: ReturnType<typeof pack>) { return Math.sqrt(p.point.x); }
    export function run(x: number) {
      Math.sqrt = n => n + 4;
      return lengthOf(pack(x));
    }
  `, "--module", "run", ["--explain", "--no-inline", "--compat"]);
  assert.doesNotMatch(diagnostics, /aggregate-call=lengthOf/);
  const result = run("[9]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "13\n");
});

test("flat transforms compose across calls and preserve both conditional arms", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function make(x: number) { return {x, y: x + 1}; }
    export function step(p: ReturnType<typeof make>) {
      return {x: p.x < 0 ? 0 - p.y : p.y * 2, y: p.x + 3};
    }
    export function take(p: ReturnType<typeof step>) { return p.x; }
    export function run(x: number) { return take(step(make(x))); }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /aggregate-call=step inputs=DD outputs=DD/);
  assert.match(diagnostics, /aggregate-call=take inputs=T outputs=T/);
  const result = run("[-4]", "[2]", '["1"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3\n6\n22\n");
});

test("a failed transform guard preserves getter evaluation and the untaken arm", t => {
  const { run } = compileFixture(t, `
    let reads = 0;
    export function choose(p: {x: number, y: number}) {
      return {v: p.x < 0 ? p.y : p.x, extra: p.x};
    }
    export function run(x: number) {
      const p = {x, get y() { ++reads; return 7; }};
      return choose(p).v + "," + reads;
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[3]", "[-2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3,0\n7,1\n");
});

test("mutation returns the original alias and later deopt sees the final stores", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function update(p: {x:number, y:number}) {
      const q = p;
      p.x += q.y;
      q.y *= p.x;
      ++q.x;
      return q;
    }
    export function run(x: number, y: number, z: number, scale: number) {
      const p = {x, y};
      const alias = p;
      const result = update(alias);
      const n = z + 1;
      const factor = scale - 1;
      return (p === result) + "," + alias.x + "," + result.y * factor + "," + n;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=2 function=update/);
  checkNativeCalls(run("[3,2,1,2]", '[4,3,"x",2]'), ["true,6,10,2", "true,8,21,x1"]);
  const result = run("[3,2,1,2]", '[4,3,"x","2"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true,6,10,2\ntrue,8,21,x1\n");
  checkExecution(result, ["native", invocation(3)]);
});

test("paths that converge on the same field resume the original ordered writes", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function make(x: number) { return {a: {x}, b: {x: x + 1}}; }
    export function change(p: ReturnType<typeof make>) {
      const left = p.a;
      left.x += 2;
      p.b.x *= left.x;
      return p.a.x + p.b.x;
    }
    export function run(x: number, share: boolean) {
      const p = make(x);
      if (share) p.b = p.a;
      const n = change(p);
      return n + "," + p.a.x + "," + p.b.x;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=2 function=change/);
  const result = run("[3,false]", "[3,true]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "25,5,20\n50,25,25\n");
  checkRetirement(result, 2);
});

for (const capture of [false, true]) {
  test(`an accessor observes earlier writes (captured receiver: ${capture})`, t => {
    const { diagnostics, run } = compileFixture(t, `
      export function change(p: {x:number, y:number}) {
        p.x += 1;
        p.y += p.x;
      }
      export function run(x: number, accessor: boolean) {
        const p = {x, y: 1};
        let seen = 0;
        if (accessor) Object.defineProperty(p, "y", {
          get(this: {x:number}) { ++seen; return ${capture ? "p" : "this"}.x; }, set(value) { seen += value; }
        });
        const result = change(p);
        return p.x + "," + seen + "," + result;
      }
    `, "--module", "run", ["--explain", "--no-inline"]);
    if (!capture) assert.match(diagnostics, /writebacks=2 function=change/);
    const result = run("[3,false]", "[3,true]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "4,0,undefined\n4,9,undefined\n");
  });
}

test("failed number checks preserve changes before a throwing conversion", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function change(p: {x:number, y:number}) {
      p.x++;
      p.y *= p.x;
    }
    export function run(x: number) {
      const p = {x, y: 2};
      if (x < 0) p.y = {valueOf() { throw 7; }} as unknown as number;
      try { change(p); } catch (e) { return p.x + "," + e; }
      return p.x + "," + p.y;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=2 function=change/);
  const result = run("[2]", "[-3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3,6\n-2,7\n");
});

test("frozen receivers keep strict assignment errors and no partial private stores", t => {
  const { diagnostics, run } = compileFixture(t, `
    export function update(p: {x:number, y:number}) { p.x++; p.y += p.x; }
    export function run(x: number) {
      const p = {x, y: 1};
      if (x < 0) Object.freeze(p);
      else if (x === 0) Object.defineProperty(p, "y", { writable: false });
      try { update(p); } catch (e) { return (e instanceof TypeError) + "," + p.x + "," + p.y; }
      return p.x + "," + p.y;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=2 function=update/);
  for (const [input, expected] of [["[-2]", "true,-2,1"], ["[0]", "true,1,1"]]) {
    const result = run("[3]", input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "4,5\n" + expected + "\n");
  }
});

test("published aliases survive collection and preserve signed zero after writeback", t => {
  const { image, diagnostics } = compileFixture(t, `
    export function make(x: number) { return {x, y: x + 1}; }
    let previous: ReturnType<typeof make> | undefined;
    export function update(p: ReturnType<typeof make>) { p.x *= 0; return p; }
    export function run(x: number) {
      const p = make(x);
      const old = previous;
      previous = p;
      const result = update(p);
      return (result === previous) + "," + (1 / p.x) + "," + (old && 1 / old.x);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=1 function=update/);
  enableGcForImage(image);
  assert.equal(execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(-4));
    gc();
    print(app.run(2));
  `, "--", image], { env: frozenEnv, encoding: "utf8" }), "true,-Infinity,undefined\ntrue,Infinity,-Infinity\n");
});

test("field versions preserve earlier snapshots and share repeated arithmetic", t => {
  const updates = Array(30).fill("p.x += p.x;").join("\n");
  const { run, diagnostics } = compileFixture(t, `
    export function change(p: {x:number, y:number}) {
      const was = p.x;
      ${updates}
      p.y = was + p.y;
      return was;
    }
    export function run(x: number) {
      const p = {x, y: 1};
      const value = change(p);
      return [value, p.x, p.y].join(",");
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /writebacks=2 function=change/);
  const result = run("[3]", "[0.5]");
  assert.equal(result.stdout, "3,3221225472,4\n0.5,536870912,1.5\n", result.stderr);
});

test("conditional publication preserves aliases across both joins and forced GC", t => {
  const { image, diagnostics } = compileFixture(t, `
    type Point = { x: number, tag: string };
    export function run(x: number, first: boolean, second: boolean, send: (p: Point) => void) {
      const p = { x, tag: "initial" };
      const alias = p;
      p.x += 1;
      if (first) send(p);
      alias.x += 2;
      if (second) send(alias);
      return p.x + "," + alias.tag;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.equal(diagnostics.match(/materialize-before-call=/g)?.length, 2, diagnostics);
  enableGcForImage(image);
  const output = execFileSync(host, [...flags, "--expose-gc", "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    const history = new Set();
    for (const mask of [0, 1, 2, 3, 3]) {
      let saved, calls = 0;
      const result = app.run(4, !!(mask & 1), !!(mask & 2), p => {
        if (saved && saved !== p || !saved && history.has(p)) throw Error("wrong identity");
        history.add(p);
        saved = p;
        gc();
        p.x *= 2;
        p.tag = "call" + ++calls;
      });
      print(result, calls, saved?.x, Turbolight.isOptimized(app.run));
    }
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "7,initial 0 undefined true\n12,call1 1 12 true\n14,call1 1 14 true\n" +
    "24,call2 2 24 true\n24,call2 2 24 true\n");
});

test("separate native borrowers and their owner deopt together without replay", t => {
  const { image, run, diagnostics } = compileFixture(t, `
    type P = {x:number};
    let count = 0;
    let saved: P | undefined;
    export function leaf(p: P, n: number) {
      saved = p;
      count++;
      const delta = n * 2;
      p.x += delta;
      return p;
    }
    export function relay(p: P, n: number) {
      const r = leaf(p, n);
      count++;
      return r;
    }
    export function run(n: number, publish: boolean) {
      const p = {x: 4};
      const alias = p;
      if (publish) relay(p, n);
      return count + "," + alias.x + "," + (saved === alias);
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /materialize-before-call=/);
  const result = run("[2,true]", '["3",true]', "[4,true]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2,8,true\n4,10,true\n6,12,true\n");
  checkRecovery(parseTrace(result.stderr, 3), {
    attached: [true, false, false],
    execution: ["native", { kind: "deopt-lazy", recovery: "v8" }, "ignition"],
    helpers: [[], [{ name: "leaf", input: 1, recovery: "coordinated" },
                   { name: "relay", kind: "deopt-lazy" }], []],
  });
  const output = execFileSync(host, [...flags, "-e", `
    const a = Turbolight.loadImage(arguments[0]);
    for (const n of [2, "3", 4]) print(a.run(n, true),
      ...[a.run, a.relay, a.leaf].map(f => Turbolight.isOptimized(f)));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "2,8,true true true true\n4,10,true false false false\n6,12,true false false false\n");
});

test("a guard after publication resumes with the published identity", t => {
  const { diagnostics, run } = compileFixture(t, `
    type P = {x:number};
    let first: P | undefined;
    let log = "";
    export function send(p: P) {
      log += first === p ? "same" : "new";
      first = p;
      p.x += 1;
    }
    export function run(n: number, publish: boolean) {
      const p = {x: 5};
      const alias = p;
      if (publish) send(p);
      const delta = n * 2;
      if (publish) send(alias);
      return log + "," + (p.x + delta);
    }
  `, "--module", "run", ["--no-inline", "--explain"]);
  assert.match(diagnostics, /materialize-before-call=/);
  for (const [arg, expected] of [['["3",true]', "newsame,13"], ['["3",false]', ",11"]]) {
    const result = run(arg);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected + "\n");
    checkExecution(result, [invocation(0)]);
  }
});

for (const [operand, input, expected] of [
  ["n", 1, "1,true,10\n2,true,12\n"],
  ["(n + 1)", -1, "1,true,66\n2,true,14\n"],
]) {
  test(`an exception after coordinated deopt of ${operand} reaches the original catch once`, t => {
    const { run } = compileFixture(t, `
      type P = {x:number};
      let count = 0;
      export function fail(p: P, n: number) {
        count++;
        p.x += ${operand} * 2;
        throw p;
      }
      export function relay(p: P, n: number) { fail(p, n); }
      export function run(n: number) {
        const p = {x: 4};
        try { relay(p, n); } catch (e) { return count + "," + (p === e) + "," + p.x; }
        return "unreachable";
      }
    `, "--module", "run", ["--no-inline"]);
    const result = run('["3"]', "[4]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    checkRecovery(parseTrace(result.stderr, 2), {
      attached: [false, false], execution: [{ kind: "deopt-lazy", recovery: "v8" }, "ignition"],
      helpers: [[{ name: "fail", input, recovery: "coordinated" }], []],
    });
  });
}

test("zero, one or two publications allocate zero, one or one young objects", t => {
  const { run } = compileFixture(t, `
    type P = {x:number, y:number};
    let old: P | undefined;
    export function send(p:P) { old = p; }
    export function run(n:number, a:boolean, b:boolean) {
      let total = 0;
      for (let i = 0; i < n; ++i) {
        const p = {x:i, y:2};
        const alias = p;
        if (a) send(alias);
        if (b) send(p);
        total += alias.y;
      }
      return total;
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[1000,false,false]", "[1000,true,false]", "[1000,false,true]",
                     "[1000,true,true]", "[100000,false,false]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2000\n2000\n2000\n2000\n200000\n");
  checkNative(result, 5);
  // One x64 object with compressed pointers has a 12-byte header and two slots.
  const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => m[1]);
  assert.deepEqual(bytes, ["0", "20000", "20000", "20000", "0"]);
});

test("deferred separate results preserve the current double fields at publication", t => {
  const { diagnostics, run } = compileFixture(t, `
    type P = {x:number, y:number};
    let saved: P | undefined;
    export function make(x:number) { return {x, y:x + 0.5}; }
    export function send(p:P) {
      if (saved && saved !== p) throw Error("duplicate");
      saved = p;
      p.x += p.y;
    }
    export function run(x:number, yes:boolean) {
      saved = undefined;
      const p = make(x);
      const q = p;
      q.x += 1;
      if (yes) send(p);
      if (yes) send(q);
      return p.x;
    }
  `, "--module", "run", ["--explain", "--no-inline"]);
  assert.match(diagnostics, /unboxed-call=make/);
  assert.equal(diagnostics.match(/materialize-before-call=/g)?.length, 2, diagnostics);
  const result = run("[2,false]", "[3,true]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3\n11\n");
});

test("a scalar-only guard failure leaves the unrelated native caller installed", t => {
  const { run } = compileFixture(t, `
    let calls = 0;
    export function leaf(x:number) { ++calls; return x * 2; }
    export function run(x:number) { return leaf(x); }
  `, "--module", "run", ["--no-inline"]);
  const result = run('["4"]', "[3]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "8\n6\n");
  checkExecution(result, ["native", "native"], [[{ name: "leaf", ...invocation(0) }], []]);
});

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
  checkNative(result, 2);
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
    checkExecution(result, ["native", "native", invocation(2), "native"]);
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

test("nullable recursive object shapes share maps across functions and deopt on shape mismatch", t => {
  const source = `
    interface Tree { value: number; left: Tree | null; right: Tree | null; }
    export function build(depth: number, value: number): Tree {
      if (depth === 0) return { value, left: null, right: null };
      return { value, left: build(depth - 1, value + 1), right: build(depth - 1, value + 2) };
    }
    export function sum(tree: Tree | null): number {
      if (tree === null) return 0;
      return tree.value + sum(tree.left) + sum(tree.right);
    }
    export function run(depth: number, delta: number) {
      if (depth < 0) {
        const reordered = { left: null, right: null, value: delta } as unknown as Tree;
        return sum(reordered);
      }
      return sum(build(depth, delta));
    }
  `;
  // Exercise the managed map guard even when the private layout can
  // canonicalize the reordered fields without exposing their key order.
  const { run } = compileFixture(t, source, "--module", "run",
    ["--no-inline", "--no-unboxed-calls"]);
  const result = run("[4,1.5]", "[3,2.5]", "[-1,7.5]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 3);
  const buildRef = (d, v) => d === 0 ? { value: v, left: null, right: null }
    : { value: v, left: buildRef(d - 1, v + 1), right: buildRef(d - 1, v + 2) };
  const sumRef = n => n === null ? 0 : n.value + sumRef(n.left) + sumRef(n.right);
  assert.equal(result.stdout, `${sumRef(buildRef(4, 1.5))}\n${sumRef(buildRef(3, 2.5))}\n7.5\n`);
  const closed = compileFixture(t, source, "--module", "run", ["--no-inline", "--explain"]);
  assert.match(closed.diagnostics, /closed-call=run/);
  const reordered = closed.run("[4,1.5]", "[3,2.5]", "[-1,7.5]");
  assert.equal(reordered.status, 0, reordered.stderr);
  assert.equal(reordered.stdout, result.stdout);
  checkNative(reordered, 3);
});

test("frozen Map and Set method folding stays native and deopts on subclass or custom property", t => {
  const { run } = compileFixture(t, `
    export function sumMap(m: Map<number, number>, n: number): number {
      let total = 0;
      for (let i = 0; i < n; ++i) {
        if (m.has(i)) total += m.get(i)!;
      }
      return total;
    }
    export function run(n: number, delta: number, override: boolean) {
      const lookup = new Map<number, number>();
      const seen = new Set<number>();
      for (let i = 0; i < n; ++i) {
        lookup.set(i, i * delta);
        seen.add(i);
      }
      if (override) {
        Object.defineProperty(lookup, "get", { value: () => 100 });
        return sumMap(lookup, n);
      }
      let total = sumMap(lookup, n);
      for (let i = 0; i < n; ++i) {
        if (seen.has(i)) {
          seen.delete(i);
          lookup.delete(i);
        }
      }
      return total + lookup.size + seen.size;
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[16,0.5,false]", "[8,1.5,false]", "[3,1,true]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 3);
  assert.equal(result.stdout, "60\n42\n300\n");
});

test("fast JS Array ops and array literals stay native and handle transitions and deopt", t => {
  const { run } = compileFixture(t, `
    export function sumNums(a: number[]): number {
      let total = 0;
      for (let i = 0; i < a.length; ++i) total += a[i];
      return total;
    }
    export function run(n: number, delta: number) {
      const a: number[] = [];
      for (let i = 0; i < n; ++i) a.push(i * delta);
      const popped = a.pop() ?? 0;
      const smi: number[] = [1, 2, 3];
      const dbl: number[] = [1.5, 2.5];
      const tags: string[] = ["x", "y"];
      const nested = [[1, 2], [3, 4]];
      smi[0] += 10;
      tags[1] = "z";
      return sumNums(a) + sumNums(smi) + sumNums(dbl) + popped + tags.length + nested[1][0];
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[5,1]", "[4,0.5]");
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 2);
  // n=5, delta=1: a=[0,1,2,3], popped=4, smi=[11,2,3]=16, dbl=4, tags.length=2, nested[1][0]=3 -> 6+16+4+4+2+3=35
  // n=4, delta=0.5: a=[0,0.5,1], popped=1.5, smi=16, dbl=4, tags.length=2, nested[1][0]=3 -> 1.5+16+4+1.5+2+3=28
  assert.equal(result.stdout, "35\n28\n");
});

test("polymorphic unions and string operations stay native and deopt cleanly on guard failure", t => {
  const { run } = compileFixture(t, `
    interface Circle { kind: string; radius: number; }
    interface Rect { kind: string; width: number; height: number; }
    type Shape = Circle | Rect;
    export function makeCircle(r: number): Circle { return { kind: "c", radius: r }; }
    export function makeRect(w: number, h: number): Rect { return { kind: "r", width: w, height: h }; }
    export function describe(s: Shape, prefix: string): number {
      const label = prefix + s.kind;
      let score = label.length + label.charCodeAt(0);
      if (label === "ac") score += 100;
      if (label < "b") score += 10;
      if (label[1] === "r") score += 5;
      return score;
    }
    export function run(kind: string, prefix: string) {
      if (kind === "other") {
        const extra = { kind: "x", extra: 1 } as unknown as Shape;
        return describe(extra, prefix);
      }
      const shape: Shape = kind === "c" ? makeCircle(3) : makeRect(4, 5);
      return describe(shape, prefix);
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run('["c","a"]', '["r","a"]', '["other","a"]');
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 3);
  // "ac": len=2, charCodeAt(0)=97, ==="ac" (+100), <"b" (+10) -> 209
  // "ar": len=2, charCodeAt(0)=97, <"b" (+10), [1]==="r" (+5) -> 114
  // "ax": len=2, charCodeAt(0)=97, <"b" (+10) -> 109
  assert.equal(result.stdout, "209\n114\n109\n");
});

test("large discriminated unions (up to 64 shared-offset shapes) stay native and deopt on unknown shape", t => {
  const { run } = compileFixture(t, `
    interface N0 { kind: 0; a: number; }
    interface N1 { kind: 1; b: number; }
    interface N2 { kind: 2; c: number; }
    interface N3 { kind: 3; d: number; }
    interface N4 { kind: 4; e: number; }
    interface N5 { kind: 5; f: number; }
    interface N6 { kind: 6; g: number; }
    interface N7 { kind: 7; h: number; }
    interface N8 { kind: 8; i: number; }
    interface N9 { kind: 9; j: number; }
    interface N10 { kind: 10; k: number; }
    interface N11 { kind: 11; l: number; }
    type Node = N0 | N1 | N2 | N3 | N4 | N5 | N6 | N7 | N8 | N9 | N10 | N11;
    export function evalNode(n: Node): number {
      switch (n.kind) {
        case 0: return n.a + 1;
        case 1: return n.b + 2;
        case 2: return n.c + 3;
        case 3: return n.d + 4;
        case 4: return n.e + 5;
        case 5: return n.f + 6;
        case 6: return n.g + 7;
        case 7: return n.h + 8;
        case 8: return n.i + 9;
        case 9: return n.j + 10;
        case 10: return n.k + 11;
        case 11: return n.l + 12;
      }
    }
    export function run(mode: number) {
      if (mode < 0) {
        const bad = { kind: 0, extra: 1, a: 5 } as unknown as Node;
        return evalNode(bad);
      }
      const n0: N0 = { kind: 0, a: 1 }; const n1: N1 = { kind: 1, b: 2 };
      const n2: N2 = { kind: 2, c: 3 }; const n3: N3 = { kind: 3, d: 4 };
      const n4: N4 = { kind: 4, e: 5 }; const n5: N5 = { kind: 5, f: 6 };
      const n6: N6 = { kind: 6, g: 7 }; const n7: N7 = { kind: 7, h: 8 };
      const n8: N8 = { kind: 8, i: 9 }; const n9: N9 = { kind: 9, j: 10 };
      const n10: N10 = { kind: 10, k: 11 }; const n11: N11 = { kind: 11, l: 12 };
      const items: Node[] = [n0, n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11];
      let total = 0;
      for (let i = 0; i < items.length; ++i) total += evalNode(items[i]);
      return total;
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[1]", "[2]", "[-1]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 3);
  assert.equal(result.stdout, "156\n156\n6\n");
});

test("anonymous structural object types specialize across reordered literals and mixed unions", t => {
  const { run } = compileFixture(t, `
    export function sum(p: { x: number; y: number }): number { return p.x + p.y; }
    export function check(v: string | null | undefined | { success: boolean; code: number }): number {
      if (v == null || typeof v === "string") return 0;
      return v.success ? v.code : 1;
    }
    export function run(mode: number) {
      const a = { x: 1.5, y: 2.5 };
      const b = { y: 3.5, x: 4.5 };
      if (mode > 1) {
        const obj = { success: true, code: 10 };
        return sum(a) + sum(b) + check(obj);
      }
      const res = mode === 0 ? null : "hi";
      return sum(a) + sum(b) + check(res);
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[0]", "[1]", "[2]");
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 3);
  assert.equal(result.stdout, "12\n12\n22\n");
});

test("expanded frozen Math, String, Array, Number, and TypedArray.length builtins stay native", t => {
  const { run } = compileFixture(t, `
    export function run(s: string, x: number) {
      const a: number[] = [1, 2, 3, 4];
      const ta = new Float64Array(4);
      const sub = s.slice(1, 4);
      const has = s.startsWith("h") && s.endsWith("o") && s.includes("ell");
      const m = Math.min(Math.max(x, 1), 10) + Math.imul(3, 4) + Math.clz32(1);
      const ok = Number.isFinite(m) && Number.isInteger(m) && !Number.isNaN(m);
      const idx = a.indexOf(3) + (a.includes(4) ? 1 : 0) + (a.at(-1) ?? 0);
      return m + ta.length + sub.indexOf("ll") + idx + (has ? 10 : 0) + (ok ? 100 : 0);
    }
  `, "--module", "run");
  const result = run('["hello",5]', '["hello",20]');
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 2);
  // x=5: m=5+12+31=48, ta.length=4, sub="ell" indexOf("ll")=1, idx=2+1+4=7, has=10, ok=100 -> 170
  // x=20: m=10+12+31=53, ... -> 175
  assert.equal(result.stdout, "170\n175\n");
});

test("generic for..of performs one iterator lookup and preserves throws and close", t => {
  const source = `
    export function run(mode: number) {
      let log = "";
      const iterable = {
        get [Symbol.iterator]() {
          log += "g";
          if (mode === 1) throw new RangeError();
          return function() {
            log += "i";
            let n = 0;
            return {
              next() { log += "n"; return { done: n >= 2, value: ++n }; },
              return() { log += "r"; return { done: true, value: 0 }; }
            };
          };
        }
      };
      try {
        for (const x of iterable) {
          log += x;
          if (mode === 2) break;
        }
      } catch (e) { log += (e as Error).name; }
      return log;
    }
  `;
  for (const flags of [[], ["--compat"]]) {
    const { run } = compileFixture(t, source, "--module", "run", flags);
    const result = run("[0]", "[1]", "[2]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "gin1n2n\ngRangeError\ngin1r\n");
    checkNative(result, 3);
  }
});

test("for..of on fast arrays and for..in on objects stay native and handle deopt cleanly", t => {
  const { run } = compileFixture(t, `
    export function sumOf(a: number[]): number {
      let total = 0;
      for (const x of a) total += x;
      return total;
    }
    export function countKeys(obj: { a: number; b: number }): number {
      let n = 0;
      for (const k in obj) n += k.length;
      return n;
    }
    export function run(mode: number) {
      const nums: number[] = [1.5, 2.5, 3.5];
      const obj = { a: 1, b: 2 };
      if (mode < 0) {
        const s = new Set<number>([10, 20]) as unknown as number[];
        return sumOf(s);
      }
      return sumOf(nums) + countKeys(obj);
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[1]", "[2]", "[-1]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 3);
  assert.equal(result.stdout, "9.5\n9.5\n30\n");
});

test("class calls observe prototype replacement and deopt on an instance shape change", t => {
  const { run } = compileFixture(t, `
    export class Vec2 {
      constructor(public x: number, public y: number) {}
      dot(other: Vec2): number {
        return this.x * other.x + this.y * other.y;
      }
    }
    export function run(n: number, mode: number) {
      const a = new Vec2(1.5, 2.5);
      const b = new Vec2(3.5, 4.5);
      if (mode === 1) {
        Vec2.prototype.dot = function () { return 999; };
      } else if (mode === 2) {
        (a as unknown as { extra: number }).extra = 1;
      }
      let total = 0;
      for (let i = 0; i < n; ++i) {
        total += a.x + b.y + a.dot(b);
      }
      return total;
    }
  `, "--module", "run");
  // Distinguish the changed method from the subsequent own-property store.
  checkNativeCalls(run("[10,0]", "[20,0]", "[1,1]", "[1,0]"), ["225", "450", "1005", "1005"]);
  const shape = run("[1,2]", "[1,0]");
  assert.equal(shape.status, 0, shape.stderr);
  assert.equal(shape.stdout, "22.5\n22.5\n");
  checkRetirement(shape, 1, 2);
  const result = run("[1,1]", "[1,2]", "[1,0]");
  assert.equal(result.status, 0, result.stderr);
  checkRetirement(result, 2, 3);
  assert.equal(result.stdout, "1005\n1005\n1005\n");
});

test("interprocedural callback specialization handles monomorphic guards and multi-target monomorphization", t => {
  const { run } = compileFixture(t, `
    export function double(x: number): number { return x * 2; }
    export function square(x: number): number { return x * x; }
    export function applyOne(x: number, cb: (v: number) => number): number {
      return cb(x) + 1;
    }
    export function transform(arr: number[], cb: (v: number) => number): number {
      let total = 0;
      for (let i = 0; i < arr.length; ++i) total += cb(arr[i]);
      return total;
    }
    export function run(n: number) {
      const vals: number[] = [];
      for (let i = 1; i <= n; ++i) vals.push(i);
      return applyOne(n, double) + transform(vals, double) + transform(vals, square);
    }
  `, "--module", "run", ["--no-inline"]);
  const result = run("[4]", "[5]");
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 2);
  // n=4: applyOne=9, double(1..4)=20, square(1..4)=30 -> 59
  // n=5: applyOne=11, double(1..5)=30, square(1..5)=55 -> 96
  assert.equal(result.stdout, "59\n96\n");
});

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
  checkNative(result, 4);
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
  checkNative(result, 2);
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
  checkNative(result, 2);
  // crossHelper=(1+2+4)*2=14, literalChain=(1+3+5)*2=18, holeyChain=11+21=32
  // scale=1: indirectValues=(2+3)*10=50 -> 14+18+50+32 = 114
  // scale=2: indirectValues=(2+4+6)*10=120 -> 14+18+120+32 = 184
  assert.equal(result.stdout, "114\n184\n");
});

test("deferred shape hints and recursive Phi map propagation stay native across joins and loops", t => {
  const { run } = compileFixture(t, `
    interface Box { x: number; tag: string; }
    export function makeBox(x: number, tag: string): Box {
      return { x, tag };
    }
    export function run(cond: number, n: number) {
      const p = cond > 0 ? makeBox(1.5, "a") : makeBox(2.5, "b");
      let cur = p;
      if (cond > 1) cur = makeBox(3.5, "c");
      for (let i = 0; i < n; ++i) {
        if (i === 1) cur = makeBox(cur.x + 1, "d");
      }
      return p.x + cur.x;
    }
  `, "--module", "run");
  const result = run("[0,0]", "[1,2]", "[2,2]");
  assert.equal(result.status, 0, result.stderr);
  checkNative(result, 3);
  // [0,0]: p.x=2.5, cur.x=2.5 -> 5
  // [1,2]: p.x=1.5, cur.x=2.5 -> 4
  // [2,2]: p.x=1.5, cur.x=4.5 -> 6
  assert.equal(result.stdout, "5\n4\n6\n");
});

test("closed recursive calls store doubles inline and recover on overflow", t => {
  const source = fs.readFileSync(path.join(root, "benchmarks/trees/fixture.ts"), "utf8");
  const { diagnostics, run, image } = compileFixture(t, source, "--module", "run", ["--explain"]);
  assert.match(diagnostics, /closed-call=run functions=3 record-bytes=16/);
  assert.match(diagnostics, /region-fallback=entry function=run at=0/);
  const result = run("[8,0.01]", "[14,0.01]", "[15,0.01]", "[8,1]", '[1,"x"]', "[8,0.01]");
  assert.match(result.stderr, /^inlinees=0$/m);
  checkNativeCalls(result,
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
    checkNativeCalls(mixed, expected);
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
  const output = execFileSync(host, [...flags, "-e", `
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
  const output = execFileSync(host, [...flags, "-e", `
    const app = Turbolight.loadImage(arguments[0]);
    print(app.run(0));
    try { app.run(1); } catch (e) { print(e instanceof TypeError); }
    print(app.run(0));
  `, "--", image], { env: frozenEnv, encoding: "utf8" });
  assert.equal(output, "2.5\ntrue\n2.5\n");
});
