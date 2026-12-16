#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compileUnit, reachableExports } from "./frontend.ts";
import { at } from "./ir.ts";
import { encodeImage } from "./image.ts";
import { prepareSites, encodeSites } from "./sites.ts";

export interface CliOptions {
  input: string;
  factory: string;
  names: string[];
  json: string;
  output: string;
  direct: boolean;
  frozen: boolean;
  explain: boolean;
  inline: boolean;
  scalarCalls: boolean;
  unboxed: boolean;
  closedCalls: boolean;
  privateBuffers: boolean;
  keepZeroing: boolean;
  fieldPruning: boolean;
  host: string;
}

const USAGE =
  "Usage: compile.mjs [--host <path>] [--no-field-pruning] [--compat|--frozen-intrinsics] [--explain] [--private-buffers|--no-private-buffers] [--keep-buffer-zeroing] [--no-inline] [--no-scalar-calls] [--unboxed-calls|--no-unboxed-calls] <input.ts> <exported factory|--module> <entry[,helper...]> <JSON argument array> <new directory>";

const DEFAULT_HOST = fileURLToPath(new URL("../v8/out/x64.release/runtime/tlcompile", import.meta.url));

export function parseCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: true,
    options: {
      host: { type: "string" },
      module: { type: "boolean", default: false },
      compat: { type: "boolean", default: false },
      "frozen-intrinsics": { type: "boolean", default: false },
      explain: { type: "boolean", default: false },
      "private-buffers": { type: "boolean", default: false },
      "no-private-buffers": { type: "boolean", default: false },
      "keep-buffer-zeroing": { type: "boolean", default: false },
      "no-field-pruning": { type: "boolean", default: false },
      "no-inline": { type: "boolean", default: false },
      "no-scalar-calls": { type: "boolean", default: false },
      "unboxed-calls": { type: "boolean", default: false },
      "no-unboxed-calls": { type: "boolean", default: false },
    },
  });
  const frozen = !values.compat;
  if (values["private-buffers"] && values["no-private-buffers"]) {
    throw new Error("Conflicting private buffer options");
  }
  if (!frozen && values["frozen-intrinsics"]) throw new Error("Conflicting intrinsics profiles");
  if (values["unboxed-calls"] && (values["no-unboxed-calls"] || values["no-scalar-calls"])) {
    throw new Error("Conflicting scalar call options");
  }
  const direct = values.module;
  let input: string | undefined;
  let factory: string | undefined;
  let member: string | undefined;
  let json: string | undefined;
  let output: string | undefined;
  if (direct) {
    if (positionals.length !== 4) throw new Error(USAGE);
    [input, member, json, output] = positionals;
    factory = "--module";
  } else {
    if (positionals.length !== 5) throw new Error(USAGE);
    [input, factory, member, json, output] = positionals;
  }
  if (!input || !factory || !member || !json || !output) throw new Error(USAGE);
  const names = member.split(",");
  if (names.some(name => !name) || new Set(names).size !== names.length || names.length > 4096) {
    throw new Error("Expected unique function names");
  }
  const args: unknown = JSON.parse(json);
  if (!Array.isArray(args) || args.length > 65535) {
    throw new Error("Expected an array of up to 65535 factory arguments");
  }
  if (direct && args.length) throw new Error("Module mode requires []");
  const unboxed = values["unboxed-calls"] || (values["no-inline"] && !values["no-unboxed-calls"]);
  const host = values.host ?? env.TURBOLIGHT_COMPILE_HOST ?? DEFAULT_HOST;
  return {
    input,
    factory,
    names,
    json,
    output,
    direct,
    frozen,
    explain: values.explain,
    privateBuffers: !values["no-private-buffers"],
    keepZeroing: values["keep-buffer-zeroing"],
    inline: !values["no-inline"],
    scalarCalls: !values["no-scalar-calls"],
    unboxed,
    closedCalls: direct && !values["no-scalar-calls"] && !values["no-unboxed-calls"],
    fieldPruning: !values["no-field-pruning"],
    host,
  };
}

export function buildImage(config: CliOptions) {
  const { input, factory, json, output, direct, frozen, explain, inline, scalarCalls, unboxed, fieldPruning, host } = config;
  const unit = compileUnit(input);
  const { sourceMap, ir } = unit;
  const names = direct ? reachableExports(ir, config.names) : [...config.names];
  const { sites, calls } = prepareSites(unit, names, direct && scalarCalls, unboxed, fieldPruning);
  const { javascript } = unit;
  if (names.length > 4096) throw new Error("Too many native functions");
  const dir = path.resolve(output);
  let createdDir = false;
  try {
    fs.mkdirSync(dir);
    createdDir = true;
    const script = path.join(dir, "module.mjs");
    const bindings = path.join(dir, "module.sites");
    const native = path.join(dir, "entry.aot");
    fs.writeFileSync(script, javascript);
    fs.writeFileSync(script + ".map", JSON.stringify(sourceMap));
    // Keep the harness separate so all engines execute the exact emitted module.
    fs.writeFileSync(path.join(dir, "load.mjs"),
      'import * as app from "./module.mjs";\nglobalThis.app = app;\n');
    fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify({ ...ir, frozenIntrinsics: frozen, nativeEntries: names, generatedSites: sites, generatedScalarCalls: calls }, null, 2) + "\n");
    fs.writeFileSync(bindings, encodeSites(javascript, sites, calls));
    const env: NodeJS.ProcessEnv = { ...process.env, TURBOLIGHT_SITES_FILE: bindings };
    delete env.TURBOLIGHT_HINTS_FILE;
    if (config.privateBuffers) env.TURBOLIGHT_PRIVATE_BUFFERS = "1";
    else delete env.TURBOLIGHT_PRIVATE_BUFFERS;
    if (config.keepZeroing) env.TURBOLIGHT_KEEP_ZEROING = "1";
    else delete env.TURBOLIGHT_KEEP_ZEROING;
    if (config.closedCalls) env.TURBOLIGHT_CLOSED_CALLS = "1";
    else delete env.TURBOLIGHT_CLOSED_CALLS;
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
      ...(direct && inline ? [] : ["--no-turbo-inlining"]),
      ...(direct ? [] : ["--module", path.join(dir, "load.mjs")]), "-e", `
        const [source, factory, names, args, output, evalModule] = globalThis.arguments;
        if (factory && !Object.hasOwn(app, factory)) throw new Error("Missing factory export");
        const instance = factory === ""
          ? Turbolight.cacheModule(read(source), output + ".init", evalModule === "1")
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
         direct && ir.classes?.length && ir.moduleCalls.length === 0 ? "1" : "0",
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
    if (createdDir) fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function main(argv = process.argv.slice(2)) {
  let config: CliOptions;
  try {
    config = parseCli(argv);
  } catch (error) {
    if (error instanceof Error && error.message === USAGE) {
      console.error(USAGE);
      process.exit(1);
    }
    throw error;
  }
  buildImage(config);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
