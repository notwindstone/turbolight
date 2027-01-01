// Verify the path in a full trace before measuring the same input sequence
// without deopt logging. Each process starts with a fresh installation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkRecovery, invocation, parseTrace } from "../../compiler/recovery.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const bun = path.join(root, "tools/bun-linux-x64/bun");
const runtime = path.join(root, "v8/out/x64.release/runtime");
const host = path.join(runtime, "tlcompile");
const runner = path.join(runtime, "dist/tlrun");
const { values } = parseArgs({ options: {
  rounds: { type: "string", default: "3" }, json: { type: "string" },
  probe: { type: "string" }, list: { type: "boolean" },
} });
const rounds = Number(values.rounds);
if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error("Expected positive --rounds");

const probes = [
  { name: "mul", hit: "[2,3]", miss: '[2,"4"]', missFirst: '["2",4]',
    source: "export function run(x: number, y: number) { return x * y; }" },
  { name: "loop", hit: "[1000,2]", miss: '[1000,"2"]', unused: '[0,"2"]',
    source: `export function run(n: number, x: number) {
      let sum = 0;
      for (let i = 0; i < n; ++i) sum += x * i;
      return sum;
    }` },
  { name: "helper", hit: "[1]", miss: '["4"]', helper: "times",
    source: `export function times(x: number) { return x * 2; }
      export function run(x: number) { return times(x); }` },
];
if (values.list) {
  console.log(JSON.stringify(probes.map(p => p.name)));
  process.exit(0);
}
const selected = values.probe === undefined ? probes : probes.filter(p => p.name === values.probe);
if (!selected.length) throw Error("Unknown probe " + values.probe);

const hits = Array(1024).fill(false);
const sequences = {
  hits, recovered: [false, true, ...hits],
  alternating: hits.map((_, i) => i % 2 === 1), sustained: hits.map(() => true),
  afterBurst: [...Array(64).fill(true), ...hits],
};
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tl-recovery-"));
const measure = path.join(work, "measure");
const diagnostics = path.join(work, "stderr.log");

