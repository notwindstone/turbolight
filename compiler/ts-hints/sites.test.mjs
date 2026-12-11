import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileUnit } from "./frontend.mjs";
import { encodeSites, generatedSites } from "./sites.mjs";

const d8 = fileURLToPath(new URL("../../v8/out/x64.release/d8", import.meta.url));

test("bind sites in the selected closure, including after folding and type erasure", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-sites-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "test.ts");
  fs.writeFileSync(file, `// 🐈 UTF-16 offsets include this comment
    export function first() {
      function run(n: number) { return n * 2; }
      return run;
    }
    export function second() {
      function run(n: number) {
        const folded = 1 + 2;
        return n+folded;
      }
      return run;
    }
    export function third() {
      function run(a: {v:number}, b: {v:string}) {
        return a.v + b.v;
      }
      return run;
    }`);
  const unit = compileUnit(file);
  const sites = generatedSites(unit);
  const { javascript } = unit;
  const module = path.join(dir, "test.mjs");
  const artifact = path.join(dir, "test.aot");
  const bindings = path.join(dir, "test.sites");
  fs.writeFileSync(module, javascript);
  fs.writeFileSync(path.join(dir, "load.mjs"), 'import * as app from "./test.mjs"; globalThis.app = app;');
  function execute(args, env = {}) {
    const result = spawnSync(d8, [...args, "--", artifact], {
      cwd: dir, encoding: "utf8", env: { ...process.env, TURBOLIGHT_HINTS_FILE: "", ...env },
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, result.stderr);
    return result;
  }
  function emit(factory, buffer = encodeSites(javascript, sites)) {
    fs.writeFileSync(bindings, buffer);
    return execute(["--no-enable-lazy-source-positions", "--no-concurrent-recompilation",
      "--minimum-invocations-before-optimization=0", "--module", "load.mjs", "-e",
      `Turbolight.emitAot(app.${factory}(), globalThis.arguments[0]);`],
      { TURBOLIGHT_SITES_FILE: bindings, TURBOLIGHT_TRACE_HINTS: "1" });
  }
  function bound(result) {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return Array.from(result.stderr.matchAll(/\[turbolight-sites\] bound (\S+) @\d+/g), m => m[1]);
  }
  assert.deepEqual(bound(emit("first")), ["Mul"]);
  assert.deepEqual(bound(emit("second")), ["Add"]);
  const loaded = execute(["--no-sparkplug", "--no-maglev", "--no-turbofan",
    "--module", "load.mjs", "-e", `
      const run = app.second();
      Turbolight.loadAot(run, globalThis.arguments[0]);
      print(run(1.5), Turbolight.isOptimized(run));
    `]);
  assert.equal(loaded.status, 0, loaded.stdout + loaded.stderr);
  assert.equal(loaded.stdout.trim(), "4.5 true");
  assert.deepEqual(bound(emit("third")), ["load:v"]);
  const mutated = sites.map(s => ({ ...s, operation: "Sub" }));
  assert.deepEqual(bound(emit("second", encodeSites(javascript, mutated))), []);
  assert.deepEqual(bound(emit("second", encodeSites(javascript, [...sites, ...sites]))), []);
  for (const invalid of [encodeSites(javascript + " ", sites), encodeSites(javascript, sites).subarray(0, -1)]) {
    const result = emit("first", invalid);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Invalid Turbolight sites/);
  }
});
