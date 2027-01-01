import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nativeFlags } from "./flags.ts";
import { checkRecovery, invocation, parseTrace } from "./recovery.mjs";
import { buildImage, parseCli } from "./compile.ts";
import { compileProgram } from "./frontend.ts";
import { encodeSites } from "./sites.ts";

const runner = path.resolve(import.meta.dirname, "../scripts/run_image.sh");

function project(t, sources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-graph-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

function build(t, sources) {
  const dir = project(t, sources);
  const image = relocate(dir, path.join(dir, "main.ts"));
  for (const file of Object.keys(sources)) fs.unlinkSync(path.join(dir, file));
  return image;
}

function relocate(dir, input, ...flags) {
  const output = path.join(dir, "build");
  buildImage(parseCli([...flags, input, "--module", "run", "[]", output]));
  const image = path.join(dir, "alone.tli");
  fs.renameSync(path.join(output, "app.tli"), image);
  fs.rmSync(output, { recursive: true });
  return image;
}

function run(image, ...args) {
  const result = spawnSync(runner, ["--trace", image, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

test("a relocated graph restores live cells and deopts after an imported effect once", t => {
  const image = build(t, {
    "main.ts": 'export {default as run} from "./entry";',
    "entry.ts": `import { next } from "./state.js";
      export default function subtract(x: number) { return x - next(); }`,
    "state.ts": "let calls = 0; export function next() { return ++calls; }",
  });
  const result = run(image, "[1]", '["7"]', "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "0\n5\n-1\n");
  assert.match(result.stderr, /initializer_native=1/);
  checkRecovery(parseTrace(result.stderr, 3, "default"), { nativePrefix: 3,
    execution: ["native", { name: "subtract", ...invocation(0) }, "native"] });
});

test("canonical aliases share state and distinct identical sources get independent instances", t => {
  const source = `let x = 0; export function next() { return ++x; }
    export const url = import.meta.url;`;
  const image = build(t, {
    "main.ts": `import * as a from "./a";
      import * as alias from "./a.ts";
      import * as b from "./b";
      export function run() {
        return [a === alias, a.url !== b.url, a.next(), alias.next(), b.next()].join();
      }`,
    "a.ts": source, "b.ts": source,
  });
  assert.equal(run(image).stdout, "true,true,1,2,1\n");
});

test("compilation links without evaluating dependencies, even with classes", t => {
  const image = build(t, {
    "main.ts": 'import "./side"; export class C { x = 0 } export function run() { return 1; }',
    "side.ts": 'throw new Error("dependency ran");',
  });
  const result = run(image);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Error: dependency ran/);
});

test("an early lexical read in a cycle throws at evaluation", t => {
  const image = build(t, {
    "main.ts": 'import {a} from "./a"; export const b: number = a; export function run(){return b}',
    "a.ts": 'import {b} from "./main"; export const a: number = b;',
  });
  const result = run(image);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ReferenceError: .*before initialization/);
});

test("linked inline bodies qualify export references and reject damaged deopt records", t => {
  const image = build(t, {
    "main.ts": 'export {run} from "./math";',
    "math.ts": `export function inc(x: number) { return x + 1; }
      export function run(x: number) { return inc(x); }`,
  });
  const result = run(image, "[1]", '["x"]');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=1\b/);
  assert.equal(result.stdout, "2\nx1\n");

  const bytes = fs.readFileSync(image);
  const header = bytes.lastIndexOf("TLAOT001");
  assert.ok(header >= 0);
  assert.equal(bytes.readUInt32LE(header + 8), 3);
  // Locate the helper by its emitted JS extent, independent of machine code size.
  const source = bytes.indexOf("export function inc(");
  assert.ok(source >= 0);
  const ref = Buffer.alloc(17);
  ref.writeUInt32LE(1, 1); // math module, local export slot zero
  ref.writeUInt32LE(bytes.indexOf("(", source) - source, 9);
  ref.writeUInt32LE(bytes.indexOf("}", source) + 1 - source, 13);
  function damage(tag, field, message) {
    ref[0] = tag;
    const offset = bytes.indexOf(ref, header);
    assert.ok(offset > header, `missing qualified tag ${tag}`);
    const changed = Buffer.from(bytes);
    changed[offset + field] ^= 0x80;
    createHash("sha256").update(changed.subarray(0, -32)).digest().copy(changed, changed.length - 32);
    fs.writeFileSync(image, changed);
    const rejected = run(image);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, message);
  }
  damage(19, 1, /module function identity mismatch/); // ExportFunction
  damage(20, 1, /module function identity mismatch/); // ExportShared
  for (const field of [1, 5, 9, 13]) damage(2, field, /Missing inlined function/);
  // InlineBytecode hash, parameter count and frame size.
  for (const field of [17, 25, 27]) damage(2, field, /Inlined bytecode identity mismatch/);
});

test("reject a validly checksummed edge pointing at the wrong module", t => {
  const image = build(t, {
    "main.ts": 'import "./a"; export function run(){return 1}',
    "a.ts": "export const x = 1;",
  });
  const bytes = fs.readFileSync(image);
  assert.equal(bytes.toString("ascii", 0, 8), "TLIMG004");
  let offset = 9;
  const skip = () => { offset += 4 + bytes.readUInt32LE(offset); };
  skip(); // Entry name.
  offset += 4; // Module count.
  skip(); skip(); skip(); // Origin, source, cache.
  assert.equal(bytes.readUInt32LE(offset), 1);
  bytes.writeUInt32LE(0, offset + 4);
  createHash("sha256").update(bytes.subarray(0, -32)).digest().copy(bytes, bytes.length - 32);
  fs.writeFileSync(image, bytes);
  const result = run(image);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid Turbolight module request/);
});

