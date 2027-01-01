import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cacheFlags, nativeFlags } from "./flags.ts";
import { encodeImage } from "./image.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import {
  checkEntryExecution, checkNativeEntry, checkRetirement, compileFixture,
  enableGcForImage, frozenEnv, host, root,
} from "./test-support.mjs";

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
  execFileSync(process.execPath, [path.join(import.meta.dirname, "compile.mjs"), input,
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
  run([...cacheFlags, "--expose-gc", "-e",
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
  assert.equal(run([...cacheFlags, "-e", exercise, "--", image]), expected);
  assert.equal(run([...cacheFlags, "-e", `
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
  checkEntryExecution(trace, ["native", invocation(0), "native"]);

  const bytes = fs.readFileSync(image);
  fs.writeFileSync(image, gcImage);
  assert.equal(run([...cacheFlags, "--expose-gc", "-e", `
    const f = Turbolight.loadImage(arguments[0]);
    gc();
    f.run(3, 0.01);
    print(Turbolight.isOptimized(f.run));
    f.outer.extra = 2;
    gc();
    print(f.run(10, 0.01), Turbolight.isOptimized(f.run));
  `, "--", image]).trim(), "true\n10.269018698030777 false");

  function reject(data, pattern, options = cacheFlags) {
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
    const result = spawnSync(host, [...cacheFlags, "-e", "Turbolight.cacheModule(arguments[0])",
      "--", source], { encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, error);
  }
});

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
  const tiers = execFileSync(host, [...cacheFlags, "-e", `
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
  const duplicate = spawnSync(host, [...nativeFlags,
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

test("inlined BigInt literals resolve in the defining helper's pool", t => {
  const { run } = compileFixture(t, `
    export function offset(n: bigint) { return n + 123456789012345678901234567890n }
    export function run(text: string) { return String(offset(BigInt(text)) + 11n) }
  `, "--module", "run");
  const result = run('["-11"]', '["1"]');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=1\b/);
  assert.equal(result.stdout, "123456789012345678901234567890\n123456789012345678901234567902\n");
  checkNativeEntry(result, 2);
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
  const tiers = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  checkEntryExecution(result, ["native", invocation(0), "native"]);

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
  checkNativeEntry(result, 1);
});

test("Array.isArray handles arrays and lookalikes in native code", t => {
  const { run, diagnostics } = compileFixture(t,
    "export function run(x: unknown) { return Array.isArray(x); }",
    "--module", "run", ["--explain"]);
  assert.match(diagnostics, /frozen-call=Array\.isArray/);
  const result = run("[[]]", '[{"length":1}]', "[null]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true\nfalse\nfalse\n");
  checkNativeEntry(result, 3);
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
