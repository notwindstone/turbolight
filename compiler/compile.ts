#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { canPrepareClasses, compileProgram, compileUnit, reachableExports } from "./frontend.ts";
import { at, type Unit } from "./ir.ts";
import { encodeGraph, encodeImage } from "./image.ts";
import { prepareSites, encodeSites } from "./sites.ts";
import { cacheFlags, nativeFlags } from "./flags.ts";
import { entryAssignment, graphAssignment, parallelDriver } from "./parallel.ts";
import { Diagnostics, measure } from "./diagnostics.ts";

export interface CliOptions {
  input: string;
  factory: string;
  names: string[];
  json: string;
  output: string;
  direct: boolean;
  frozen: boolean;
  explain: boolean;
  diagnostics: boolean;
  inline: boolean;
  scalarCalls: boolean;
  unboxed: boolean;
  closedCalls: boolean;
  privateBuffers: boolean;
  keepZeroing: boolean;
  fieldPruning: boolean;
  jobs: number;
  host: string;
}

const USAGE =
  "Usage: compile.mjs [--jobs 1-4] [--host <path>] [--no-field-pruning] [--compat|--frozen-intrinsics] [--explain] [--diagnostics] [--private-buffers|--no-private-buffers] [--keep-buffer-zeroing] [--no-inline] [--no-scalar-calls] [--unboxed-calls|--no-unboxed-calls] <input.ts> <exported factory|--module> <entry[,helper...]> <JSON argument array> <new directory>";

const DEFAULT_HOST = fileURLToPath(new URL("../v8/out/x64.release/runtime/tlcompile", import.meta.url));

export function parseCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: true,
    options: {
      jobs: { type: "string" },
      host: { type: "string" },
      module: { type: "boolean", default: false },
      compat: { type: "boolean", default: false },
      "frozen-intrinsics": { type: "boolean", default: false },
      diagnostics: { type: "boolean", default: false },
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
  if (values.jobs !== undefined && !/^[1-4]$/.test(values.jobs)) throw new Error("Expected --jobs 1 through 4");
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
  const traceHints = env.TURBOLIGHT_TRACE_HINTS && !env.TURBOLIGHT_TRACE_HINTS.startsWith("0");
  return {
    input,
    factory,
    names,
    json,
    output,
    direct,
    frozen,
    explain: values.explain,
    diagnostics: values.diagnostics,
    privateBuffers: !values["no-private-buffers"],
    keepZeroing: values["keep-buffer-zeroing"],
    inline: !values["no-inline"],
    scalarCalls: !values["no-scalar-calls"],
    unboxed,
    closedCalls: direct && !values["no-scalar-calls"] && !values["no-unboxed-calls"],
    fieldPruning: !values["no-field-pruning"],
    // The diagnostics protocol describes a single ordered binding session.
    jobs: values.diagnostics || values.explain || traceHints ? 1 : Number(values.jobs ?? Math.min(4, availableParallelism())),
    host,
  };
}

// A new process for each phase keeps the cache tag independent of
// optimization flags. Clear inherited compiler inputs before selecting the
// current profile and give the optimizer sole ownership of the event file.
export function hostEnvironment(config: CliOptions, inherited: NodeJS.ProcessEnv,
                                sites?: string, diagnostics?: string) {
  const env = { ...inherited };
  delete env.TURBOLIGHT_HINTS_FILE;
  delete env.TURBOLIGHT_SITES_FILE;
  delete env.TURBOLIGHT_DIAGNOSTICS_FILE;
  if (sites) env.TURBOLIGHT_SITES_FILE = sites;
  if (diagnostics) env.TURBOLIGHT_DIAGNOSTICS_FILE = diagnostics;
  for (const [key, enabled] of Object.entries({
    TURBOLIGHT_FROZEN: config.frozen,
    TURBOLIGHT_EXPLAIN: config.explain,
    TURBOLIGHT_PRIVATE_BUFFERS: config.privateBuffers,
    TURBOLIGHT_KEEP_ZEROING: config.keepZeroing,
    TURBOLIGHT_CLOSED_CALLS: config.closedCalls,
  })) {
    if (enabled) env[key] = "1";
    else delete env[key];
  }
  return env;
}

function runHost(config: CliOptions, report: Diagnostics | undefined,
                 phase: "cacheProcess" | "nativeProcess", args: string[], sites?: string) {
  const native = phase === "nativeProcess";
  const flags = native
    ? [...nativeFlags, ...(config.direct && config.inline ? [] : ["--no-turbo-inlining"])]
    : cacheFlags;
  const env = hostEnvironment(config, process.env, sites, native ? report?.eventPath : undefined);
  measure(report, phase, () => execFileSync(config.host, [...flags, ...args], { stdio: "inherit", env }));
}

