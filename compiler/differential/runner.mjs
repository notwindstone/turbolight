import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bun = path.join(root, "tools/bun-linux-x64/bun");
const runner = path.join(root, "scripts/run_image.sh");
const compiler = path.join(root, "compiler/compile.mjs");
const profiles = ["default", "compat"];

const observer = fs.readFileSync(new URL("./observe.ts", import.meta.url), "utf8");
const reference = `import * as app from "./default/module.mjs";
for (const input of process.argv.slice(2)) {
  console.log(app.run(...JSON.parse(input)));
}
`;

export function lines(stdout, count) {
  const result = stdout.split("\n");
  if (result.pop() !== "" || result.length !== count)
    throw new Error(`Expected ${count} newline-terminated observations, got ${JSON.stringify(stdout)}`);
  return result;
}

export function tiers(stderr, count, profile) {
  const frozen = profile === "default" ? "frozen" : "compatible";
  if (!stderr.includes(`intrinsics=${frozen} `) || !/^load_us=\d+ native=1$/m.test(stderr))
    throw new Error(`Expected native entry in ${profile}\n${stderr}`);
  const traces = [...stderr.matchAll(/^call_ns=\d+ native=([01]) feedback=0 unchanged=1$/gm)];
  if (traces.length !== count) throw new Error(`Invalid trace for ${count} calls\n${stderr}`);
  return traces.map(m => m[1] === "1");
}

function execute(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 60000, killSignal: "SIGKILL" });
  if (result.error || result.status !== 0)
    throw new Error(`${command} failed (${result.error ?? result.signal ?? result.status})\n${result.stdout}\n${result.stderr}`);
  return result;
}

export function compare(results, batch) {
  for (const [i, input] of batch.entries()) {
    const outputs = Object.fromEntries(Object.entries(results).map(([name, values]) => [name, values[i]]));
    const { Node, Bun } = outputs;
    if (new Set(Object.values(outputs)).size === 1) continue;
    const type = Node !== Bun ? "Reference disagreement" : "Turbolight mismatch";
    throw new Error(`${type} at call ${i + 1}, input ${input}\n${JSON.stringify(outputs)}`);
  }
}

export function requireNative(attached, prefix, profile) {
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > attached.length)
    throw new Error(`Invalid native prefix ${prefix} for ${attached.length} calls`);
  const failed = attached.slice(0, prefix).indexOf(false);
  if (failed >= 0) throw new Error(`${profile} lost native entry on batch call ${failed + 1}`);
}

function check(program, seed, versions) {
  const { name, source, batches } = program;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-diff-"));
  const file = path.join(dir, "input.ts");
  const stats = { calls: 0, default: 0, compat: 0 };
  let batchIndex;
  let outputs;
  let traces;
  let phase = "prepare";
  try {
    for (const [name, text] of Object.entries(program.files ?? {})) {
      const dependency = path.join(dir, name);
      fs.mkdirSync(path.dirname(dependency), { recursive: true });
      fs.writeFileSync(dependency, text);
    }
    fs.writeFileSync(file, source + "\n" + observer + "\n");
    fs.writeFileSync(path.join(dir, "reference.mjs"), reference);
    for (const profile of profiles) {
      phase = `compile ${profile}`;
      const flags = [...(program.flags ?? [])];
      if (profile === "compat") flags.push("--compat");
      const build = execute(dir, process.execPath, [compiler, "--explain", ...flags, file, "--module", "run", "[]", profile]);
      fs.writeFileSync(path.join(dir, profile, "explain.log"), build.stderr);
      if (profile === "default" && program.marker && !build.stderr.includes(program.marker))
        throw new Error(`Missing optimization diagnostic ${program.marker}`);
    }
    const scripts = profiles.map(p => {
      const output = path.join(dir, p);
      return JSON.stringify(fs.readdirSync(output).filter(f => f.endsWith(".mjs")).sort()
        .map(f => [f, fs.readFileSync(path.join(output, f), "utf8")]));
    });
    if (scripts[0] !== scripts[1]) throw new Error("Profiles emitted different JavaScript");
    for (const [index, { calls: batch, nativePrefix }] of batches.entries()) {
      batchIndex = index;
      // Preserve the module lifetime in every engine. A singleton starts
      // native even if a previous input caused a permanent fallback.
      outputs = {};
      traces = {};
      const attached = {};
      for (const [engine, bin] of [["Node", process.execPath], ["Bun", bun]]) {
        phase = engine;
        outputs[engine] = lines(execute(dir, bin, ["reference.mjs", ...batch]).stdout, batch.length);
      }
      for (const profile of profiles) {
        phase = profile;
        const { stdout, stderr } = execute(dir, runner, ["--trace", profile + "/app.tli", ...batch]);
        traces[profile] = stderr;
        outputs[profile] = lines(stdout, batch.length);
        attached[profile] = tiers(stderr, batch.length, profile);
        stats[profile] += attached[profile].filter(Boolean).length;
      }
      phase = "compare";
      compare(outputs, batch);
      for (const profile of profiles) requireNative(attached[profile], nativePrefix, profile);
      stats.calls += batch.length;
    }
  } catch (error) {
    const replay = `node compiler/check-differential.mjs --case ${name} --seed ${seed}`;
    fs.writeFileSync(path.join(dir, "failure.json"), JSON.stringify({
      name, seed, versions, phase, replay, batchIndex, batch: batches[batchIndex],
      outputs, traces, error: error.message,
    }, null, 2));
    throw new Error(`${phase} failed. Retained ${dir}\n${replay}\n${error.message}`, { cause: error });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return stats;
}

export function main(generate) {
  const { values } = parseArgs({ options: {
    seed: { type: "string", default: "73041" },
    case: { type: "string" },
    list: { type: "boolean" },
  } });
  const seed = Number(values.seed);
  if (!/^\d+$/.test(values.seed) || !Number.isSafeInteger(seed) || seed > 0xffffffff)
    throw new Error("Expected an unsigned 32-bit --seed");
  const programs = generate(seed).filter(p => values.case === undefined || p.name === values.case);
  if (!programs.length) throw new Error("Unknown --case. Use --list to see available programs.");
  if (values.list) return console.log(programs.map(p => p.name).join("\n"));
  const versions = {
    node: process.version,
    bun: execute(root, bun, ["--version"]).stdout.trim(),
    revision: spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout?.trim(),
  };
  console.log(`Node ${versions.node}, Bun ${versions.bun}, revision ${versions.revision ?? "unknown"}`);
  let total = 0, failures = 0;
  console.log(`Seed ${seed}. Native counts show entry code still attached after each call.`);
  for (const program of programs) {
    try {
      const stats = check(program, seed, versions);
      console.log(`${program.name}  ${stats.calls} passed  native default=${stats.default} compat=${stats.compat}`);
      total += stats.calls;
    } catch (error) {
      console.error(error.message);
      failures++;
    }
  }
  console.log(`${total} cases agreed across Node, Bun and both Turbolight profiles. ${failures} programs failed.`);
  if (failures) process.exitCode = 1;
}
