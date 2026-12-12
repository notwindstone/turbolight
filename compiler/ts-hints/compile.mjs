#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileUnit, reachableExports } from "./frontend.mjs";
import { encodeImage } from "./image.mjs";
import { generatedSites, encodeSites } from "./sites.mjs";

const [input, factory, member, json, output, ...extra] = process.argv.slice(2);
if (!factory || !output || extra.length) {
  console.error("Usage: compile.mjs <input.ts> <exported factory|--module> <entry[,helper...]> <JSON argument array> <new directory>");
  process.exit(1);
}
const direct = factory === "--module";
let names = member.split(",");
if (names.some(name => !name) || new Set(names).size !== names.length || names.length > 4096)
  throw new Error("Expected unique function names");
const args = JSON.parse(json);
if (!Array.isArray(args) || args.length > 65535) {
  throw new Error("Expected an array of up to 65535 factory arguments");
}

if (direct && args.length) throw new Error("Module mode requires []");

const host = fileURLToPath(new URL("../../v8/out/x64.release/runtime/tlcompile", import.meta.url));
const unit = compileUnit(input);
const { javascript, sourceMap, ir } = unit;
if (direct) names = reachableExports(ir, names);
if (names.length > 4096) throw new Error("Too many native functions");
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
  fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify({ ...ir, nativeEntries: names, generatedSites: sites }, null, 2) + "\n");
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
    ...(direct ? [] : ["--no-turbo-inlining"]),
    ...(direct ? [] : ["--module", path.join(dir, "load.mjs")]), "-e", `
      const [source, factory, names, args, output] = globalThis.arguments;
      if (factory && !Object.hasOwn(app, factory)) throw new Error("Missing factory export");
      const instance = factory === ""
        ? Turbolight.cacheModule(read(source), output + ".init")
        : app[factory](...JSON.parse(args));
      const seen = new Set();
      for (const [index, name] of JSON.parse(names).entries()) {
        const closure = Object.getOwnPropertyDescriptor(instance, name)?.value;
        if (typeof closure !== "function" || seen.has(closure))
          throw new Error("Missing or duplicate closure " + name);
        seen.add(closure);
        Turbolight.emitAot(closure, index ? output + "." + index : output);
      }
    `, "--", script, direct ? "" : factory, JSON.stringify(names), json, native,
  ], { stdio: "inherit", env });
  fs.writeFileSync(path.join(dir, "app.tli"), encodeImage({
    javascript, factory, member: names[0], json, direct,
    initializer: direct ? fs.readFileSync(native + ".init") : undefined,
    siblings: names.slice(1).map((name, i) => ({
      name, code: fs.readFileSync(native + "." + (i + 1)),
    })),
    bytecode: fs.readFileSync(cache),
    native: fs.readFileSync(native),
  }));
  if (direct) fs.unlinkSync(native + ".init");
  names.slice(1).forEach((_, i) => fs.unlinkSync(native + "." + (i + 1)));
  fs.unlinkSync(cache);
  fs.unlinkSync(bindings);
} catch (error) {
  fs.rmSync(dir, { recursive: true, force: true });
  throw error;
}