// Run in the compiler host. Never evaluate an application module here.
// Export slots include only local declarations, so aliases and re-exports
// cannot cause duplicate installations or early reads of lexical bindings.
const graphDriver = parallelDriver + `
  const [manifest, link, requested, assignment] = globalThis.arguments;
  const paths = JSON.parse(read(manifest));
  const sources = () => paths.map(([name, path]) => [name, read(path)]);
  // M1 hosts only link. Keep them usable for --previous-host comparisons.
  const emitGraph = Turbolight.compileGraph.length >= 3;
  const result = assignment && Turbolight.compileGraph.length >= 4
    ? emitParallel(assignment, {manifest})
    : emitGraph && link === "1"
      ? Turbolight.compileGraph(sources(), true, paths.map(([, path]) => path))
      : Turbolight.compileGraph(sources(), link === "1");
  if (link === "0") {
    result.forEach((cache, i) => writeFile(paths[i][1] + ".cache", cache));
  } else {
    const [exports, rows] = result;
    const entries = new Set();
    for (const name of JSON.parse(requested)) {
      const fn = exports[name];
      if (typeof fn !== "function" || entries.has(fn))
        throw Error("Missing or duplicate hoisted entry " + name);
      entries.add(fn);
    }
    const table = rows.map(([requests, initializer, functions], i) => {
      const path = paths[i][1];
      if (!emitGraph) Turbolight.emitAot(initializer, path + ".init", path + ".sites");
      const slots = [];
      functions.forEach((fn, slot) => {
        if (!emitGraph) Turbolight.emitAot(fn, path + "." + slot, path + ".sites");
        entries.delete(fn);
        slots.push(slot);
      });
      if (slots.length > 4096) throw Error("Too many native functions in " + path);
      return {requests, slots};
    });
    if (entries.size) throw Error("Expected an exported function declaration");
    writeFile(manifest, JSON.stringify(table));
  }
`;

function moduleSites(unit: Unit, config: CliOptions) {
  return prepareSites(unit, config.direct && config.scalarCalls ? {
    mode: config.unboxed ? "unboxed" : config.inline ? "inline" : "tagged",
    prune: config.fieldPruning,
  } : undefined);
}

function writeGraphInputs(config: CliOptions, units: Unit[], dir: string) {
  return units.map(unit => {
    const name = unit.sourceMap.file;
    const script = path.join(dir, name);
    const { sites, calls } = moduleSites(unit, config);
    fs.writeFileSync(script, unit.javascript);
    fs.writeFileSync(script + ".map", JSON.stringify(unit.sourceMap));
    fs.writeFileSync(script + ".sites", encodeSites(unit.javascript, sites, calls));
    fs.writeFileSync(script.replace(/\.mjs$/, ".ir.json"),
      JSON.stringify({ ...unit.ir, frozenIntrinsics: config.frozen, generatedSites: sites, callHints: calls }, null, 2));
    return [name, script] as const;
  });
}

function buildGraph(config: CliOptions, units: Unit[], dir: string, report?: Diagnostics) {
  const manifest = path.join(dir, "graph.json");
  const paths = measure(report, "sites", () => writeGraphInputs(config, units, dir), units.length);
  fs.writeFileSync(manifest, JSON.stringify(paths));
  for (const link of [false, true]) {
    runHost(config, report, link ? "nativeProcess" : "cacheProcess", [
      "-e", graphDriver, "--", manifest, link ? "1" : "0", JSON.stringify(config.names),
      link ? graphAssignment(units, config.jobs) : "",
    ]);
  }
  return measure(report, "package", () => {
    const table: { requests: number[]; slots: number[] }[] = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const records = paths.map(([name, script], i) => {
      const { requests, slots } = at(table, i);
      function consume(suffix: string) {
        const bytes = fs.readFileSync(script + suffix);
        fs.unlinkSync(script + suffix);
        return bytes;
      }
      fs.unlinkSync(script + ".sites");
      return { name, source: at(units, i).javascript, bytecode: consume(".cache"),
        requests, initializer: consume(".init"),
        bodies: slots.map(slot => ({ slot, code: consume("." + slot) })) };
    });
    fs.writeFileSync(path.join(dir, "app.tli"), encodeGraph(records, at(config.names, 0), config.frozen));
    return records.reduce((total, record) => total + 1 + record.bodies.length, 0);
  });
}

