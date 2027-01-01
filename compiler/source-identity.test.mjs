import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildImage, parseCli } from "./compile.ts";
import { sidecarFlags } from "./flags.ts";

const root = path.resolve(import.meta.dirname, "..");

function compile(t, source, mode, ...flags) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-identity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.ts");
  const out = path.join(dir, "out");
  fs.writeFileSync(input, source);
  buildImage(parseCli([...flags, input, mode, "run", "[]", out]));
  const image = path.join(dir, "relocated.tli");
  fs.renameSync(path.join(out, "app.tli"), image);
  const result = spawnSync(path.join(root, "scripts/run_image.sh"), ["--trace", image, "[3]"],
    { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "4\n");
  assert.match(result.stderr, /call=1 dispatch=turbofan deopts=0/);
  checkSourceField(out);
  return out;
}

// Both V8 processes use the same encoder. Independently check the wire
// value for these simple functions with a single brace-delimited body.
function checkSourceField(out) {
  const js = fs.readFileSync(path.join(out, "module.mjs"), "utf8");
  const name = js.indexOf("function run(");
  assert.ok(name >= 0);
  const extent = js.slice(js.indexOf("(", name), js.indexOf("}", name) + 1);
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(extent)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  const entry = fs.readFileSync(path.join(out, "entry.aot"));
  assert.equal(entry.toString("ascii", 0, 8), "TLAOT001");
  let offset = 16; // Magic, format and architecture.
  offset += 4 + entry.readUInt32LE(offset) + 5 * 4; // V8 version and ABI.
  offset += 4 + entry.readUInt32LE(offset); // Function name.
  offset += 4 + 2 + 4 + 4 + 8; // Bytecode length, arguments, frame, register, hash.
  assert.equal(entry.readBigUInt64LE(offset), hash);
}

// The compatibility sidecar can be checked against a second source with
// identical bytecode. Vary only comments and keep the UTF-16 extents fixed.
function loadVariant(out, target, from, to, accepted) {
  const file = path.join(out, "module.mjs");
  const original = fs.readFileSync(file, "utf8");
  const variant = original.replace(from, to);
  assert.notEqual(variant, original);
  assert.equal(variant.length, original.length);
  fs.writeFileSync(file, variant);
  const result = spawnSync(path.join(root, "v8/out/x64.release/d8"), [
    ...sidecarFlags, "--module", "load.mjs",
    "-e", `const run = ${target};
      Turbolight.loadAot(run, "entry.aot");
      print(run(3), Turbolight.isOptimized(run));`,
  ], { cwd: out, encoding: "utf8" });
  fs.writeFileSync(file, original);
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  if (accepted) {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, "4 true\n");
  } else {
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Source checksum mismatch/);
  }
}

test("a nested native entry checks exactly its UTF-16 extent across multibyte source", t => {
  // With the pinned printer the first grape starts at byte 509 of
  // the extent. It shares a lead surrogate with the replacement.
  const fruit = "🍉".repeat(123) + "🍇" + "🍉".repeat(180);
  const out = compile(t, `/* 🐈 café */
    export function make() {
      function run(x: number) {
        /* ${fruit} */
        return x + 1; /* tail */
      }
      return { run };
    }`, "make", "--compat");
  loadVariant(out, "app.make().run", "🐈 café", "AB cafe", true);
  loadVariant(out, "app.make().run", "🍇", "🍈", false);
  loadVariant(out, "app.make().run", "tail", "Tail", false);
});

test("binding and native identity preserve NUL bytes in Latin-1 source", t => {
  const source = `export function run(x: number) {
    /* café\0inside */
    return x + 1;
  }`;
  compile(t, source, "--module");
  const out = compile(t, source, "--module", "--compat");
  loadVariant(out, "app.run", "\0", " ", false);
});
