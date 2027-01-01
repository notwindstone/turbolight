import assert from "node:assert/strict";
import test from "node:test";
import { checkNativeEntry, checkNativeEntryCalls, checkRetirement, compileFixture } from "./test-support.mjs";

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
  checkNativeEntry(reordered, 3);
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
  checkNativeEntry(result, 2);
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
  checkNativeEntry(result, 3);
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
  checkNativeEntry(result, 2);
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
    checkNativeEntry(result, 3);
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
  checkNativeEntryCalls(run("[10,0]", "[20,0]", "[1,1]", "[1,0]"), ["225", "450", "1005", "1005"]);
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
  checkNativeEntry(result, 2);
  // n=4: applyOne=9, double(1..4)=20, square(1..4)=30 -> 59
  // n=5: applyOne=11, double(1..5)=30, square(1..5)=55 -> 96
  assert.equal(result.stdout, "59\n96\n");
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
  checkNativeEntry(result, 3);
  // [0,0]: p.x=2.5, cur.x=2.5 -> 5
  // [1,2]: p.x=1.5, cur.x=2.5 -> 4
  // [2,2]: p.x=1.5, cur.x=4.5 -> 6
  assert.equal(result.stdout, "5\n4\n6\n");
});
