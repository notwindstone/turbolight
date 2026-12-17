import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compileUnit } from "./frontend.ts";
import { generatedSites } from "./sites.ts";
import { legacyHints } from "./legacy/extract_hints.ts";

function source(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-frontend-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "test.ts");
  fs.writeFileSync(file, text);
  return file;
}

test("source spans, captured bindings, allocation order and legacy ordinals", t => {
  const text = `// 🐈
    export function factory() {
      const state = { value: 0.5 };
      function run(n: number) {
        const label = "count " + n;
        const obj = { y: n, x: state.value + n };
        state.value = obj.x;
        return label;
      }
      return { run };
    }`;
  const input = source(t, text);
  const { ir, javascript, sourceMap } = compileUnit(input);
  assert.match(javascript, /export function factory/);
  assert.match(javascript, /sourceMappingURL=module.mjs.map/);
  assert.deepEqual(sourceMap.sourcesContent, [text]);
  assert.ok(sourceMap.mappings.length);
  const [factory, run] = ir.functions;
  assert.equal(factory.sites.length, 2);
  assert.equal(factory.sites[1].fields[0].prediction, "Tagged");
  const [concat, load, add, allocation, local, store] = run.sites;
  assert.equal(concat.prediction, null);
  assert.equal(text.slice(...add.span), "state.value + n");
  assert.deepEqual(add.operands, ["number", "number"]);
  assert.equal(load.binding.captured, true);
  assert.equal(local.binding.captured, false);
  assert.deepEqual(load.binding, store.binding);
  assert.deepEqual(allocation.fields.map(f => f.name), ["y", "x"]);
  const hints = legacyHints(ir, input);
  assert.match(hints, /BINOP run Add 1 Number/);
  assert.doesNotMatch(hints, /BINOP run Add 0/);
  assert.match(hints, /PROP_STORE run value Double/);
});

test("same-named declarations retain distinct identities and do not share hints", t => {
  const input = source(t, `
    function a() { function run(x: number) { return x + x } return run }
    function b() { function run(x: string) { return x + x } return run }
    function mix(a: {v:number}, b: {v:string}) { return [a.v, b.v] }
  `);
  const { ir } = compileUnit(input);
  const runs = ir.functions.filter(f => f.name === "run");
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0].id, runs[1].id);
  assert.deepEqual(runs.map(f => f.sites[0].prediction), ["Number", "String"]);
  assert.doesNotMatch(legacyHints(ir, input), /BINOP run|PROP_LOAD mix/);
});

test("invalid types fail before emission", t => {
  const input = source(t, 'const n: number = "oops";');
  assert.throws(() => compileUnit(input), /TS2322/);
});

test("builtin summaries distinguish shadowed globals and conditional array effects", t => {
  const { ir } = compileUnit(source(t, `
    export function shadow(Math: {sqrt(n: number): number}) { return Math.sqrt(4); }
    export function run(a: number[]) {
      a.push(Math.abs(-1));
      return a.map(x => x);
    }
  `));
  assert.deepEqual(ir.builtinCalls.map(s => s.target),
    ["Array.prototype.push", "Math.abs", "Array.prototype.map"]);
  const [push, abs, map] = ir.builtinCalls;
  assert.ok(push.requires.includes("builtin-identity"));
  assert.deepEqual(push.retains, ["arguments-in-receiver"]);
  assert.ok(abs.requires.includes("number-argument"));
  assert.equal(map.retains, "unknown");
  assert.ok(map.callbackExposes.includes("receiver"));
});