function buildSingle(config: CliOptions, unit: Unit, dir: string, report?: Diagnostics) {
  const { factory, json, direct, frozen, explain } = config;
  const { sourceMap, ir, javascript } = unit;
  const names = direct ? reachableExports(ir, config.names) : [...config.names];
  if (names.length > 4096) throw new Error("Too many native functions");
  const script = path.join(dir, "module.mjs");
  const bindings = path.join(dir, "module.sites");
  const native = path.join(dir, "entry.aot");
  measure(report, "sites", () => {
    const { sites, calls } = moduleSites(unit, config);
    fs.writeFileSync(script, javascript);
    fs.writeFileSync(script + ".map", JSON.stringify(sourceMap));
    fs.writeFileSync(path.join(dir, "module.ir.json"), JSON.stringify({ ...ir, frozenIntrinsics: frozen, nativeEntries: names, generatedSites: sites, callHints: calls }, null, 2) + "\n");
    fs.writeFileSync(bindings, encodeSites(javascript, sites, calls));
  });
  if (explain) {
    console.error(`intrinsics=${frozen ? "frozen" : "compatible"} entries=${names.join(",")}`);
    for (const { target, span, requires } of ir.builtinCalls) {
      console.error(`candidate=${target} span=${span.join("..")} requires=${requires.join(",")}`);
    }
  }
  // V8 validates the runtime flag hash when deserializing. Build the eager
  // cache with the deployment flags, without running module initialization.
  const cache = path.join(dir, "module.cache");
  runHost(config, report, "cacheProcess", [
    "-e", "writeFile(arguments[1], Turbolight.cacheModule(read(arguments[0])));",
    "--", script, cache,
  ]);
  const evaluate = direct && ir.classes?.length && canPrepareClasses(unit);
  const assignment = direct && !evaluate ? entryAssignment(ir, names, config.jobs) : "";
  runHost(config, report, "nativeProcess", [
    ...(direct ? [] : ["--module", path.join(dir, "load.mjs")]), "-e", (assignment ? parallelDriver : "") + `
      const [source, factory, names, args, output, evalModule, assignment] = globalThis.arguments;
      if (factory && !Object.hasOwn(app, factory)) throw new Error("Missing factory export");
      const entries = JSON.parse(names);
      if (assignment && Turbolight.cacheModule.length >= 5) {
        emitParallel(assignment, {source, output, names: entries});
      } else if (factory === "" && Turbolight.cacheModule.length >= 4) {
        Turbolight.cacheModule(read(source), output, evalModule === "1", entries);
      } else {
        // Factory closures and saved hosts without batch emission.
        const instance = factory === ""
          ? Turbolight.cacheModule(read(source), output + ".init", evalModule === "1")
          : app[factory](...JSON.parse(args));
        const seen = new Set();
        for (const [index, name] of entries.entries()) {
          const closure = Object.getOwnPropertyDescriptor(instance, name)?.value;
          if (typeof closure !== "function" || seen.has(closure))
            throw new Error("Missing or duplicate closure " + name);
          seen.add(closure);
          Turbolight.emitAot(closure, index ? output + "." + index : output);
        }
      }
    `, "--", script, direct ? "" : factory, JSON.stringify(names), json, native,
       evaluate ? "1" : "0", assignment,
  ], bindings);
  measure(report, "package", () => {
    fs.writeFileSync(path.join(dir, "app.tli"), encodeImage({
      javascript, factory, member: at(names, 0), json, direct, frozen,
      ...(direct && { initializer: fs.readFileSync(native + ".init") }),
      siblings: names.slice(1).map((name, i) => ({
        name, code: fs.readFileSync(native + "." + (i + 1)),
      })),
      bytecode: fs.readFileSync(cache),
      native: fs.readFileSync(native),
    }));
  });
  if (direct) fs.unlinkSync(native + ".init");
  names.slice(1).forEach((_, i) => fs.unlinkSync(native + "." + (i + 1)));
  fs.unlinkSync(cache);
  fs.unlinkSync(bindings);
  return names.length + Number(direct);
}

export function buildImage(config: CliOptions) {
  const { input, output, direct } = config;
  const dir = path.resolve(output);
  const report = config.diagnostics ? new Diagnostics(dir) : undefined;
  const program = measure(report, "frontend", () => direct
    ? compileProgram(input, report)
    : { modules: [compileUnit(input, report)], linked: false });
  // Refuse existing outputs before entering the cleanup scope.
  fs.mkdirSync(dir);
  try {
    fs.writeFileSync(path.join(dir, "load.mjs"),
      'import * as app from "./module.mjs";\nglobalThis.app = app;\n');
    const bodies = program.linked
      ? buildGraph(config, program.modules, dir, report)
      : buildSingle(config, at(program.modules, 0), dir, report);
    report?.finish(program.modules.length, bodies);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return;
  }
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
