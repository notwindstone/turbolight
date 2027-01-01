import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheFlags } from "./flags.ts";
import { checkRecovery, parseTrace } from "./recovery.mjs";

export const root = path.resolve(import.meta.dirname, "..");
export const host = path.join(root, "v8/out/x64.release/runtime/tlcompile");
export const frozenEnv = { ...process.env, TURBOLIGHT_FROZEN: "1" };

export function compileFixture(t, source, mode, names, options = [], filename = "test.ts") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-functions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, filename);
  const output = path.join(dir, "build");
  fs.writeFileSync(input, source);
  const build = spawnSync(process.execPath, [path.join(import.meta.dirname, "compile.mjs"), ...options,
    input, mode, names, "[]", output], { encoding: "utf8" });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const image = path.join(output, "app.tli");
  const ir = JSON.parse(fs.readFileSync(path.join(output, "module.ir.json")));
  const run = (...args) => spawnSync(path.join(root, "scripts/run_image.sh"),
    ["--trace", image, ...args], { encoding: "utf8" });
  return { image, ir, run, diagnostics: build.stderr };
}

// Entry execution and continued attachment are separate from helper exits.
// Supply per-call helper lists to check their exact order, including empty lists.
export function checkEntryExecution(result, execution, helpers) {
  assert.equal(result.status, 0, result.stderr);
  const trace = parseTrace(result.stderr, execution.length);
  checkRecovery(trace, { nativePrefix: execution.length, execution, helpers });
  return trace.calls;
}

export function checkNativeEntry(result, count, helpers) {
  checkEntryExecution(result, Array(count).fill("native"), helpers);
}

export function checkNativeEntryCalls(result, lines, helpers) {
  checkNativeEntry(result, lines.length, helpers);
  assert.equal(result.stdout, lines.join("\n") + "\n");
}

// An ordinary entry exit retires native code on the given one-based call.
// Keep invocation recovery and coordinated helper exits explicit at their sites.
export function checkRetirement(result, exitCall, count = exitCall) {
  const execution = [
    ...Array(exitCall - 1).fill("native"), { recovery: "v8" }, ...Array(count - exitCall).fill("ignition"),
  ];
  assert.equal(result.status, 0, result.stderr);
  checkRecovery(parseTrace(result.stderr, count), {
    attached: execution.map((_, i) => i < exitCall - 1), execution,
  });
}

export function enableGcForImage(image, env = frozenEnv) {
  // Change only the bytecode cache for the GC-enabled host. Retain the
  // original native bodies, positions and linked module recipe.
  const bytes = fs.readFileSync(image);
  let offset = 8;
  for (let i = 0; i < 4; ++i) offset += 4 + bytes.readUInt32LE(offset);
  const cache = image + ".cache";
  execFileSync(host, [...cacheFlags, "--expose-gc", "-e",
    "writeFile(arguments[1], Turbolight.cacheModule(read(arguments[0])))",
    "--", path.join(path.dirname(image), "module.mjs"), cache], { env });
  const replacement = fs.readFileSync(cache);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(replacement.length);
  const payload = Buffer.concat([bytes.subarray(0, offset), length, replacement,
    bytes.subarray(offset + 4 + bytes.readUInt32LE(offset), -32)]);
  fs.writeFileSync(image, Buffer.concat([payload, createHash("sha256").update(payload).digest()]));
}
