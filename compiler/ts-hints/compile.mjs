#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileUnit } from "./frontend.mjs";
import { encodeImage } from "./image.mjs";
import { generatedSites, encodeSites } from "./sites.mjs";

const [input, factory, member, json, output, ...extra] = process.argv.slice(2);
if (!output || extra.length) {
  console.error("Usage: compile.mjs <input.ts> <exported factory> <method> <JSON argument array> <new directory>");
  process.exit(1);
}
const args = JSON.parse(json);
if (!Array.isArray(args) || args.length > 65535) {
  throw new Error("Expected an array of up to 65535 factory arguments");
}

const host = fileURLToPath(new URL("../../v8/out/x64.release/runtime/tlcompile", import.meta.url));
const unit = compileUnit(input);
const { javascript, sourceMap, ir } = unit;
const sites = generatedSites(unit);
const dir = path.resolve(output);
fs.mkdirSync(dir);
const script = path.join(dir, "module.mjs");
const bindings = path.join(dir, "module.sites");
const native = path.join(dir, "entry.aot");
try {
  fs.writeFileSync(script, javascript);
  fs.writeFileSync(script + ".map", JSON.stringify(sourceMap));
  // Keep the harness separate so all engines execute the exact emitted module.
  fs.writeFileSync(path.join(dir, "load.mjs"),
    'import * as app from "./module.mjs";\nglobalThis.app = app;\n');
  fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify({ ...ir, generatedSites: sites }, null, 2) + "\n");
  fs.writeFileSync(bindings, encodeSites(javascript, sites));
  const env = { ...process.env, TURBOLIGHT_SITES_FILE: bindings };
  delete env.TURBOLIGHT_HINTS_FILE;
  // V8 validates the runtime flag hash when deserializing. Build the eager
  // cache with the deployment flags, without running module initialization.
  const cache = path.join(dir, "module.cache");
  execFileSync(host, [
    "--no-sparkplug", "--no-maglev", "--no-turbofan",
    "--no-use-ic", "--no-concurrent-recompilation", "--regexp-interpret-all", "-e",
    "writeFile(arguments[1], Turbolight.cacheModule(read(arguments[0])));",
    "--", script, cache,
  ], { stdio: "inherit", env });
  execFileSync(host, [
    "--no-enable-lazy-source-positions", "--minimum-invocations-before-optimization=0", "--no-concurrent-recompilation",
    "--module", path.join(dir, "load.mjs"), "-e", `
      const [factory, member, args, output] = globalThis.arguments;
      if (!Object.hasOwn(app, factory)) throw new Error("Missing factory export");
      const instance = app[factory](...JSON.parse(args));
      const closure = Object.getOwnPropertyDescriptor(instance, member)?.value;
      if (typeof closure !== "function")
        throw new Error("Missing closure");
      Turbolight.emitAot(closure, output);
    `, "--", factory, member, json, native,
  ], { stdio: "inherit", env });
  fs.writeFileSync(path.join(dir, "app.tli"), encodeImage({
    javascript, factory, member, json,
    bytecode: fs.readFileSync(cache),
    native: fs.readFileSync(native),
  }));
  fs.unlinkSync(cache);
  fs.unlinkSync(bindings);
} catch (error) {
  fs.rmSync(dir, { recursive: true, force: true });
  throw error;
}
