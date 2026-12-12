import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeImage } from "./image.mjs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const host = path.join(root, "v8/out/x64.release/runtime/tlcompile");
const flags = ["--no-sparkplug", "--no-maglev", "--no-turbofan",
    "--no-use-ic", "--no-concurrent-recompilation", "--regexp-interpret-all"];

test("deploy a standalone image, reconstruct state and deopt into cached bytecode", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.ts");
  const build = path.join(dir, "build");
  const image = path.join(dir, "relocated.tli");
  const fixture = fs.readFileSync(path.join(root, "benchmarks/milestone1/fixture.ts"), "utf8");
  fs.writeFileSync(input, fixture.replace("outer.value = initial;", "outer.value = initial + bias;")
    .replace("return { outer, run };", "return { outer, run, url: import.meta.url };")
    .replace("export interface MilestoneFixture {", "export interface MilestoneFixture { url: string;")
    + "\nconst bias = 0.25; // 🐈\n");
  execFileSync(process.execPath, [path.join(here, "compile.mjs"), input,
    "makeMilestoneFixture", "run", "[1]", build]);
  const exercise = `
    const native = arguments[0];
    const f = native ? Turbolight.loadImage(native) : app.makeMilestoneFixture(1);
    function tier(expected) {
      if (native && Turbolight.isOptimized(f.run) !== expected) throw Error("wrong tier");
    }
    if (native && !f.url.endsWith("relocated.tli")) throw Error("wrong module origin");
    tier(true);
    print(f.outer.value, f.run(1000, 0.01), f.outer.value);
    tier(true);
    print(f.run("5", 0.01), f.outer.value);
    tier(false);
    print(f.run(10, 0.25), f.outer.value);
    tier(false);
  `;
  const run = args => execFileSync(host, args, { cwd: dir, encoding: "utf8" });
  const expected = run(["--jitless", "--module", "build/load.mjs", "-e", exercise]);
  // Exposing gc changes the V8 cache tag. Produce matching test-only
  // bytecode while reusing exactly the same native section.
  run([...flags, "--expose-gc", "-e",
    'writeFile("gc.cache", Turbolight.cacheModule(read("build/module.mjs")))']);
  const gcImage = encodeImage({
    javascript: fs.readFileSync(path.join(build, "module.mjs")),
    factory: "makeMilestoneFixture", member: "run", json: "[1]",
    bytecode: fs.readFileSync(path.join(dir, "gc.cache")),
    native: fs.readFileSync(path.join(build, "entry.aot")),
  });
  fs.unlinkSync(path.join(dir, "gc.cache"));
  fs.renameSync(path.join(build, "app.tli"), image);
  fs.rmSync(build, { recursive: true });
  fs.unlinkSync(input);
  assert.deepEqual(fs.readdirSync(dir), ["relocated.tli"]);
  assert.equal(run([...flags, "-e", exercise, "--", image]), expected);
  assert.equal(run([...flags, "-e", `
    const a = Turbolight.loadImage(arguments[0]);
    const b = Turbolight.loadImage(arguments[0]);
    print(a.run(10, 0.01), b.outer.value, Turbolight.isOptimized(b.run));
  `, "--", image]).trim(), "10.999791120668457 1.25 true");
  assert.equal(execFileSync(path.join(root, "scripts/run_image.sh"), [image, "[10,0.01]"],
    { cwd: dir, encoding: "utf8" }).trim(), "10.999791120668457");

  const bytes = fs.readFileSync(image);
  fs.writeFileSync(image, gcImage);
  assert.equal(run([...flags, "--expose-gc", "-e", `
    const f = Turbolight.loadImage(arguments[0]);
    gc();
    f.run(3, 0.01);
    print(Turbolight.isOptimized(f.run));
    f.outer.extra = 2;
    gc();
    print(f.run(10, 0.01), Turbolight.isOptimized(f.run));
  `, "--", image]).trim(), "true\n10.269018698030777 false");

  function reject(data, pattern, options = flags) {
    fs.writeFileSync(image, data);
    const result = spawnSync(host, [...options, "-e", "Turbolight.loadImage(arguments[0])",
      "--", image], { cwd: dir, encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, pattern);
  }
  reject(bytes, /Incompatible Turbolight module bytecode/, []);
  reject(bytes.subarray(0, -1), /checksum mismatch/);
  const payload = bytes.subarray(0, -32);
  function changed(offset) {
    const copy = Buffer.from(payload);
    copy[offset] ^= 1;
    return Buffer.concat([copy, createHash("sha256").update(copy).digest()]);
  }
  reject(changed(0), /Invalid Turbolight image format/);
  let offset = 8;
  for (let i = 0; i < 4; ++i) offset += 4 + payload.readUInt32LE(offset);
  reject(changed(offset + 4), /Incompatible Turbolight module bytecode/);
  offset += 4 + payload.readUInt32LE(offset);
  reject(changed(offset + 4), /Invalid artifact magic/);
});

test("incomplete or asynchronous module graphs are rejected at build time", () => {
  for (const [source, error] of [
    ["import './missing.mjs';", /standalone module/],
    ["await 0;", /Top-level await/],
  ]) {
    const result = spawnSync(host, [...flags, "-e", "Turbolight.cacheModule(arguments[0])",
      "--", source], { encoding: "utf8" });
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, error);
  }
});
