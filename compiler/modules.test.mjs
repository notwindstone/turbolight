import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildImage, parseCli } from "./compile.ts";
import { compileProgram } from "./frontend.ts";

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
      export default function add(x: number) { return x + next(); }`,
    "state.ts": "let calls = 0; export function next() { return ++calls; }",
  });
  const result = run(image, "[1]", '["x"]', "[2]");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "2\nx2\n5\n");
  assert.match(result.stderr, /initializer_native=1/);
  assert.deepEqual([...result.stderr.matchAll(/call_ns=\d+ native=(\d)/g)].map(m => m[1]), ["1", "0", "0"]);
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
      assert.match(result.stderr, /initializer_native=1/);
      const firstCall = result.stderr.split("\n").find(line => line.startsWith("call_ns="));
      assert.match(firstCall, /native=1 feedback=0 unchanged=1/);
    });
  }
}
