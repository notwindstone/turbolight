import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import { compileFixture, root } from "./test-support.mjs";

const runtime = path.join(root, "v8/out/x64.release/runtime");

function relocateRuntime(dir) {
  for (const name of ["tlrun", "snapshot_blob.bin", "snapshot_frozen.bin", "icudtl.dat"]) {
    fs.copyFileSync(path.join(runtime, "dist", name), path.join(dir, name));
  }
  return (...args) => spawnSync(path.join(dir, "tlrun"), args, {
    cwd: dir, env: {}, encoding: "utf8",
  });
}

for (const [profile, traceProfile, flags, selected, other] of [
  ["frozen", "default", [], "snapshot_frozen.bin", "snapshot_blob.bin"],
  ["compat", "compat", ["--compat"], "snapshot_blob.bin", "snapshot_frozen.bin"],
]) {
  test(`runner requires a matching snapshot before evaluating the image (${profile})`, t => {
    const { image } = compileFixture(t, `
      const frozen = Object.isFrozen(Array.prototype);
      if (frozen !== ${profile === "frozen"}) throw Error("ran under wrong profile");
      export function run() { return frozen; }
    `, "--module", "run", flags);
    const dir = path.dirname(image);
    const run = relocateRuntime(dir);
    const matched = run("--trace", image, "[]");
    assert.equal(matched.status, 0, matched.stderr);
    assert.equal(matched.stdout, profile === "frozen" ? "true\n" : "false\n");
    checkRecovery(parseTrace(matched.stderr, 1, traceProfile),
      { nativePrefix: 1, execution: "native", helpers: [[]] });

    // Leave the other profile's blob available to catch accidental fallback.
    const snapshot = path.join(dir, selected);
    fs.unlinkSync(snapshot);
    const missing = run(image);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing Turbolight snapshot/);
    assert.ok(missing.stderr.includes(selected), missing.stderr);
    fs.copyFileSync(path.join(dir, other), snapshot);
    const swapped = run(image);
    assert.equal(swapped.status, 1);
    assert.match(swapped.stderr, /snapshot intrinsics profile mismatch/);
    assert.doesNotMatch(swapped.stderr, /ran under wrong profile/);
  });

  test(`runner preserves UTF-8 bytes in results and exceptions (${profile})`, t => {
    const { image } = compileFixture(t, `
      let conversions = 0;
      export function run(value: string, mode?: string, amount?: number) {
        if (mode === "scale") return value + amount! * 2;
        if (mode === "throw") throw value;
        if (mode === "reject") return Promise.reject(value);
        if (mode === "convert") return { toString() {
          ++conversions;
          if (!value) throw "empty\\0#" + conversions;
          return value + conversions;
        }};
        return value;
      }
    `, "--module", "run", flags, "output.ts");
    const run = (calls, { trace = false, ...options } = {}) => spawnSync(path.join(runtime, "dist/tlrun"),
      [...(trace ? ["--trace"] : []), image, ...calls.map(args => JSON.stringify(args))], options);

    // Compare bytes directly. The differential observer escapes zeros in JSON.
    const values = ["", "\0", "a\0b", "\0é\n🪴\0", "\ud800"];
    const calls = [...values.map(value => [value]), ["c\0x", "convert"], ["d", "convert"]];
    const result = run(calls);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual(result.stdout, Buffer.from([...values, "c\0x1", "d2", ""].join("\n")));
    const traced = run([["a\0b", "scale", "4"], ["c\0d", "scale", 5]], { trace: true });
    assert.equal(traced.status, 0, traced.stderr.toString());
    assert.deepEqual(traced.stdout, Buffer.from("a\0b8\nc\0d10\n"));
    checkRecovery(parseTrace(traced.stderr.toString(), 2, traceProfile),
      { nativePrefix: 2, execution: [invocation(2), "native"] });
    for (const mode of ["throw", "reject", "convert"]) {
      const failure = run([["ok"], [mode === "convert" ? "" : "bad\0é", mode], ["unreached"]]);
      assert.equal(failure.status, 1);
      assert.deepEqual(failure.stdout, Buffer.from("ok\n"));
      assert.deepEqual(failure.stderr, Buffer.from(mode === "convert" ? "empty\0#1\n" : "bad\0é\n"));
    }

    const full = fs.openSync("/dev/full", "w");
    t.after(() => fs.closeSync(full));
    for (const value of ["buffered", "x".repeat(16384)]) {
      const failure = run([[value]], { stdio: ["ignore", full, "pipe"] });
      assert.equal(failure.status, 1);
      assert.match(failure.stderr.toString(), /stdout/);
    }
  });
}