test("declarations can supply types but cannot stand in for executable modules", t => {
  const dir = project(t, {
    "main.ts": 'import {value} from "./types"; export function run(){ return value; }',
    "types.d.ts": "export declare const value: number;",
  });
  assert.throws(() => compileProgram(path.join(dir, "main.ts")), /No executable ESM source/);
});

test("the selected re-export stays live through initialization and repeated calls", t => {
  const image = build(t, {
    "main.ts": 'export {run} from "./entry.js";',
    "entry.js": `export function run() { return "old"; }
      run = () => { run = Math.abs.bind(null); return "new"; };`,
  });
  const result = run(image, "[]", "[-2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "new\n2\n");
});

test("side-effect-only files have independent lexical scopes and no type-only runtime edge", t => {
  const dir = project(t, {
    "main.ts": `import type {N} from "./types"; import "./a"; import "./b";
      export function run(): N { return 1; }`,
    "types.ts": 'throw Error("erased"); export type N = number;',
    "a.ts": "const local = 1;",
    "b.ts": "const local = 2;",
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  assert.equal(modules.length, 3);
  assert.ok(modules.every(m => !m.javascript.includes("erased")));
});

test("erased imports preserve entry reassignment during initialization and later calls", t => {
  const image = build(t, {
    "types.ts": "export type N = number;",
    "main.ts": `import type { N } from "./types";
      export function run(): N { return 0; }
      // @ts-expect-error Exercise legal JS function reassignment.
      run = () => { run = () => 2; return 1; };`,
  });
  const result = run(image, "[]", "[]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "1\n2\n");
});

test("non-callable replacement of the single-module entry throws on the next call", t => {
  const image = build(t, {
    "main.ts": `export function run() {
      // @ts-expect-error Exercise legal JS function reassignment.
      run = null;
      return 1;
    }`,
  });
  const result = run(image, "[]", "[]");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TypeError: Entry is not callable/);
});

test("only runtime evaluation can execute application code beside class declarations", t => {
  for (const effect of [
    'throw new Error("ran");',
    'class D { static x = new Bomb(); }',
    'class D { [new Bomb().key]() {} }',
    'class D extends new Bomb().parent {}',
    'class D { static { throw new Error("ran"); } }',
  ]) {
    const image = build(t, {
      "main.ts": `export class C { x = 1; }
        class Bomb {
          key = "a" as const;
          parent = C;
          constructor() { throw new Error("ran"); }
        }
        ${effect}
        export function run() { return new C().x; }`,
    });
    const result = run(image);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Error: ran/);
  }
});

test("reject dynamic imports inside nested functions in entries and dependencies", t => {
  for (const entry of [true, false]) {
    const dynamic = 'export function run() { return () => import("./dep"); }';
    const dir = project(t, {
      "main.ts": entry ? dynamic : 'export {run} from "./nested";',
      "nested.ts": dynamic, "dep.ts": "export const x = 1;",
    });
    assert.throws(() => compileProgram(path.join(dir, "main.ts")), /Dynamic import\(\) is unsupported/);
  }
  const image = build(t, {
    "main.ts": 'export function run(): import("./types").N { return 7; }',
    "types.ts": "export type N = number;",
  });
  assert.equal(run(image).stdout, "7\n");
});

test("dot and double-dot imports resolve to the adjacent and parent directory indices", t => {
  const image = build(t, {
    "main.ts": 'export {run} from "./sub/app";',
    "sub/app.ts": 'import {a} from "."; import {b} from ".."; export function run(){return a+b}',
    "sub/index.ts": "export const a = 2;",
    "index.ts": "export const b = 3;",
  });
  assert.equal(run(image).stdout, "5\n");
});

test("compiler host rejects malformed optional site paths", () => {
  const host = path.resolve(import.meta.dirname, "../v8/out/x64.release/runtime/tlcompile");
  for (const sites of [42, "a\0b"]) {
    const result = spawnSync(host, ["-e", `Turbolight.emitAot(() => 1, "unused", ${JSON.stringify(sites)})`],
      { encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /string paths|Invalid Turbolight artifact or sites path/);
  }
});

for (const layout of ["direct", "barrel"]) {
  for (const profile of ["--frozen-intrinsics", "--compat"]) {
    test(`relocated ${layout} numeric chain distinguishes two import slots numbered -1 (${profile})`, t => {
      const dir = project(t, {});
      const input = path.resolve(import.meta.dirname, `../benchmarks/chain-${layout}/fixture.ts`);
      const image = relocate(dir, input, profile);
      const result = run(image, "[3,2]", '[2,"3"]', "[4,-1]");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "17\n19\n18\n");
      assert.match(result.stderr, /inlinees=2\b/);
      assert.match(result.stderr, /initializer_native=1/);
      checkRecovery(parseTrace(result.stderr, 3), {
        attached: [true, false, false], execution: ["native", { recovery: "v8" }, "ignition"],
        helpers: [[], [{ name: "lengthSquared", recovery: "v8" }], []],
      });
    });
  }
}

test("linked object shapes follow imported declarations and structural types in both directions", t => {
  const dir = project(t, {
    "types.ts": `throw Error("type-only");
      export interface Point { x: number; y: number }
      export type Pair = { a: number; b: number };`,
    "main.ts": `import type { Point, Pair } from "./types";
      import { point, read, structural } from "./lib";
      export function run(n: number) {
        const pair: Pair = { b: n, a: n };
        const p: Point = point(n);
        return p.x + read(pair) + structural({ j: n, i: n });
      }`,
    "lib.ts": `import type { Point, Pair } from "./types";
      export function point(n: number): Point { return { y: n, x: n }; }
      export function read(p: Pair) { return p.a; }
      export function structural(p: { i: number; j: number }) { return p.i; }`,
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  assert.equal(modules.length, 2);
  const loads = modules.flatMap(m => m.ir.functions.flatMap(f =>
    f.sites.filter(s => s.kind === "load").map(s => [s.key, s.receiverShape])));
  assert.deepEqual(loads, [["x", "y,x"], ["a", "b,a"], ["i", "j,i"]]);
  assert.equal(run(relocate(dir, path.join(dir, "main.ts")), "[4]").stdout, "12\n");
});

test("identically positioned interface declarations keep independent layouts", t => {
  const source = fields => `interface Point { x: number; y: number }
    export function read(n: number) {
      const p: Point = { ${fields} };
      return p.x;
    }`;
  const dir = project(t, {
    "main.ts": `import { read as a } from "./a"; import { read as b } from "./b";
      export function run(n: number) { return a(n) + b(n); }`,
    "a.ts": source("x: n, y: n"), "b.ts": source("y: n, x: n"),
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  const layouts = modules.slice(1).map(m => m.ir.functions[0].sites.find(s => s.kind === "load").receiverShape);
  assert.deepEqual(layouts.sort(), ["x,y", "y,x"]);
});

function explainGraph(t, sources, flags = []) {
  const dir = project(t, sources);
  const output = path.join(dir, "build");
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "compile.mjs"),
    "--diagnostics", "--explain", ...flags, path.join(dir, "main.ts"), "--module", "run", "[]", output],
    { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const { version, events } = JSON.parse(fs.readFileSync(path.join(output, "diagnostics.json")));
  assert.equal(version, 1);
  const bindings = events.filter(e => e.kind === "binding" && e.root === 0)
    .map(e => ({ load: `${e.caller}:${e.operand}`, declaration: `${e.module}:${e.slot}`,
      extent: `${e.start}-${e.end}`, predictions: e.predictions }));
  return { bindings, events, diagnostics: result.stderr, image: path.join(output, "app.tli") };
}

function checkBindingWork(events, modules, functions) {
  for (const [kind, key, count] of [
    ["decoded-module", "module", modules],
    ["bound-function", "id", functions],
    ["emission", "id", functions],
  ]) {
    const records = events.filter(event => event.kind === kind);
    assert.equal(records.length, count, kind);
    assert.equal(new Set(records.map(e => e[key])).size, count, kind);
  }
}

for (const shape of ["chain", "star"]) {
  test(`binding a ${shape} without inlining visits each import once`, t => {
    const count = 16;
    const files = {};
    for (let i = 0; i < count; ++i) {
      const imports = [], calls = [];
      const end = shape === "chain" ? Math.min(count, i + 2) : i ? i : count;
      for (let j = i + 1; j < end; ++j) {
        imports.push(`import { f${j} } from "./m${j}";`);
        calls.push(`f${j}(x)`);
      }
      files[i ? `m${i}.ts` : "main.ts"] = `${imports.join("\n")}
        export function ${i ? "f" + i : "run"}(x: number): number {
          return ${calls.join(" + ") || "x"} + 1;
        }`;
    }
    const { events, image } = explainGraph(t, files, ["--no-inline"]);
    checkBindingWork(events, count, count * 2); // Initializers and exports.
    const loads = events.filter(e => e.kind === "binding").map(e => [e.caller, e.operand].join(":"));
    assert.equal(loads.length, count - 1);
    assert.equal(new Set(loads).size, count - 1);
    const result = run(image, "[0]");
    assert.equal(result.stdout, count + "\n", result.stderr);
  });
}

test("deep inline candidates stop at the bytecode budget and retain the remaining calls", t => {
  const count = 48;
  const files = {};
  for (let i = 0; i < count; ++i) {
    const leaf = i + 1 === count;
    files[i ? `m${i}.ts` : "main.ts"] = `
      ${leaf ? "" : `import { run as next } from "./m${i + 1}";`}
      export function run(x: number): number {
        return ${leaf ? "x" : "next(x)"} + 1 + 2 + 3 + 4 + 5 + 6;
      }`;
  }
  const { bindings, events, image } = explainGraph(t, files);
  checkBindingWork(events, count, 2 * count);
  assert.ok(bindings.length > 1 && bindings.length < count - 1, bindings.length);
  const result = run(image, "[0]", "[1]");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /inlinees=[1-9]/);
  assert.equal(result.stdout, `${count * 21}\n${count * 21 + 1}\n`);
});

test("direct emissions share verified bytecode and keep each caller's field demand", t => {
  const { diagnostics, events, image } = explainGraph(t, {
    "main.ts": `export function pack(x: number) { return {a:x, b:x+1, c:x+2}; }
      export function left(x: number) { return pack(x).a; }
      export function right(x: number) { return pack(x).b; }
      export function run(x: number) { return [left(x), right(x)].join("/"); }`,
  }, ["--no-inline"]);
  checkBindingWork(events, 1, 5);
  const masks = [...diagnostics.matchAll(/field-demand=(\d+)/g)].map(m => m[1]);
  assert.deepEqual(masks.sort(), ["010", "100"], diagnostics);
  const result = run(image, "[3]", '["x"]', "[5]");
  assert.equal(result.stdout, "3/4\nx/x1\n5/6\n", result.stderr);
});

test("linked predictions follow both -1 loads through a barrel and stop on a cycle", t => {
  const { bindings, events, image } = explainGraph(t, {
    "main.ts": `import { next } from "./barrel";
      export function run(n: number): number { return n <= 0 ? 1 : next(n - 1); }`,
    "barrel.ts": 'export * from "./step";',
    "step.ts": `import { run } from "./main";
      export function next(n: number): number { return run(n) * 2; }`,
  });
  assert.deepEqual(bindings.map(b => [b.load, b.declaration]), [["0:-1", "2:0"], ["2:-1", "0:0"]]);
  assert.ok(bindings.every(b => b.predictions > 0));
  assert.ok(events.some(e => e.kind === "inline" && e.root === 0 && e.module === 2));
  const result = run(image, "[3]");
  assert.equal(result.stdout, "8\n");
  assert.match(result.stderr, /inlinees=[1-9]/);
});

test("direct and re-exported defaults share one declaration while identical modules stay distinct", t => {
  const fn = "export default function fn(n: number) { return n * 2; }";
  const { bindings, image, diagnostics } = explainGraph(t, {
    "main.ts": `import { shared } from "./star";
      import alias from "./impl";
      import other from "./other";
      export function run(n: number) { return shared(n) + alias(n) + other(n); }`,
    "star.ts": 'export * from "./barrel";',
    "barrel.ts": 'export {default as shared} from "./impl";',
    "impl.ts": fn, "other.ts": fn,
  });
  assert.equal(bindings.length, 3);
  assert.equal(new Set(bindings.map(b => b.load)).size, 3);
  assert.equal(new Set(bindings.map(b => b.extent)).size, 1);
  assert.equal(bindings[0].declaration, bindings[1].declaration);
  assert.notEqual(bindings[0].declaration, bindings[2].declaration);
  assert.match(diagnostics, /stable-call=fn /);
  const result = run(image, "[3]");
  assert.equal(result.stdout, "18\n");
  assert.match(result.stderr, /inlinees=2\b/);
});

test("an inferred producer supplies a structural fallback for an imported interface", t => {
  const dir = project(t, {
    "main.ts": `import { read } from "./read";
      export function run(n: number) { const p = { y: n, x: n }; return read(p); }`,
    "types.ts": "export interface Point { x: number; y: number }",
    "read.ts": `import type { Point } from "./types";
      export function read(p: Point) { return p.x; }`,
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  assert.equal(modules[1].ir.functions[0].sites.find(s => s.kind === "load").receiverShape, "y,x");
});

test("linked prediction discovery rejects a foreign table for the wrong source", t => {
  const dir = project(t, {});
  const sources = [
    ["main.mjs", 'import { f } from "./dep.mjs"; export function run(n) { return f(n); }'],
    ["dep.mjs", "export function f(n) { return n * 2; }"],
  ];
  const paths = sources.map(([name]) => path.join(dir, name));
  for (const file of paths) fs.writeFileSync(file + ".sites", encodeSites(sources[0][1], []));
  const host = path.resolve(import.meta.dirname, "../v8/out/x64.release/runtime/tlcompile");
  const result = spawnSync(host, [...nativeFlags, "-e",
    `Turbolight.compileGraph(${JSON.stringify(sources)}, true, ${JSON.stringify(paths)})`],
    { encoding: "utf8" });
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /Invalid Turbolight sites for linked module/);
});

for (const profile of ["--frozen-intrinsics", "--compat"]) {
  test(`foreign deopt restores private state, captures and handlers once (${profile})`, t => {
    const dir = project(t, {
      "main.ts": `import { mid } from "./mid";
        export function run(n: number) { return mid(n); }`,
      "mid.ts": `import { step } from "./outer";
        export function mid(n: number) {
          try { return step(n); } catch { return "caught"; }
        }`,
      "outer.ts": 'export * from "./inner";',
      "inner.ts": 'export {default as step} from "./leaf";',
      "leaf.ts": `import * as ns from "./config";
        let count = 0;
        export default function step(n: number) {
          const seen = ++count;
          const value = () => seen;
          const sum = n + ns.bias;
          if (sum < 0) throw Error("bad");
          return value() + ":" + sum;
        }`,
      "config.ts": "export const bias = 2;",
    });
    // The string addition recovers locally. The relational comparison still
    // deoptimizes in the inlined foreign frame before the throw.
    const result = run(relocate(dir, path.join(dir, "main.ts"), profile), "[1]", '["-1"]', "[3]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1:3\ncaught\n3:5\n");
    assert.match(result.stderr, /inlinees=[2-9]\b/);
    checkRecovery(parseTrace(result.stderr, 3), { attached: [true, false, false],
      execution: ["native", { recovery: "v8" }, "ignition"] });
  });

  for (const policy of ["--unboxed-calls", "--no-inline"]) {
    test(`a foreign private target can change during argument evaluation (${profile} ${policy})`, t => {
      const { image, diagnostics } = explainGraph(t, {
        "main.ts": `import { add, swap, count } from "./lib";
          export function run(x: number, change: boolean) {
            return [add(swap(x, change)), count()].join("/");
          }`,
        "lib.ts": `let calls = 0;
          export function add(x: number) { return x + 1; }
          const original = add;
          export function count() { return calls; }
          export function swap(x: number, change: boolean) {
            ++calls;
            // @ts-expect-error Mutable function declaration in JS.
            if (change) add = add === original ? (v: number) => v * 10 : original;
            return x;
          }`,
      }, [profile, policy]);
      assert.match(diagnostics, /guard-call=add /);
      assert.match(diagnostics, /unboxed-call=add /);
      assert.match(diagnostics, /region-fallback=call function=run /);
      const result = run(image, "[1,false]", '["4",true]', "[3,true]", "[4,false]");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "2/1\n41/2\n30/3\n5/4\n");
      checkRecovery(parseTrace(result.stderr, 4), { nativePrefix: 4, execution: "native" });
    });
  }

  test(`foreign call uses the captured target before a swapping argument (${profile})`, t => {
    const dir = project(t, {
      "main.ts": `import { add, swap } from "./lib";
        export function run(n: number) { return add(swap(n)); }`,
      "lib.ts": `export function add(x: number) { return x + 1; }
        export function swap(n: number) {
          // @ts-expect-error Mutable function declaration in JS.
          add = (x: number) => x * 10;
          return n;
        }`,
    });
    const result = run(relocate(dir, path.join(dir, "main.ts"), profile), "[2]", "[3]", "[4]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "3\n30\n40\n");
    assert.match(result.stderr, /inlinees=2\b/);
    checkRecovery(parseTrace(result.stderr, 3), { attached: [true, false, false],
      execution: ["native", { recovery: "v8" }, "ignition"] });
  });
}

test("unobserved nested writes and direct eval keep foreign identity guards", t => {
  for (const change of ['eval("inc = () => 42")', "inc = () => 42"]) {
    const { image, diagnostics } = explainGraph(t, {
      "main.ts": `import { inc, update } from "./lib";
        export function run(n: number) { if (n < 0) update(); return inc(n); }`,
      "lib.ts": `export function inc(x: number) { return x + 1; }
        export function update() {
          const replace = () => {
            // @ts-ignore Exercise JS binding assignment.
            ${change};
          };
          replace();
        }`,
    });
    assert.match(diagnostics, /guard-call=inc /);
    const result = run(image, "[1]", "[-1]", "[4]");
    assert.equal(result.stdout, "2\n42\n42\n", result.stderr);
  }
});

test("linked summaries propagate reads, mutations and escape through a cycle", t => {
  const dir = project(t, {
    "main.ts": `import { even } from "./lib";
      export function run(p: {x:number}, n:number): number {
        if (n) return even(p,n-1);
        return p.x;
      }`,
    "lib.ts": `import { run } from "./main";
      let saved: {x:number};
      export function even(p: {x:number}, n:number): number {
        saved = p;
        p.x++;
        return run(p,n);
      }`,
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  for (const unit of modules) {
    const param = unit.ir.functions[0].parameters[0];
    assert.deepEqual(param.reads, ["x"]);
    assert.deepEqual(param.writes, ["x"]);
    assert.ok(param.effects.includes("publish"));
  }
});

for (const flags of [[], ["--no-inline"]]) {
  test(`linked temporary arguments stay virtual and recover on replacement (${flags.join() || "inline"})`, t => {
    const dir = project(t, {
      "main.ts": `import { score, replace } from "./barrel";
        import * as ns from "./barrel";
        export function run(n: number, y: number) {
          if (!n) return Object.keys(ns).join();
          if (n < 0) replace();
          let s = 0;
          for (let i = 0; i < Math.abs(n); ++i) s += score({y:y,x:i});
          return s;
        }`,
      "barrel.ts": 'export * from "./lib";',
      "lib.ts": `type P = { x: number, y: number };
        export function score(p: P) { return p.x * p.x + p.y * p.y; }
        export function replace() {
          // @ts-expect-error Replace the public function.
          score = (p: P) => Object.keys(p).join() === "y,x" ? p.y + 100 : 0;
        }`,
    });
    const result = run(relocate(dir, path.join(dir, "main.ts"), ...flags),
      "[1000,3]", "[-1,4]", "[2,1]", "[0,1]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "332842500\n104\n202\nreplace,score\n");
    assert.match(result.stderr, flags.length ? /inlinees=0\b/ : /inlinees=[1-9]/);
    assert.equal(result.stderr.match(/^young_bytes=(\w+)$/m)?.[1], "0", result.stderr);
    checkRecovery(parseTrace(result.stderr, 4), { attached: [true, false, false, false],
      execution: ["native", { recovery: "v8" }, "ignition", "ignition"] });
  });
}

test("foreign direct eval keeps the ordinary frame and its arguments", t => {
  const { diagnostics, image } = explainGraph(t, {
    "main.ts": 'import { read } from "./lib"; export function run(n: number) { return read(n); }',
    "lib.ts": 'export function read(x: number) { return eval("arguments[0] + x"); }',
  });
  assert.match(diagnostics, /ordinary-call=0:-1 reason=unsupported-frame/);
  const result = run(image, "[4]");
  assert.equal(result.stdout, "8\n", result.stderr);
  assert.match(result.stderr, /inlinees=0\b/);
});

test("foreign private state rejects a damaged context owner", t => {
  const image = build(t, {
    "main.ts": 'import { inc } from "./lib"; export function run(n: number) { return inc(n); }',
    "lib.ts": "export function inc(x: number) { return x + ++count; } let count = 0;",
  });
  const result = run(image, "[1]", "[1]");
  assert.equal(result.stdout, "2\n3\n");
  assert.match(result.stderr, /inlinees=1\b/);
  const bytes = fs.readFileSync(image);
  const source = bytes.indexOf("export function inc(");
  assert.ok(source >= 0);
  const ref = Buffer.alloc(17);
  ref[0] = 42; // ExportRelative
  ref.writeUInt32LE(1, 1);
  ref.writeUInt32LE(bytes.indexOf("(", source) - source, 9);
  ref.writeUInt32LE(bytes.indexOf("}", source) + 1 - source, 13);
  const offset = bytes.indexOf(ref);
  assert.ok(offset > 0);
  bytes.writeUInt32LE(99, offset + 1);
  createHash("sha256").update(bytes.subarray(0, -32)).digest().copy(bytes, bytes.length - 32);
  fs.writeFileSync(image, bytes);
  const rejected = run(image);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Invalid linked context owner/);
});

test("relocated inlinees call the private helper in their own module", t => {
  const library = initial => `let count = ${initial};
    function next(x: number) { return x + ++count; }
    export function f(x: number) { return next(x); }`;
  const image = build(t, {
    "main.ts": `import { f as left } from "./left";
      import { f as right } from "./right";
      const first = left(0);
      export function run(x: number) { return [first, left(x), right(x)].join(); }`,
    "left.ts": library(10), "right.ts": library(20),
  });
  const result = run(image, "[1]", "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11,13,22\n11,15,24\n");
  assert.match(result.stderr, /initializer_native=1/);
  assert.match(result.stderr, /inlinees=2\b/);
});

for (const flag of ["--no-inline", "--unboxed-calls"]) {
  test(`an imported result allocates only on publication (${flag})`, t => {
    const dir = project(t, {
      "main.ts": `import { create as make } from "./barrel";
        type P = { x: number, y: number };
        let saved: P;
        export function send(p: P) { saved = p; p.x += 1; }
        export function run(n: number) {
          let sum = 0;
          for (let i = 0; i < n; ++i) {
            const p = make(i);
            if (i === 2) send(p);
            sum += p.x + p.y;
          }
          return sum + saved.x;
        }`,
      "barrel.ts": 'export { point as create } from "./lib";',
      "lib.ts": "export function point(x: number) { return { x: x + 1, y: x * 2 }; }",
    });
    const result = run(relocate(dir, path.join(dir, "main.ts"), flag), "[1000]", "[3000]");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1499505\n13498505\n");
    const bytes = [...result.stderr.matchAll(/young_bytes=(\w+)/g)].map(m => Number(m[1]));
    assert.equal(bytes.length, 2);
    assert.ok(bytes[0] > 0 && bytes[0] < 100 && bytes[1] === bytes[0], result.stderr);
    checkRecovery(parseTrace(result.stderr, 2), { nativePrefix: 2, execution: "native" });
  });
}

for (const annotation of ["", ": Point"]) {
  test(`published ${annotation ? "declared" : "inferred"} literals stay native across declared consumers`, t => {
    for (const flags of [[], ["--no-inline"], ["--no-scalar-calls"]]) {
      const dir = project(t, {
        "main.ts": `import { publish, read, type Point } from "./lib";
          export function run(x: number, send: boolean) {
            const p${annotation} = { x, y: x };
            if (send) publish(p);
            return p.x + read();
          }`,
        "lib.ts": `export type Point = { x:number, y:number };
          let saved: Point | undefined;
          export function publish(p: Point) { saved = p; p.x += 1; }
          export function read() { return saved ? saved.x : 0; }`,
      });
      const result = run(relocate(dir, path.join(dir, "main.ts"), ...flags),
        "[1,true]", "[3,false]", "[4,true]");
      assert.equal(result.stdout, "4\n5\n10\n", result.stderr);
      checkRecovery(parseTrace(result.stderr, 3), { nativePrefix: 3, execution: "native" });
    }
  });
}

test("bytecode field demand follows linked declarations with identical extents", t => {
  const producer = "export function pack(x: number) { return {a:x, b:x+1, c:x+2}; }";
  const files = {
    "main.ts": `import { pack as left } from "./a";
      import { pack as right } from "./b";
      export function run(x: number) {
        const v = left(x);
        return v["a"] + left(x).c + right(x)!.b;
      }`,
    "a.ts": producer, "b.ts": producer,
  };
  for (const prune of [true, false]) {
    const { diagnostics, image } = explainGraph(t, files,
      prune ? ["--no-inline"] : ["--no-inline", "--no-field-pruning"]);
    const masks = [...diagnostics.matchAll(/field-demand=(\d+)/g)].map(m => m[1]);
    assert.deepEqual(masks.sort(), prune ? ["010", "101", "101"] : [], diagnostics);
    const result = run(image, "[2]", "[3]");
    assert.equal(result.stdout, "9\n12\n", result.stderr);
  }
});

test("published layouts follow direct parameter types and stay local to those declarations", t => {
  const dir = project(t, {
    "main.ts": `import { publish, type Point } from "./lib";
      export function make(x: number): Point { return { x, y:x }; }
      export function run(x: number, send: boolean) {
        const p = { x, y:x };
        if (send) publish(p);
      }`,
    "lib.ts": `export interface Point { x: number; y: number }
      interface Other { x: number; y: number }
      let saved: Point;
      export function publish(p: Point) { saved = p; }
      export function read() { return saved.x; }
      export function unrelated(x: number) {
        const q: Other = {y:x, x};
        return q.x;
      }`,
  });
  const { modules } = compileProgram(path.join(dir, "main.ts"));
  const loads = modules[1].ir.functions.flatMap(f => f.sites.filter(s => s.kind === "load"));
  assert.deepEqual(loads.map(s => s.receiverShape), ["x,y;x,y|TT", "y,x"]);
});

test("checker batches keep module-local bindings distinct across the file limit", async t => {
  const { Diagnostics } = await import("./diagnostics.ts");
  const files = {};
  for (let i = 0; i < 130; i++) {
    const type = i % 2 ? "number" : "string";
    const dependency = i === 129 ? "" : `import "./f${i + 1}";`;
    files[`f${i}.ts`] = `${dependency} export function f(x: ${type}) { return x + x; }`;
  }
  const dir = project(t, files);
  const report = new Diagnostics(dir);
  const { modules } = compileProgram(path.join(dir, "f0.ts"), report);
  assert.equal(modules.length, 130);
  assert.equal(report.phases.symbols.calls, 2);
  for (const [i, unit] of modules.entries()) {
    assert.equal(unit.ir.functions[0].sites[0].prediction, i % 2 ? "Number" : "String");
    assert.equal(unit.ir.exports[0].id, unit.ir.functions[0].id);
  }
});
