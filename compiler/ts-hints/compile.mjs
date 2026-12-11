#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileUnit } from "./frontend.mjs";
import { legacyHints } from "./extract_hints.mjs";

const [input, factory, member, json, output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("Usage: compile.mjs <input.ts> <exported factory> <method> <JSON argument array> <new directory>");
  process.exit(1);
}
if (!Array.isArray(JSON.parse(json))) throw new Error("Factory arguments must be a JSON array");

const d8 = fileURLToPath(new URL("../../v8/out/x64.release/d8", import.meta.url));
const { javascript, sourceMap, ir } = compileUnit(input);
const dir = path.resolve(output);
fs.mkdirSync(dir);
const script = path.join(dir, "module.mjs");
const hints = path.join(dir, "module.hints");
const native = path.join(dir, "entry.aot");
try {
  fs.writeFileSync(script, javascript);
  fs.writeFileSync(script + ".map", JSON.stringify(sourceMap));
  // Keep the harness separate so all engines execute the exact emitted module.
  fs.writeFileSync(path.join(dir, "load.mjs"),
    'import * as app from "./module.mjs";\nglobalThis.app = app;\n');
  fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify(ir, null, 2) + "\n");
  fs.writeFileSync(hints, legacyHints(ir, input));
  execFileSync(d8, [
    "--minimum-invocations-before-optimization=0", "--no-concurrent-recompilation",
    "--module", path.join(dir, "load.mjs"), "-e", `
      const [factory, member, args, output] = globalThis.arguments;
      if (!Object.hasOwn(app, factory)) throw new Error("Missing factory export");
      const instance = app[factory](...JSON.parse(args));
      const closure = Object.getOwnPropertyDescriptor(instance, member)?.value;
      if (typeof closure !== "function")
        throw new Error("Missing closure");
      Turbolight.emitAot(closure, output);
    `, "--", factory, member, json, native,
  ], { stdio: "inherit", env: { ...process.env, TURBOLIGHT_HINTS_FILE: hints } });
  if (!fs.statSync(native).size) throw new Error("Empty native artifact");
  fs.unlinkSync(hints);
} catch (error) {
  fs.rmSync(dir, { recursive: true, force: true });
  throw error;
}
