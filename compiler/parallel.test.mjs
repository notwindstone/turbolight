import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildImage, parseCli } from "./compile.ts";
import { nativeFlags } from "./flags.ts";
import { parallelDriver, partition } from "./parallel.ts";
import { encodeSites } from "./sites.ts";
import { compileFixture, host, root } from "./test-support.mjs";

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("partition sizing accounts for small batches, a dominant caller and diagnostics", () => {
  const weights = Array(512).fill(1);
  assert.equal(partition(weights.slice(0, 255), 4, 1), "");
  assert.equal(partition(weights, 1, 1), "");
  assert.equal(partition(weights, 4, 1), "0123".repeat(128));
  weights[3] = 1024;
  assert.equal(partition(weights, 4, 1), "1110" + "1".repeat(508));
  const args = ["--jobs", "3", "m.ts", "--module", "run", "[]", "out"];
  assert.equal(parseCli(args, {}).jobs, 3);
  assert.equal(parseCli(args, { TURBOLIGHT_TRACE_HINTS: "1" }).jobs, 1);
  assert.equal(parseCli(args, { TURBOLIGHT_TRACE_HINTS: "0" }).jobs, 3);
  for (const flag of ["--diagnostics", "--explain"]) assert.equal(parseCli([flag, ...args]).jobs, 1);
  assert.throws(() => parseCli(["--jobs", "0", ...args.slice(2)]), /Expected --jobs/);
});

test("native selection masks validate the whole input and write only selected bodies", t => {
  const cwd = scratch(t);
  const source = "function foo() { return 1; } export { foo, foo as alias }; export function bar() { return 2; }";
  const sites = path.join(cwd, "source.sites");
  fs.writeFileSync(sites, encodeSites(source, []));
  function emit(mask, names = ["foo", "bar"], evaluate = false) {
    return spawnSync(host, [...nativeFlags, "-e",
      'Turbolight.cacheModule(arguments[0], "out", arguments[1] === "1", JSON.parse(arguments[2]), arguments[3])',
      "--", source, evaluate ? "1" : "0", JSON.stringify(names), mask],
    { cwd, env: { ...process.env, TURBOLIGHT_SITES_FILE: sites }, encoding: "utf8" });
  }
  for (const mask of ["0", "0000", "01a"]) {
    const failed = emit(mask);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout + failed.stderr, /Invalid Turbolight emission mask/);
  }
  assert.notEqual(emit("001", undefined, true).status, 0);
  const duplicate = emit("001", ["foo", "alias"]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stdout + duplicate.stderr, /Missing or duplicate closure/);
  const result = emit("001");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(fs.readdirSync(cwd).sort(), ["out.1", "source.sites"]);
});

test("partitioned entry and siblings preserve effects, recovery and image order", t => {
  const names = Array.from({ length: 255 }, (_, i) => "f" + i);
  const functions = names.map((name, i) => `export function ${name}(x: number) { return x * ${i}; }`);
  const source = `let calls = 0;
    ${functions.join("\n")}
    export function run(x:number) { return [++calls, f1(x), f254(x)].join("/"); }`;
  for (const flags of [[], ["--compat"]]) {
    const { run, ir } = compileFixture(t, source, "--module", ["run", ...names].join(","),
      ["--jobs", "2", "--no-inline", ...flags]);
    assert.deepEqual(ir.nativeEntries, ["run", ...names]);
    const result = run("[3]", '["2"]', "[4]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1/3/762\n2/2/508\n3/4/1016\n");
    assert.match(result.stderr, /call=1 dispatch=turbofan/);
  }
});

test("partitioned graphs restore linked exports and preserve state across calls", t => {
  const dir = scratch(t);
  for (let i = 0; i < 128; i++) {
    const body = i === 127 ? "return ++calls + x;" : "return next(x) + 1;";
    const prelude = i === 127 ? "let calls = 0;" : `import { run as next } from "./m${i+1}";`;
    fs.writeFileSync(path.join(dir, `m${i}.ts`), `${prelude}
      export function run(x: number): number { ${body} }`);
  }
  const out = path.join(dir, "image");
  buildImage(parseCli(["--no-inline", "--jobs", "2", path.join(dir, "m0.ts"), "--module", "run", "[]", out]));
  const result = spawnSync(path.join(root, "scripts/run_image.sh"),
    ["--trace", path.join(out, "app.tli"), "[1]", "[1]"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "129\n130\n");
  assert.match(result.stderr, /initializer_native=1/);
});

test("a failed worker propagates the artifact error and all isolates stop", t => {
  const cwd = scratch(t);
  const source = "export function a(){return 1} export function b(){return 2}";
  fs.writeFileSync(path.join(cwd, "source.mjs"), source);
  const sites = path.join(cwd, "source.sites");
  fs.writeFileSync(sites, encodeSites(source, []));
  fs.mkdirSync(path.join(cwd, "out.1"));
  const result = spawnSync(host, [...nativeFlags, "-e", parallelDriver + `
    emitParallel("001", {source: "source.mjs", output: "out", names: ["a", "b"]});
  `], { cwd, env: { ...process.env, TURBOLIGHT_SITES_FILE: sites }, encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /Native emission failed: .*Failed to open output/);
  assert.ok(fs.statSync(path.join(cwd, "out")).size > 0);
  assert.ok(fs.statSync(path.join(cwd, "out.init")).size > 0);
});
