"use strict";

// Cross-runtime (d8, Node.js, Bun) correctness and benchmark harness for Milestone 1.

(function main() {
  const isNodeOrBun =
    typeof process !== "undefined" &&
    process !== null &&
    typeof process.argv !== "undefined";

  const log =
    typeof console !== "undefined" && typeof console.log === "function"
      ? (...args) => console.log(...args)
      : (...args) => print(args.join(" "));

  const nowMs =
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? () => performance.now()
      : () => Date.now();

  let rawArgs = [];
  if (isNodeOrBun) {
    rawArgs = process.argv.slice(2);
  } else if (
    typeof globalThis !== "undefined" &&
    globalThis.arguments != null
  ) {
    rawArgs = Array.prototype.slice.call(globalThis.arguments);
  }

  const opts = {
    mode: "all", // correctness | bench | cold | all
    iterations: 5_000_000,
    warmup: 5,
    runs: 10,
    useTs: false,
    fixturePath: "",
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith("--mode=")) opts.mode = arg.slice("--mode=".length);
    else if (arg.startsWith("--iterations=")) opts.iterations = Number(arg.slice("--iterations=".length));
    else if (arg.startsWith("--warmup=")) opts.warmup = Number(arg.slice("--warmup=".length));
    else if (arg.startsWith("--runs=")) opts.runs = Number(arg.slice("--runs=".length));
    else if (arg === "--ts") opts.useTs = true;
    else if (arg.startsWith("--fixture=")) opts.fixturePath = arg.slice("--fixture=".length);
  }

  let makeMilestoneFixture;
  if (typeof globalThis.makeMilestoneFixture === "function") {
    makeMilestoneFixture = globalThis.makeMilestoneFixture;
  } else if (isNodeOrBun) {
    const path = require("path");
    const target = opts.fixturePath
      ? path.resolve(opts.fixturePath)
      : path.join(__dirname, opts.useTs ? "fixture.ts" : "fixture.js");
    makeMilestoneFixture = require(target).makeMilestoneFixture;
  } else if (typeof load === "function") {
    const target = opts.fixturePath || "benchmarks/milestone1/fixture.js";
    load(target);
    makeMilestoneFixture = globalThis.makeMilestoneFixture;
  } else {
    throw new Error("Unable to load makeMilestoneFixture in this runtime");
  }

  function referenceRun(initial, iterations, delta) {
    let val = initial;
    let total = 0.0;
    for (let i = 0; i < iterations; i = i + 1) {
      const x = val * 0.999 + delta;
      const y = (val - delta) * 0.25;
      const next = x - y * 0.125;
      val = next;
      total = total + next;
    }
    return { total, value: val };
  }

  function assertEqual(actual, expected, label) {
    if (Object.is(actual, expected)) return;
    if (typeof actual === "number" && typeof expected === "number") {
      if (actual === expected) return;
    }
    throw new Error(`ASSERTION FAILED [${label}]: got ${actual}, expected ${expected}`);
  }

  function runCorrectness() {
    const cases = [
      { initial: 1.5, iterations: 0, delta: 0.25 },
      { initial: 1.5, iterations: 1, delta: 0.25 },
      { initial: 1.5, iterations: 10, delta: 0.25 },
      { initial: 1.5, iterations: 1000, delta: 0.125 },
      { initial: -3.75, iterations: 10000, delta: 0.0625 },
    ];

    for (const c of cases) {
      const fx = makeMilestoneFixture(c.initial);
      assertEqual(fx.outer.value, c.initial, `init(${c.initial})`);
      const total = fx.run(c.iterations, c.delta);
      const ref = referenceRun(c.initial, c.iterations, c.delta);
      assertEqual(total, ref.total, `total(n=${c.iterations})`);
      assertEqual(fx.outer.value, ref.value, `outer.value(n=${c.iterations})`);
    }

    // Verify captured outer state persists and responds to external mutation.
    const fx = makeMilestoneFixture(1.5);
    const t1 = fx.run(5, 0.25);
    const ref1 = referenceRun(1.5, 5, 0.25);
    assertEqual(t1, ref1.total, "chained-1 total");
    assertEqual(fx.outer.value, ref1.value, "chained-1 value");

    fx.outer.value = 2.75;
    const t2 = fx.run(5, 0.25);
    const ref2 = referenceRun(2.75, 5, 0.25);
    assertEqual(t2, ref2.total, "external-mutation total");
    assertEqual(fx.outer.value, ref2.value, "external-mutation value");

    // Verify deopt-readiness case on an isolated instance (wrong field type / shape).
    const deoptFx = makeMilestoneFixture(1.5);
    deoptFx.outer.extra = 42;
    deoptFx.outer.value = "2.5";
    const deoptTotal = deoptFx.run(1, 0.5);
    const expectedDeopt = referenceRun(2.5, 1, 0.5);
    assertEqual(deoptTotal, expectedDeopt.total, "deopt-semantics total");
    assertEqual(deoptFx.outer.value, expectedDeopt.value, "deopt-semantics value");

    log("CORRECTNESS: PASS");
  }

  function stats(samples) {
    const sorted = samples.slice().sort((a, b) => a - b);
    const sum = samples.reduce((a, b) => a + b, 0);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      min: sorted[0],
      median,
      mean: sum / samples.length,
      max: sorted[sorted.length - 1],
    };
  }

  function runCold() {
    const fx = makeMilestoneFixture(1.5);
    const t0 = nowMs();
    const checksum = fx.run(opts.iterations, 0.3125);
    const dt = nowMs() - t0;
    const nsPerIter = (dt * 1e6) / opts.iterations;
    log(
      `COLD: iters=${opts.iterations} time_ms=${dt.toFixed(3)} ns_per_iter=${nsPerIter.toFixed(3)} final=${fx.outer.value.toPrecision(12)} checksum=${checksum.toPrecision(12)}`
    );
  }

  function runBench() {
    const fx = makeMilestoneFixture(1.5);
    let sink = 0.0;

    for (let w = 0; w < opts.warmup; w++) {
      fx.outer.value = 1.5;
      sink += fx.run(opts.iterations, 0.3125);
    }

    const samples = [];
    for (let r = 0; r < opts.runs; r++) {
      fx.outer.value = 1.5;
      const t0 = nowMs();
      const total = fx.run(opts.iterations, 0.3125);
      const dt = nowMs() - t0;
      samples.push(dt);
      sink += total;
    }

    const s = stats(samples);
    const medNs = (s.median * 1e6) / opts.iterations;
    const minNs = (s.min * 1e6) / opts.iterations;
    log(
      `WARMED: iters=${opts.iterations} warmup=${opts.warmup} runs=${opts.runs} min_ms=${s.min.toFixed(3)} median_ms=${s.median.toFixed(3)} mean_ms=${s.mean.toFixed(3)} min_ns_per_iter=${minNs.toFixed(3)} median_ns_per_iter=${medNs.toFixed(3)} final=${fx.outer.value.toPrecision(12)} sink=${sink.toPrecision(12)}`
    );
  }

  if (opts.mode === "correctness" || opts.mode === "all") {
    runCorrectness();
  }
  if (opts.mode === "cold" || opts.mode === "all") {
    runCold();
  }
  if (opts.mode === "bench" || opts.mode === "all") {
    runBench();
  }
})();
