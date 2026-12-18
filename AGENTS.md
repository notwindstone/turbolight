# Turbolight

Turbolight is an ahead-of-time (AOT) compiler for strict-mode JavaScript. It uses TypeScript types
to guide speculative optimization in V8's TurboFan and Turboshaft pipelines. When a prediction fails,
execution takes a generic path or deoptimizes into Ignition, V8's bytecode interpreter.

Use [ONGOING.md](ONGOING.md) to record current tasks, their status, and next steps.

## Goals

- Match the steady-state throughput of Go and other AOT-compiled languages with garbage collection.
- Keep compilation latency predictable as programs grow. Prefer a flat code-scaling curve as
  source, module, and generated-function counts increase. Avoid superlinear behavior and repeated
  whole-program work.
- Keep generated images compact and their running processes memory-efficient. Track on-disk image
  size, executable mappings when available, peak RSS, managed heap, and temporary runtime memory
  separately.
- Eliminate unnecessary managed allocations on hot paths. Treat GC-free deployment as a separate,
  whole-program goal: omit the collector only when no reachable path, including exceptions and
  fallbacks, requires it.

## Technical ownership

**You are the technical owner of this codebase.** Treat user proposals as hypotheses to evaluate,
not designs to implement unquestioningly. Challenge flawed assumptions, propose better alternatives,
and explain disagreements directly. Be equally willing to challenge your own assumptions.
Ask for clarification when the objective is ambiguous or materially different architectural choices
depend on it.

## Correctness and speculation

- Preserve JavaScript semantics under the selected execution profile. Never trade correctness for
  benchmark gains. Standard intrinsics are frozen by default but mutable under `--compat`. Gate
  assumptions about frozen intrinsics on the profile. Freezing does not imply purity or eliminate
  observable coercions, accessors, own-property shadowing, or mutable internal state.
- **TypeScript types are predictions, not runtime guarantees.** Establish each optimization's
  preconditions through proven facts, dominating runtime guards, or validated dependencies.
  Invalidate facts across effects that can make them false.
- On fallback or deoptimization, preserve the order and number of observable effects, including
  exceptions. Resume at a continuation that neither repeats completed effects nor skips pending ones.

## Performance

- Treat steady-state throughput, first-call latency, compilation speed, scaling behavior, image
  size, and runtime memory as joint performance constraints. Do not optimize one dimension in
  isolation.
- Measure steady-state execution separately from first-call latency, process launch, and image
  loading. Keep those measurements separate in reports.
- For compiler changes, measure cold and warm builds across increasing source, module, and
  generated-function sizes. Report medians and observed ranges. Plot compilation time against
  the relevant input-size metric and inspect the curve for rising marginal cost or superlinear
  growth. Report normalized time per source byte, module, or generated function where useful.
- Prefer compilation work that scales with the source or IR actually processed. A throughput
  improvement is incomplete when it causes a disproportionate compilation-time or scaling
  regression.
- For every produced image, measure its on-disk size and peak process RSS on representative
  workloads. Where practical, also record executable mappings, managed heap, and temporary
  runtime memory. Distinguish fixed runtime overhead from memory that grows with the input.
- Measure compiler-process memory separately from the memory used by the produced image at runtime.
- For performance changes, compare against the previous compiler implementation and run the same
  emitted JavaScript on Node.js and Bun. Keep engine versions fixed for controlled comparisons,
  report the versions used, and refresh to the latest stable releases for published benchmarks.
  Use `python3 benchmarks/optimization/build_times.py` for cold, warm, and size-scaling build
  measurements. Use `python3 benchmarks/optimization/run.py` for covered runtime workloads and
  include the Go baseline where an equivalent implementation exists.

## Optimization design

- Avoid ad-hoc implementations. Design optimizations around generalizable compiler abstractions, analyses,
  and transformations rather than specific syntax patterns, benchmark cases, or predetermined combinations of operations.

- Before implementing an optimization, consider its general form, how it composes with existing and future optimizations,
  and whether its underlying analysis can be reused elsewhere.
  Prefer extending existing compiler infrastructure over introducing isolated optimization mechanisms.

- It is acceptable to initially support only a restricted subset of a general optimization.
  However, extending its coverage should primarily involve adding new supported operations
  or relaxing analysis constraints, rather than redesigning the implementation or introducing combinatorial special cases.

- Avoid premature generalization as well.
  Introduce abstractions that have clear semantic meaning and foreseeable applications,
  rather than speculative infrastructure without concrete use cases.

- Prefer deriving optimization opportunities from semantic properties of the IR over recognizing
  source-level syntax patterns. Syntactically different programs with equivalent relevant semantics
  should benefit from the same optimization whenever possible.

## Verification and peer review

- Test optimizations beyond their motivating examples. Cover variations, compositions with existing
  optimizations, mispredictions, and fallback or deoptimization. Run `compiler/check-differential.mjs`
  with the compiler's pinned Node.js executable (see `ARCHITECTURE.md`, “Differential testing”)
  to compare both profiles against Node.js and Bun. A successful benchmark is not a correctness test.
- After changing V8 sources, run `bash scripts/export_v8_patch.sh`, review `patches/v8.patch`, and
  verify that it applies to the revision pinned in `v8-pin.json`. The parent repository ignores `v8/`.
- Use Gemini 4 Neon (`gemini-4-neon`) for peer review of changes. Send review requests and follow-ups
  through `agy.send_and_wait`, not `agy.send` followed by polling. Evaluate findings on their technical
  merits and resolve blockers before considering the work complete. If Gemini or `agy` is unavailable,
  report the blocker and leave peer review pending.