test("escape summaries propagate through aliases and recursive calls", t => {
  const { ir } = compileUnit(source(t, `
    type P = { x: number };
    let saved: P;
    export function first(p: P, n: number): number {
      const q = p;
      return n ? second(q, n - 1) : q.x;
    }
    function second(p: P, n: number): number {
      saved = p;
      p.x++;
      return first(p, n);
    }
    export function run(n: number) { return first({x: n}, n); }
    function capture(p: P) { return () => p.x; }
    function identity(p: P) { return p === saved; }
    function forward(p: P) { return p; }
    function fail(p: P) { throw p; }
    function opaque(p: P, f: (p: P) => void) { f(p); }
  `));
  const summary = name => ir.functions.find(f => f.name === name).parameters[0];
  for (const info of [summary("first"), summary("second"), ir.allocations[0]]) {
    assert.deepEqual(info.reads, ["x"]);
    assert.deepEqual(info.writes, ["x"]);
    assert.deepEqual(info.effects, ["publish"]);
  }
  assert.equal(ir.allocations[0].reason, "publish");
  for (const [fn, effect] of Object.entries({ capture: "capture", identity: "identity",
    forward: "return", fail: "throw", opaque: "unknown-call" }))
    assert.deepEqual(summary(fn).effects, [effect]);
});

test("observable objects and open helper expressions keep ordinary calls", t => {
  const { ir } = compileUnit(source(t, `
    type P = { x: number };
    let bias = 1;
    export function mutate(p: P) { return p.x++; }
    export function read(p: P) { return p.x; }
    export function open(p: P) { return p.x + bias; }
    export function run(x: number) {
      const p = { x: x };
      const a = read(p) + read(p);
      const q = { x: x };
      const b = { q };
      return mutate({x: x}) + open({x: x}) + read(q) + a + b.q.x;
    }
  `));
  assert.deepEqual(ir.allocations.map(a => a.reason),
    ["not-single-call", "unknown", "not-single-call", "mutation", "unsupported-expression"]);
});

test("the private numeric ABI excludes JS effects and unbounded expressions", t => {
  const { ir } = compileUnit(source(t, `
    let captured = 3;
    export function safe(x: number) { return x * 1_000 + 0.125; }
    export function state(x: number) { return x + captured; }
    export function nested(x: number) { return safe(x); }
    export function defaults(x = 1) { return x + 1; }
    export function object(x: {y:number}) { return x.y; }
    export async function suspend(x: number) { return x; }
    export function* generate(x: number) { return x; }
    export function deep(x: number) { return x+(x+(x+(x+(x+(x+x))))); }
  `));
  assert.deepEqual(ir.functions.filter(f => f.numericLeaf).map(f => f.name), ["safe"]);
  const { arity, program } = ir.functions[0].numericLeaf;
  assert.equal(arity, 1);
  assert.deepEqual(program.map(op => typeof op === "string" ?
    Buffer.from(op, "hex").readDoubleLE() : op), [0, 1000, 11, 0.125, 9]);
});

test("return plans require a closed pair of own numeric data properties", t => {
  const { ir } = compileUnit(source(t, `
    let captured = 1;
    export function direct(x: number, y: number) { return {y, x}; }
    export function state(x: number) { return {a: x, b: captured}; }
    export function getter(x: number) { return {a: x, get b() { return x; }}; }
    export function key(x: number) { return {a: x, ["b"]: x}; }
    export function triple(x: number) { return {a: x, b: x, c: x}; }
    export function alias(x: number) { const p = {a: x, b: x}; return p; }
    export function effect(x: number) { return {a: x, b: ++captured}; }
  `));
  const eligible = ir.functions.filter(f => f.numericLeaf?.result);
  assert.deepEqual(eligible.map(f => f.name), ["direct"]);
  assert.deepEqual(eligible[0].numericLeaf.program, [1, 0]);
  assert.deepEqual(eligible[0].numericLeaf.result.fields, ["y", "x"]);
});

