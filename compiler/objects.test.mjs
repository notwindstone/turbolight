import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cacheFlags } from "./flags.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import { encodeSites } from "./sites.ts";
import {
  checkEntryExecution, checkNativeEntry, checkNativeEntryCalls, checkRetirement,
  compileFixture, enableGcForImage, frozenEnv, host, root,
} from "./test-support.mjs";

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
  checkNativeEntry(result, 1);
  enableGcForImage(image);
  const check = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
    checkNativeEntry(result, 1);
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
  checkNativeEntry(result, 2);
  enableGcForImage(image);
  assert.equal(execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  const output = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  checkEntryExecution(result, ["native", invocation(0)]);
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
  checkNativeEntry(result, 1);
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
  checkNativeEntry(result, 2);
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
  checkEntryExecution(result, ["native", invocation(0)]);
  assert.equal(execFileSync(host, [...cacheFlags, "-e", `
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
  checkNativeEntry(result, 2);
  enableGcForImage(image);
  assert.equal(execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  checkNativeEntryCalls(run("[3,2,1,2]", '[4,3,"x",2]'), ["true,6,10,2", "true,8,21,x1"]);
  const result = run("[3,2,1,2]", '[4,3,"x","2"]');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "true,6,10,2\ntrue,8,21,x1\n");
  checkEntryExecution(result, ["native", invocation(3)]);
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
  assert.equal(execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  const output = execFileSync(host, [...cacheFlags, "--expose-gc", "-e", `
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
  const output = execFileSync(host, [...cacheFlags, "-e", `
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
    checkEntryExecution(result, [invocation(0)]);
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
  checkNativeEntry(result, 5);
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
  checkEntryExecution(result, ["native", "native"], [[{ name: "leaf", ...invocation(0) }], []]);
});
