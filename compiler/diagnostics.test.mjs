import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hostEnvironment, parseCli } from "./compile.ts";
import schema from "./diagnostic-schema.json" with { type: "json" };
import { parseEvents } from "./diagnostics.ts";
import { nativeFlags } from "./flags.ts";
import { encodeSites } from "./sites.ts";
import { compileFixture, host } from "./test-support.mjs";

test("host configuration isolates inherited options and optimizer inputs", () => {
  const inherited = { TURBOLIGHT_HINTS_FILE: "stale", TURBOLIGHT_SITES_FILE: "stale",
    TURBOLIGHT_DIAGNOSTICS_FILE: "stale", TURBOLIGHT_TRACE_HINTS: "1", TURBOLIGHT_EXPLAIN: "1",
    TURBOLIGHT_CLOSED_CALLS: "1", TURBOLIGHT_KEEP_ZEROING: "1", TURBOLIGHT_PRIVATE_BUFFERS: "1",
    TURBOLIGHT_FROZEN: "1", PATH: "/bin" };
  const config = parseCli(["--compat", "--no-private-buffers", "app.ts", "make", "run", "[]", "out"]);
  const cache = hostEnvironment(config, inherited);
  assert.deepEqual(cache, { TURBOLIGHT_TRACE_HINTS: "1", PATH: "/bin" });
  assert.deepEqual(hostEnvironment(config, inherited, "sites", "events"),
    { ...cache, TURBOLIGHT_SITES_FILE: "sites", TURBOLIGHT_DIAGNOSTICS_FILE: "events" });
  assert.equal(inherited.TURBOLIGHT_SITES_FILE, "stale");
});

test("malformed engine diagnostics cannot silently become missing work", () => {
  for (const value of [null, { kind: "constructor" }, { kind: "unknown" },
    { kind: "decoded-module" }, { kind: "bound-function", id: "1", script: 7 },
    { kind: "decoded-module", module: -1 }, { kind: "decoded-module", module: true },
    { kind: "decoded-module", module: 2 ** 53 }, { kind: "decoded-module", module: 0, extra: 1 },
    { kind: "emission", id: 2, bindNs: -1, optimizeNs: 100, serializeNs: 20 }]) {
    assert.throws(() => parseEvents(JSON.stringify(value)), /Invalid compiler diagnostic/);
  }
  assert.throws(() => parseEvents('{"kind":"binding"'), SyntaxError);
});

test("the host emits every event in the shared diagnostic schema", t => {
  // Named callbacks trigger export indexing, direct calls exercise inlining.
  const { image } = compileFixture(t, `
    export function predicted(x: number) { return x + 2; }
    export function other(x: number) { return x * 5; }
    export function apply(x: number, cb: (n: number) => number) { return cb(x); }
    export function run(x: number, change: boolean) {
      apply(x, predicted);
      return other(apply(x, change ? other : predicted));
    }`, "--module", "run", ["--diagnostics", "--no-scalar-calls"]);
  const report = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
  assert.equal(report.version, schema.version);
  assert.deepEqual(new Set(Object.keys(report.phases)),
    new Set([...Object.keys(schema.buildPhases), ...Object.keys(schema.frontendPhases)]));
  assert.deepEqual(new Set(report.events.map(event => event.kind)), new Set(Object.keys(schema.events)));
  for (const { kind, ...fields } of report.events) {
    assert.deepEqual(Object.keys(fields).sort(), Object.keys(schema.events[kind]).sort(), kind);
  }
});

test("diagnostics are opt-in and separate from the image and explanation", t => {
  const source = "export function run(x: number) { return x * 2; }";
  const plain = compileFixture(t, source, "--module", "run");
  assert.ok(!fs.existsSync(path.join(path.dirname(plain.image), "diagnostics.json")));
  const { image, diagnostics, run } = compileFixture(t, source, "--module", "run", ["--diagnostics"]);
  assert.equal(diagnostics, "");
  assert.equal(run("[4]").stdout, "8\n");
  const dir = path.dirname(image);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  const { phases, version, modules, typescript, native, events } =
    JSON.parse(fs.readFileSync(path.join(dir, "diagnostics.json")));
  assert.equal(version, 1);
  assert.equal(modules, 1);
  assert.equal(native.bodies, 2);
  assert.ok(typescript.requestCount > 0 && typescript.bytesReceived > 0);
  for (const key of ["program", "check", "symbols", "types", "emit", "frontend", "sites",
    "cacheProcess", "nativeProcess", "package"]) {
    assert.ok(phases[key].ms >= 0 && phases[key].calls > 0, key);
  }
  const bound = new Set();
  for (const event of events) {
    if (event.kind === "bound-function") bound.add(event.id);
    if (event.kind === "emission") assert.ok(bound.has(event.id));
  }
  assert.equal(bound.size, 2);
  for (const key of ["bind", "optimize", "serialize"]) {
    const sum = events.filter(e => e.kind === "emission").reduce((n, e) => n + e[key + "Ns"] / 1e6, 0);
    assert.equal(native[key + "Ms"], sum);
  }
});