test("virtual sites preserve field order, identity, aliases and original effect spans", t => {
  const { ir } = compileUnit(source(t, `
    type RecordValue = {x: number, tag: string, active: boolean, ref: object};
    export function make(x: number, tag: string, active: boolean, ref: object) {
      return {x: x + 1, tag, active, ref};
    }
    export function read(p: RecordValue) { return p.x; }
    export function run(x: number, tag: string, active: boolean, ref: object) {
      const a = {x, tag, active, ref};
      const alias = a;
      alias.x = x + 2;
      const b = {x, tag, active, ref};
      const c = {tag, x, active, ref};
      return read(a) + b.x + c.x + read(make(x, tag, active, ref));
    }
  `));
  const { shapes, objects, values } = ir.virtualObjects;
  const [returned, a, b, c] = objects;
  assert.equal(objects.length, 4);
  assert.equal(shapes.length, 2);
  assert.equal(a.shape, returned.shape);
  assert.equal(a.shape, b.shape);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.shape, c.shape);
  assert.deepEqual(shapes[a.shape].keys, ["x", "tag", "active", "ref"]);
  assert.deepEqual(a.fields.map(v => values[v].type), ["number", "string", "boolean", "reference"]);
  assert.deepEqual(a.fields.map(v => values[v].index), [0, 1, 2, 3]);
  assert.equal(values[returned.fields[0]].op, "binary");
  assert.equal(a.aliases.length, 2);
  assert.deepEqual(a.uses.map(u => u.op), ["store", "argument"]);
  assert.equal(a.uses[1].target, ir.functions[1].id);
  assert.equal(b.uses[0].field, 0);
  assert.equal(c.uses[0].field, 1);
  assert.equal(returned.uses[0].op, "return");
  assert.equal(ir.functions[2].calls.length, 3);
});

test("unknown values keep bytecode evaluation and dynamic shapes have no recipe", t => {
  const { ir } = compileUnit(source(t, `
    export function f(key: string, next: () => number) {
      const one = {x: next()};
      const two = {[key]: 1};
      const three = {...one};
      const four = {get x() { return 1; }};
      return one;
    }
  `));
  const { objects, values } = ir.virtualObjects;
  assert.equal(objects.length, 1);
  assert.equal(values[objects[0].fields[0]].op, "evaluate");
  assert.deepEqual(ir.allocations.map(a => a.object), [0, undefined, undefined, undefined]);
});

test("result demand joins reads within a caller and isolates escapes", t => {
  const { ir } = compileUnit(source(t, `
    export function pack(x: number) { return { a:x, b:x+1, c:x+2 }; }
    export function one(x: number) { return pack(x).a + pack(x).c; }
    export function two(x: number) { return pack(x).b; }
    export function all(x: number) { return pack(x); }
    export function effect(x: number) { return {a:x, b:Math.random()}; }
    export function use(x: number) { return effect(x).a; }
  `));
  const [pack, one, two, , effect] = ir.functions;
  assert.deepEqual(pack.resultDemand, [{ caller: one.id, mask: "101" }, { caller: two.id, mask: "010" }]);
  assert.equal(effect.aggregateLeaf, undefined);
});

test("recursive summaries propagate nested reads and writes to result demands", t => {
  const { ir } = compileUnit(source(t, `
    export function make(x: number) { return {a: {x, y: x}, b: x}; }
    type Item = ReturnType<typeof make>;
    export function read(p: Item, n: number): number {
      return n ? relay(p, n - 1) : p.a.x;
    }
    export function relay(p: Item, n: number): number { return read(p, n); }
    export function bump(p: Item) { p.a.y++; }
    export function run(x: number) { return relay(make(x), 2); }
  `));
  const fn = name => ir.functions.find(f => f.name === name);
  assert.deepEqual(fn("relay").parameters[0].readPaths, ["a.x"]);
  assert.deepEqual(fn("bump").parameters[0].writePaths, ["a.y"]);
  assert.deepEqual(fn("make").resultDemand, [{ caller: fn("run").id, mask: "100" }]);
  assert.equal(fn("relay").pathLeaf, undefined);
});