function run(...command) {
  const [bin, ...args] = command;
  // Draining a pipe for every call's counters perturbs even the in-process
  // timer on short probes. Read the complete stream after the child exits.
  const fd = fs.openSync(diagnostics, "w");
  let r;
  try {
    r = spawnSync(bin, args, {
      cwd: work, encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  assert.ifError(r.error);
  r.stderr = fs.readFileSync(diagnostics, "utf8");
  assert.equal(r.status, 0, r.stderr);
  return r;
}

function measured(...command) {
  const { stdout, stderr } = run(measure, ...command);
  const [, ns, rss] = /^wall_ns=(\d+) peak_kib=(\d+) /m.exec(stderr) ?? [];
  assert.ok(rss, stderr);
  return { stdout, stderr, wallMs: Number(ns) / 1e6, peakKiB: Number(rss) };
}

function median(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function benchmark(probe, profile) {
  const dir = path.join(work, probe.name + "-" + profile);
  const image = path.join(dir, "app.tli");
  const flags = profile === "compat" ? ["--compat"] : [];
  if (probe.helper) flags.push("--no-inline");
  fs.writeFileSync(path.join(work, "fixture.ts"), probe.source + "\n");
  const build = measured(process.execPath, path.join(root, "compiler/compile.mjs"),
    "--host", host, ...flags, "fixture.ts", "--module", "run", "[]", dir);
  const js = fs.readFileSync(path.join(dir, "module.mjs"), "utf8");
  const reference = `import { run } from "./${path.basename(dir)}/module.mjs";
    for (const arg of process.argv.slice(2)) console.log(run(...JSON.parse(arg)));`;
  fs.writeFileSync(path.join(work, "reference.mjs"), reference);
  const samples = Array.from({ length: rounds }, () => ({}));
  const paths = {};
  const inputs = Object.fromEntries(Object.entries(sequences).map(([name, pattern]) =>
    [name, pattern.map(miss => miss ? probe.miss : probe.hit)]));
  // Exercise both argument guards, and the same bad argument on a path
  // that skips the operation after a burst of real misses.
  if (probe.missFirst) inputs.switchInputs = hits.map((_, i) => i % 2 ? probe.miss : probe.missFirst);
  if (probe.unused) inputs.unusedAfterBurst = sequences.afterBurst.map(miss => miss ? probe.miss : probe.unused);
  for (const [name, args] of Object.entries(inputs)) {
    const expected = run(process.execPath, "reference.mjs", ...args).stdout;
    assert.equal(run(bun, "reference.mjs", ...args).stdout, expected);
    const full = run(runner, "--trace", image, ...args);
    assert.equal(full.stdout, expected);
    const trace = parseTrace(full.stderr, args.length, profile);
    checkRecovery(trace, {
      nativePrefix: args.length,
      execution: args.map(input => {
        if (input === probe.missFirst) return invocation(0);
        return input === probe.miss && !probe.helper ? invocation(1) : "native";
      }),
      helpers: args.map(input => input === probe.miss && probe.helper ? [{ name: probe.helper, ...invocation(0) }] : []),
    });
    assert.equal(trace.outside.length, 0);
    const events = trace.calls.flatMap(call => call.events);
    paths[name] = { calls: args.length, entryExits: events.filter(e => e.owner === "entry").length,
      exitsByInput: Object.fromEntries(Object.entries(Object.groupBy(events, e => e.input))
        .map(([input, exits]) => [input, exits.length])),
      helperExits: events.filter(e => e.owner === "helper").length };

    for (const sample of samples) {
      const timed = measured(runner, "--timing", image, ...args);
      assert.equal(timed.stdout, expected);
      assert.doesNotMatch(timed.stderr, /^(call|deopt)=/m);
      const ns = timed.stderr.split("\n").filter(line => line.startsWith("call_ns=")).map(line => {
        const timing = /^call_ns=(\d+) native=1 feedback=0 unchanged=1$/.exec(line);
        assert.ok(timing, line);
        return Number(timing[1]);
      });
      assert.equal(ns.length, args.length);
      const steady = ns.slice(64);
      if (name === "afterBurst") sample.firstAfterBurstNs = steady[0];
      if (name === "recovered") {
        const startup = measured(runner, image, probe.hit);
        assert.equal(startup.stdout, expected.split("\n")[0] + "\n");
        sample.launchMs = startup.wallMs;
        sample.loadUs = Number(/^load_us=(\d+) native=1$/m.exec(timed.stderr)[1]);
        sample.firstNs = ns[0];
        sample.isolatedMissNs = ns[1];
        const young = [...timed.stderr.matchAll(/^young_bytes=(\d+|unknown)$/gm)];
        assert.equal(young.length, args.length);
        sample.recoveredYoungBytes = young.at(-1)[1] === "unknown" ? null : Number(young.at(-1)[1]);
      }
      if (name === "alternating") {
        sample.alternatingHitNs = median(steady.filter((_, i) => i % 2 === 0));
        sample.alternatingMissNs = median(steady.filter((_, i) => i % 2 === 1));
      } else {
        sample[name + "Ns"] = median(steady);
      }
      sample.peakKiB = Math.max(sample.peakKiB ?? 0, timed.peakKiB);
    }
  }
  const key = probe.name + "-" + profile;
  const result = { imageBytes: fs.statSync(image).size, compilerPeakKiB: build.peakKiB, paths, samples };
  console.log(key, Object.fromEntries(Object.keys(samples[0]).map(field => {
    const values = samples.map(sample => sample[field]);
    return [field, values.includes(null) ? null : [median(values), Math.min(...values), Math.max(...values)]];
  })));
  return { key, result, js };
}

try {
  run("cc", "-O2", path.join(import.meta.dirname, "measure.c"), "-o", measure);
  const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const results = { node: process.version, bun: run(bun, "--version").stdout.trim(), rounds,
    hostSha256: digest(host), runnerSha256: digest(runner), probes: {} };
  console.log(`Node ${results.node}, Bun ${results.bun}, ${rounds} rounds (median, minimum, maximum)`);
  for (const probe of selected) {
    const frozen = benchmark(probe, "default");
    const compat = benchmark(probe, "compat");
    assert.equal(frozen.js, compat.js);
    for (const { key, result } of [frozen, compat]) results.probes[key] = result;
  }
  if (values.json) fs.writeFileSync(values.json, JSON.stringify(results, null, 2) + "\n");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