test("runtime link excludes compiler implementations and the d8 shell", () => {
  const inputs = fs.readFileSync(path.join(runtime, "tlrun.rsp"), "utf8").split(" ");
  assert.ok(inputs.includes("runtime/image.o"));
  assert.ok(inputs.includes("runtime/loader.o"));
  const host = fs.readFileSync(path.join(runtime, "tlcompile.rsp"), "utf8").split(" ");
  assert.ok(host.includes("obj/v8_compiler/turbolight-binding.o"));
  assert.ok(host.includes("runtime/host-turbolight-emit.o"));
  for (const input of inputs) {
    assert.doesNotMatch(input, /^obj\/(?:d8|v8_compiler)\//);
    assert.doesNotMatch(input, /\/(?:optimizing-compile-dispatcher|tiering-manager|maglev|maglev-compiler|baseline-compiler|liftoff-compiler|regexp-macro-assembler-x64)\.o$/);
  }
  const linkMap = fs.readFileSync(path.join(runtime, "tlrun.map"), "utf8");
  assert.ok(linkMap.includes("TurbolightAot::Install"));
  const forbidden = [
    "TurbolightBindings::", "TurbolightHints::", "PipelineImpl::",
    "MaglevGraphBuilder::", "BaselineCompiler::GenerateCode",
    "TieringManager::MaybeOptimizeFrame", "LiftoffCompiler::",
    "RegExpMacroAssemblerX64::GetCode", "Shell::ExecuteSource",
  ];
  for (const name of forbidden) assert.ok(!linkMap.includes(name), name);
});

test("relocated runtime handles dynamic JS, an input miss and sustained native re-entry", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "fixture.ts");
  const source = fs.readFileSync(path.join(root, "benchmarks/milestone1/fixture.ts"), "utf8");
  // Exercise dynamic bytecode generation in the factory, prior to installation.
  fs.writeFileSync(file, source.replace("outer.value = initial;", `
    const add = Function("a", "b", "return a + b");
    const pattern = /^t[a-z]+$/;
    for (let i = 0; i < 5000; ++i) {
      if (!pattern.test("turbolight") || add(i, 1) !== i + 1) throw Error("dynamic JS");
    }
    outer.value = eval("add(initial, 0.25)");
  `));
  const image = path.join(dir, "app.tli");
  const build = path.join(dir, "build");
  execFileSync(process.execPath, [path.join(import.meta.dirname, "compile.mjs"),
    file, "makeMilestoneFixture", "run", "[1]", build]);
  const calls = ["[1000,0.01]", '["5",0.01]', "[100000,0.25]", "[10,0.25]"];
  const expected = execFileSync(path.join(root, "v8/out/x64.release/d8"), [
    "--jitless", "--module", path.join(build, "load.mjs"), "-e",
    "const f = app.makeMilestoneFixture(1); for (const a of arguments) print(f.run(...JSON.parse(a)));",
    "--", ...calls,
  ], { encoding: "utf8" });
  fs.renameSync(path.join(build, "app.tli"), image);
  fs.rmSync(build, { recursive: true });
  fs.unlinkSync(file);
  const run = relocateRuntime(dir);
  const result = run("--trace", "app.tli", ...calls);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, expected);
  assert.match(result.stderr, /load_us=\d+ native=1/);
  assert.equal(result.stderr.match(/array_buffer_before=\d+ array_buffer_after=\d+/g)?.length, calls.length);
  const trace = parseTrace(result.stderr, calls.length, "default");
  checkRecovery(trace, { nativePrefix: calls.length,
    execution: ["native", invocation(0), "native", "native"] });
  const timed = run("--timing", "app.tli", ...calls);
  assert.equal(timed.status, 0, timed.stderr);
  assert.equal(timed.stdout, result.stdout);
  assert.doesNotMatch(timed.stderr, /^(deopt|call)=/m);
  assert.equal(timed.stderr.match(/^call_ns=/gm).length, calls.length);
  assert.throws(() => parseTrace(timed.stderr, calls.length), /Invalid trace/);
  const badArgs = run("app.tli", "{}");
  assert.equal(badArgs.status, 1);
  assert.match(badArgs.stderr, /JSON array/);
  assert.match(result.stderr, /intrinsics=frozen freeze_us=0\b/);
  fs.truncateSync(image, 128);
  const truncated = run("app.tli");
  assert.equal(truncated.status, 1);
  assert.match(truncated.stderr, /checksum mismatch/);
});