test("summaries retain the path to a mutated child and bound recursive paths", t => {
  const { ir } = compileUnit(source(t, `
    type Tree = { x: number; child: Tree };
    export function increment(p: Tree) { const other = p; other.x++; }
    export function parent(p: Tree) { const a = p.child; increment(a); }
    export function grandparent(p: Tree) { parent(p.child); }
    export function recurse(p: Tree): void { p.x++; recurse(p.child); }
    export function unsafe(p: Tree) { const unused = p.child; p.x++; }
    export function capture(p: Tree) { const old = p.x; p.x++; return old; }
    export function unknown(p: Tree) { p.x++; parent(p); }
  `));
  const fn = name => ir.functions.find(f => f.name === name);
  assert.deepEqual(fn("parent").parameters[0].writePaths, ["child.x"]);
  assert.deepEqual(fn("grandparent").parameters[0].writePaths, ["child.child.x"]);
  assert.deepEqual(fn("grandparent").parameters[0].writes, ["child"]);
  assert.deepEqual(fn("recurse").parameters[0].effects, ["unknown-path"]);
  assert.deepEqual(fn("increment").mutationLeaf.writebacks, [0]);
  for (const name of ["unsafe", "capture", "unknown", "recurse"])
    assert.equal(fn(name).mutationLeaf, undefined);
});

test("conditional publication declines untracked identities and unbounded continuations", t => {
  const { ir } = compileUnit(source(t, `
    declare function send(p:{x:number}):void;
    export function safe(x:number) { const p = {x}; if (x) send(p); return p.x; }
    export function always(x:number) { const p = {x}; send(p); return p.x; }
    export function closure(x:number) { const p = {x}; if (x) send(p); return () => p; }
    export function leak(x:number) { const p = {x}; if (x) send(p); return p; }
    export function loop(x:number) { const p = {x}; while (x--) { if (x) send(p); } }
    export function handlers(x:number) { const p = {x}; try { if (x) send(p); } finally { x++; } }
    export async function suspend(x:number) { const p = {x}; if (x) send(p); await x; return p.x; }
  `));
  assert.deepEqual(ir.allocations.map(a => !!a.deferred), [true, false, false, false, false, false, false]);
});