test("frozen intrinsic bindings survive GC between native emissions", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-frozen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = "export function first(x) { return Math.abs(x); }\n" +
    "export function second(x) { return Math.sqrt(x); }";
  const sites = path.join(dir, "module.sites");
  fs.writeFileSync(sites, encodeSites(source, []));
  const config = parseCli(["--explain", "module.mjs", "--module", "first,second", "[]", dir]);
  // The host reads each export name immediately before emitting that body.
  // Trigger a full GC after the first emission's handle scope has closed.
  const result = spawnSync(host, [...nativeFlags, "--expose-gc", "-e", `
    const names = ["first", "second"];
    let collected = false;
    Object.defineProperty(names, 1, { get() { gc(); collected = true; return "second"; } });
    const app = Turbolight.cacheModule(arguments[0], "out", true, names);
    print(collected, Turbolight.isOptimized(app.second), app.second(16));
  `, "--", source], { cwd: dir, env: hostEnvironment(config, process.env, sites), encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /frozen-call=Math\.sqrt function=second /);
  assert.equal(result.stdout, "true true 4\n");
});

test("factory sessions append every emission to one report", t => {
  const { image, run } = compileFixture(t, `export function make() {
    function helper(n: number) { return n + 1; }
    function run(n: number) { return helper(n) * 2; }
    return { run, helper };
  }`, "make", "run,helper", ["--compat", "--diagnostics"]);
  const { events } = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
  assert.equal(events.filter(e => e.kind === "emission").length, 2);
  assert.equal(run("[3]").stdout, "8\n");
});

test("arithmetic update predictions follow the bound declaration and preserve narrowing for unions", t => {
  const { image, ir, run } = compileFixture(t, `export function run(x: number, key: number | string) {
    let local = x;
    x += 1;
    local++;
    let text = "";
    { let x = "inner"; x += "!"; text = x; }
    if (typeof key === "string") key += text;
    else key += x;
    return [x, local, key].join("/");
  }`, "--module", "run", ["--diagnostics"]);
  const report = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
  assert.equal(report.reusedUpdates, 3);
  const operations = ir.functions[0].sites.filter(site => site.op === "Add" || site.op === "Inc");
  assert.deepEqual(operations.map(site => site.prediction), ["Number", "Number", "String", "String", "Number"]);
  const result = run("[2,4]", '["2","a"]', "[5,8]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "3/3/7\n21/3/ainner!\n6/6/14\n");
});

test("direct inline events agree with the installed entry in both inlining modes", t => {
  const source = `export function plus(x: number) { return x + 1; }
    export function run(x: number) { return plus(x) * 2; }`;
  for (const inline of [true, false]) {
    const flags = ["--diagnostics", "--no-scalar-calls"];
    if (!inline) flags.push("--no-inline");
    const { image, run } = compileFixture(t, source, "--module", "run", flags);
    const { events } = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
    const inlined = events.filter(e => e.kind === "inline");
    assert.equal(inlined.length, Number(inline));
    if (inline) {
      const [event] = inlined;
      assert.deepEqual([event.root, event.module], [0, 0]);
      assert.notEqual(event.id, event.owner);
    }
    const result = run("[4]");
    assert.equal(result.stdout, "10\n", result.stderr);
    assert.match(result.stderr, inline ? /^inlinees=1$/m : /^inlinees=0$/m);
  }
});

test("callback declarations share an export index and still guard a new target", t => {
  const helpers = Array.from({ length: 16 }, (_, i) => "apply" + i);
  const { image, run } = compileFixture(t, `
    export function predicted(x: number) { return x + 2; }
    export function other(x: number) { return x * 5; }
    ${helpers.map(fn => `export function ${fn}(x: number, cb: (n: number) => number) {
      return cb(x);
    }`).join("\n")}
    export function run(x: number, change: boolean) {
      ${helpers.map(fn => `${fn}(x, predicted);`).join("\n")}
      return apply0(x, change ? other : predicted);
    }`, "--module", "run", ["--no-inline", "--diagnostics"]);
  const { events } = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
  assert.deepEqual(events.filter(e => e.kind === "indexed-exports"),
    [{ kind: "indexed-exports", module: 0, slots: helpers.length + 3 }]);
  const result = run("[3,false]", "[3,true]", "[3,false]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "5\n15\n5\n");
});

test("query planning skips unused arrow bodies but visits nested declarations", t => {
  const { image } = compileFixture(t, `export function run(x: number) {
    const f = () => { function inside(y: number) { y++; return y; } return inside(x++); };
    return f();
  }`, "--module", "run", ["--diagnostics"]);
  const report = JSON.parse(fs.readFileSync(path.join(path.dirname(image), "diagnostics.json")));
  assert.equal(report.reusedUpdates, 1);
});
