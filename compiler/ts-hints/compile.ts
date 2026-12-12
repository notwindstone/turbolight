#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compileUnit, reachableExports } from "./frontend.ts";
import { at } from "./ir.ts";
import { encodeImage } from "./image.ts";
import { prepareSites, encodeSites } from "./sites.ts";

const argv = process.argv.slice(2);
const options = new Set<string>();
while (argv[0] && ["--no-field-pruning", "--compat", "--frozen-intrinsics", "--explain", "--no-inline", "--no-scalar-calls", "--unboxed-calls", "--no-unboxed-calls"].includes(argv[0])) {
  options.add(argv[0]);
  argv.shift();
}
const frozen = !options.has("--compat");
if (!frozen && options.has("--frozen-intrinsics")) throw new Error("Conflicting intrinsics profiles");
const explain = options.has("--explain");
const [input, factory, member, json, output, ...extra] = argv;
if (!input || !factory || !member || !json || !output || extra.length) {
  console.error("Usage: compile.mjs [--no-field-pruning] [--compat|--frozen-intrinsics] [--explain] [--no-inline] [--no-scalar-calls] [--unboxed-calls|--no-unboxed-calls] <input.ts> <exported factory|--module> <entry[,helper...]> <JSON argument array> <new directory>");
  process.exit(1);
}
const direct = factory === "--module";
let names = member.split(",");
if (names.some(name => !name) || new Set(names).size !== names.length || names.length > 4096)
  throw new Error("Expected unique function names");
const args: unknown = JSON.parse(json);
if (!Array.isArray(args) || args.length > 65535) {
  throw new Error("Expected an array of up to 65535 factory arguments");
}

if (direct && args.length) throw new Error("Module mode requires []");

const host = fileURLToPath(new URL("../../v8/out/x64.release/runtime/tlcompile", import.meta.url));
const unit = compileUnit(input);
const { sourceMap, ir } = unit;
if (direct) names = reachableExports(ir, names);
if (options.has("--unboxed-calls") &&
    (options.has("--no-unboxed-calls") || options.has("--no-scalar-calls")))
  throw new Error("Conflicting scalar call options");
const unboxed = options.has("--unboxed-calls") ||
  (options.has("--no-inline") && !options.has("--no-unboxed-calls"));
const { sites, calls } = prepareSites(unit, names, direct && !options.has("--no-scalar-calls"),
  unboxed, !options.has("--no-field-pruning"));
const { javascript } = unit;
if (names.length > 4096) throw new Error("Too many native functions");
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
  fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify({ ...ir, frozenIntrinsics: frozen, nativeEntries: names, generatedSites: sites, generatedScalarCalls: calls }, null, 2) + "\n");
  fs.writeFileSync(bindings, encodeSites(javascript, sites, calls));
  const env: NodeJS.ProcessEnv = { ...process.env, TURBOLIGHT_SITES_FILE: bindings };
  delete env.TURBOLIGHT_HINTS_FILE;
  if (frozen) env.TURBOLIGHT_FROZEN = "1";
  else delete env.TURBOLIGHT_FROZEN;
  delete env.TURBOLIGHT_EXPLAIN;
  if (explain) {
    env.TURBOLIGHT_EXPLAIN = "1";
    console.error(`intrinsics=${frozen ? "frozen" : "compatible"} entries=${names.join(",")}`);
    const returns = new Map<number, string>();
    for (const c of calls) {
      if (c.result) returns.set(c.result.span[0], c.inputs ? "return-aggregate" : "return-f64-pair");
    }
    for (const a of ir.allocations) {
      const mode = returns.get(a.span[0]) ??
        a.reason ?? a.entry ?? (a.unboxed ? ("inputs" in a ? "aggregate" : "f64") : "disabled");
      console.error(`allocation=${a.span.join("..")} scalar=${mode}`);
    }
    for (const { target, span, requires } of ir.builtinCalls) {
      console.error(`candidate=${target} span=${span.join("..")} requires=${requires.join(",")}`);
    }
  }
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
    ...(direct && !options.has("--no-inline") ? [] : ["--no-turbo-inlining"]),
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
    javascript, factory, member: at(names, 0), json, direct, frozen,
    ...(direct && { initializer: fs.readFileSync(native + ".init") }),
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