test("typed-array element accesses and extended numeric ops emit predictions safely", t => {
  const unit = compileUnit(source(t, `
    export function kernel(a: Float64Array, b: Int32Array, i: number, x: number) {
      b[i] = (i % 7) | 1;
      a[i] += b[i] * x;
      ++i;
      return a[i] === x ? ~b[i] : -a[i];
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  assert.ok(ops.includes("elem-store:Int32Array"), ops.join(","));
  assert.ok(ops.includes("elem-load:Int32Array"), ops.join(","));
  assert.ok(ops.includes("elem-compound:Float64Array:Add"), ops.join(","));
  assert.ok(ops.includes("elem-load:Float64Array"), ops.join(","));
  assert.ok(ops.includes("Mod"), ops.join(","));
  assert.ok(ops.includes("BitwiseOr"), ops.join(","));
  assert.ok(ops.includes("Inc"), ops.join(","));
  assert.ok(ops.includes("EqualStrict"), ops.join(","));
  assert.ok(ops.includes("BitwiseNot"), ops.join(","));
  assert.ok(ops.includes("Negate"), ops.join(","));
  const shadowed = compileUnit(source(t, `
    interface Float64Array { [index: number]: number; }
    export function read(a: Float64Array, i: number) {
      return a[i];
    }
  `));
  const readFn = shadowed.ir.functions.find(f => f.name === "read");
  assert.equal(readFn.sites.filter(s => s.kind === "element-load").length, 0);
});

test("nullable recursive interfaces attach unique module shape hints to field accesses", t => {
  const unit = compileUnit(source(t, `
    interface Tree { value: number; left: Tree | null; right: Tree | null; }
    export function build(depth: number, value: number): Tree {
      if (depth === 0) return { value, left: null, right: null };
      return { value, left: build(depth - 1, value + 1), right: build(depth - 1, value + 2) };
    }
    export function sum(tree: Tree | null): number {
      if (tree === null) return 0;
      return tree.value + sum(tree.left) + sum(tree.right);
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  assert.ok(ops.includes("load:value@value,left,right|DTT"), ops.join(","));
  assert.ok(ops.includes("load:left@value,left,right|DTT"), ops.join(","));
  assert.ok(ops.includes("load:right@value,left,right|DTT"), ops.join(","));
});

test("default-lib Map and Set method accesses emit load-method hints while shadowed types do not", t => {
  const unit = compileUnit(source(t, `
    export function ops(m: Map<number, number>, s: Set<number>, k: number) {
      m.set(k, k * 2);
      s.add(k);
      const ok = m.has(k) && s.has(k);
      const v = m.get(k) ?? 0;
      m.delete(k);
      s.delete(k);
      return ok ? v : 0;
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  for (const expected of [
    "load-method:Map.prototype.set",
    "load-method:Map.prototype.get",
    "load-method:Map.prototype.has",
    "load-method:Map.prototype.delete",
    "load-method:Set.prototype.add",
    "load-method:Set.prototype.has",
    "load-method:Set.prototype.delete",
  ]) {
    assert.ok(ops.includes(expected), ops.join(","));
  }
  const shadowed = compileUnit(source(t, `
    interface Map<K, V> { get(k: K): V; }
    export function read(m: Map<number, number>, k: number) { return m.get(k); }
  `));
  const shadowedOps = generatedSites(shadowed).map(s => s.operation);
  assert.ok(!shadowedOps.some(op => op.startsWith("load-method:")), shadowedOps.join(","));
});

test("JS Array element accesses, length, and push/pop emit specialized hints", t => {
  const unit = compileUnit(source(t, `
    export function work(nums: number[], tags: string[], i: number) {
      nums.push(i + 0.5);
      nums[i] += 1;
      const last = nums.pop() ?? 0;
      tags[i] = "ok";
      return nums.length + tags.length + last + nums[0];
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  for (const expected of [
    "load-method:ArrayNumber.prototype.push",
    "load-method:ArrayNumber.prototype.pop",
    "elem-compound:ArrayNumber:Add",
    "elem-store:ArrayAny",
    "load:length@ArrayNumber",
    "load:length@ArrayAny",
    "elem-load:ArrayNumber",
  ]) {
    assert.ok(ops.includes(expected), ops.join(","));
  }
});

test("polymorphic unions, string operations, and class constructor shapes emit hints", t => {
  const unit = compileUnit(source(t, `
    interface Circle { kind: string; radius: number; }
    interface Rect { kind: string; width: number; height: number; }
    type Shape = Circle | Rect;
    export class Vec2 {
      x: number;
      y: number;
      constructor(x: number, y: number) { this.x = x; this.y = y; }
    }
    export function makeCircle(r: number): Circle { return { kind: "c", radius: r }; }
    export function makeRect(w: number, h: number): Rect { return { kind: "r", width: w, height: h }; }
    export function tag(s: Shape, prefix: string): string {
      const joined = prefix + s.kind;
      if (joined === "rc" || joined < "z") {
        return joined[0] + String.fromCharCode(joined.charCodeAt(0));
      }
      return joined.length > 0 ? joined : "";
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  assert.ok(ops.includes("load:kind@kind,radius|TD;kind,width,height|TDD"), ops.join(","));
  assert.ok(ops.includes("Add:String"), ops.join(","));
  assert.ok(ops.includes("EqualStrict:String"), ops.join(","));
  assert.ok(ops.includes("LessThan:String"), ops.join(","));
  assert.ok(ops.includes("elem-load:String"), ops.join(","));
  assert.ok(ops.includes("load-method:String.prototype.charCodeAt"), ops.join(","));
  assert.ok(ops.includes("load:length@String"), ops.join(","));
  const vecShape = unit.ir.shapes.find(s => s.name === "Vec2");
  assert.deepEqual(vecShape?.fields.map(f => f.name), ["x", "y"]);
});

test("anonymous inline object types collect physical layouts by structural key", t => {
  const unit = compileUnit(source(t, `
    export function makeA(x: number, y: number) { return { x, y }; }
    export function makeB(x: number, y: number) { return { y, x }; }
    export function sum(p: { x: number; y: number }): number { return p.x + p.y; }
    export function check(v: string | null | undefined | { success: boolean }): number {
      if (v == null || typeof v === "string") return 0;
      return v.success ? 1 : 0;
    }
    export function ok() { return { success: true }; }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  assert.ok(ops.includes("load:x@x,y;y,x"), ops.join(","));
  assert.ok(ops.includes("load:y@x,y;y,x"), ops.join(","));
  assert.ok(ops.includes("load:success@success|T"), ops.join(","));
});

test("expanded Math, String, Array, Number, and TypedArray.length hints emit cleanly", t => {
  const unit = compileUnit(source(t, `
    export function kernel(s: string, a: number[], ta: Float64Array, x: number) {
      const sub = s.slice(1, 3);
      const ok = s.startsWith("a") && s.includes("b") && a.includes(x) && Number.isFinite(x);
      return Math.min(Math.max(x, 0), Math.imul(a.at(0) ?? 0, 2)) + ta.length + sub.indexOf("b") + (ok ? 1 : 0);
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  for (const expected of [
    "load-method:String.prototype.slice",
    "load-method:String.prototype.startsWith",
    "load-method:String.prototype.includes",
    "load-method:String.prototype.indexOf",
    "load-method:ArrayNumber.prototype.includes",
    "load-method:ArrayNumber.prototype.at",
    "load:length@Float64Array",
  ]) {
    assert.ok(ops.includes(expected), ops.join(","));
  }
});

test("for..of on default-lib arrays emits for-of hints", t => {
  const unit = compileUnit(source(t, `
    export function sum(a: number[], b: string[]) {
      let total = 0;
      for (const x of a) total += x;
      for (const s of b) total += s.length;
      return total;
    }
  `));
  const ops = generatedSites(unit).map(s => s.operation);
  assert.ok(ops.includes("for-of:ArrayNumber"), ops.join(","));
  assert.ok(ops.includes("for-of:ArrayAny"), ops.join(","));
});

test("native checker resolves value aliases and excludes both forms of type-only export", t => {
  const { ir, javascript } = compileUnit(source(t, `
    function add(x: number) { return x + 1; }
    export type { add as Hidden };
    export { type add as AlsoHidden, add as run };
  `));
  assert.match(ir.typescript, /^7\./);
  assert.deepEqual(ir.exports, [{ name: "run", id: ir.functions[0].id }]);
  assert.doesNotMatch(javascript, /Hidden/);
});

test("native diagnostics check declarations and fresh programs see edits after failure", t => {
  const input = source(t, `/// <reference path="./extra.d.ts" />
    export function run(x: number) { return x + 1; }`);
  const extra = path.join(path.dirname(input), "extra.d.ts");
  fs.writeFileSync(extra, "interface Extra { x: number; x: string; }");
  assert.throws(() => compileUnit(input), /TS(2300|2717)/);
  fs.writeFileSync(extra, "interface Extra { x: number; }");
  const { ir } = compileUnit(input);
  assert.equal(ir.functions[0].sites[0].prediction, "Number");
  assert.deepEqual(fs.readdirSync(path.dirname(input)).sort(), ["extra.d.ts", "test.ts"]);
});

test("batched operand queries preserve distinct types and lexical bindings", t => {
  const { ir } = compileUnit(source(t, `
    export function first(x: number) { return x + x; }
    export function second(x: string) { return x + x; }
    export function third(x: number) { const pair = { x }; return pair.x + x; }
  `));
  const adds = ir.functions.map(fn => fn.sites.find(s => s.kind === "binary"));
  assert.deepEqual(adds.map(s => s.prediction), ["Number", "String", "Number"]);
});
