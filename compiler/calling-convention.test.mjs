import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { cacheFlags, nativeFlags } from "./flags.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import { encodeSites } from "./sites.ts";
import {
  checkEntryExecution, checkNativeEntry, checkNativeEntryCalls, checkRetirement,
  compileFixture, enableGcForImage, frozenEnv, host, root,
} from "./test-support.mjs";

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
  checkEntryExecution(result, ["native", invocation(0), "native"]);
  const original = execFileSync(host, [...cacheFlags, "-e",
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
      ...nativeFlags, "-e", `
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
      checkEntryExecution(result, ["native", invocation(1)]);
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
  checkNativeEntryCalls(run("[3.5,4.25]", '[5,"4"]', "[6,7]"),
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
  checkNativeEntry(result, 4);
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
  checkNativeEntry(result, 1);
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
  checkNativeEntryCalls(run("[3]", "[3]", "[4]"), ["5", "1", "2"]);
  checkNativeEntryCalls(run('["4"]', "[5]"), ["42", "3"]);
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
  checkNativeEntry(result, inputs.length);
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
  checkNativeEntryCalls(run("[2,5,3,101]", '[4,7,"s",101]', "[3,6,2,101]"), ["908", "1505s1", "1209"]);
  // Fail the subtraction after the addition has already recovered locally.
  const result = run("[2,5,3,101]", '[4,7,"s","101"]', "[3,6,2,101]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "908\n1505s1\n1209\n");
  checkEntryExecution(result, ["native", invocation(3), "native"]);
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
  checkNativeEntry(result, 2);
  const original = execFileSync(host, [...cacheFlags, "-e",
    "print(JSON.stringify(Turbolight.loadImage(arguments[0]).split(5)))", "--", image],
    { encoding: "utf8", env: frozenEnv });
  assert.equal(original, '{"z":6,"a":2.5}\n');
  enableGcForImage(image);
  const collected = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  checkNativeEntry(result, 2);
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
  checkNativeEntry(result, 3);
});
