# Ongoing work

## Interactive Ninja selection

**Status** — Complete. Verified Bash selects Ninja 1.12.1 inside the checkout
and restores the previous PATH on exit. All seven build tests passed.
Gemini 4 Neon found no blockers. Keep using the build driver in scripts.

## Incremental builds

**Status** — Complete. Both graphs rebuilt with Ninja 1.12.1. Repeating
the build did no work. All six build tests, 232 compiler tests and 1,201
differential cases passed. Gemini 4 Neon reviewed the changes and verified
the fix for implicit library dependencies.

**Next step** — Use [the build driver](ARCHITECTURE.md#incremental-builds)
for M2. Recheck Ninja and log versions on the next V8 pin update.

## Unit-step typed-array SIMD

**Status** — Complete. Gemini 4 Neon found no correctness blockers.
All 232 tests and 1,201 differential cases passed. The [measurements](benchmarks/optimization/RESULTS.md#descending-simd-and-float64-counters-64b4)
cover both reverse loops and instruction counts across 26 kernels.

**Follow-up** — Keep affine SIMD separate. Start with contiguous translations
such as `out[base + i]`. Reuse the scalar range proof and derive byte ranges
per access before checking overlap. Interleaved loads need a different
lane schedule. M2 implementation is under review.

## M2 — Cross-module optimization

**Status** — M2.1 through M2.6 implemented. Four review fixes passed
type checking, all 258 compiler tests, 1,262 differential cases in both
profiles, seven build tests and the native artifact check. All 16 default
benchmark fixtures passed one comparison round. The regenerated V8 patch
applies to the pinned revision. Gemini 4 Neon follow-up is deferred.

- Materialize a deferred object before dispatching a polymorphic callback.
  All targets pass the same identity and join the published continuation.
  Tests cover both target orders, missed predictions after an argument
  effect, a loop-local literal and a returned object.
- Resolve a foreign inlinee's private helper in its defining context.
  A relocated image with two identically named helpers retains independent
  state, including a call from the module initializer.
- Resolve imported producers and re-exports against the program's result
  summaries. Compile each module's own leaves once.
- Include the tagged layout of deferred literals in declared and structural
  predictions. A reader of the published alias stays native in both profiles.

**Follow-up** — Bound transitive binding work per emitted body and reuse
module analysis across bodies. A 128-module linear chain produced 8,128
binding records. The separate throughput investigation remains open.

### Implementation

The [ownership model](ARCHITECTURE.md#inlining-linked-module-functions)
and [private calls](ARCHITECTURE.md#scalar-calls-across-module-functions)
describe the supported subset.

- **M2.1** — Resolve signed module loads through V8's linked cells, including
  aliases, defaults, star exports and cycles. Share shape predictions
  across the program while keeping type-only dependencies out of the image.
- **M2.2** — Native version 3 qualifies export and context-relative references,
  protected literals, bytecode and deoptimization frames. The loader still
  accepts native versions 1 and 2. Cold compilation never executes application
  initializers. Unsupported foreign frames keep ordinary dispatch.
- **M2.3** — Inline linked hoisted functions using TurboFan's size and
  recursion limits. Check mutable callees using the value captured before
  argument evaluation. Diagnostics record bindings, guard decisions and
  actual inlinees. Namespace method calls retain receiver semantics.
- **M2.4** — Solve parameter reads, writes, aliases and escapes across the
  program before lowering calls. Track return demand by qualified caller.
  Graphs retain all private result fields because native pruning masks use
  module-local caller positions. Do not infer the materialized layout of
  a conditionally published object from its field names alone.
- **M2.5** — Eligible tagged and unboxed leaves use private metadata,
  including aggregate arguments, multiple returns and guarded writebacks.
  Neither layout creates synthetic JavaScript exports. Cross-script JS
  frames never borrow stack storage. Closed recursive groups remain local.
- **M2.6** — Eliminate identity checks only for hoisted bindings with
  complete eager bytecode, no writes and no direct eval. Cache the analysis
  per defining module. Keep checks for uncertain targets and all required
  argument and representation guards.

### Verification

The [measurements](benchmarks/optimization/RESULTS.md#m2-linked-calls)
cover nine workloads in single-file, direct and barrel layouts, the prior
compiler host, no-inline controls, Go, Node and Bun. In that three-round
sample all default linked medians were within 5% of the single-file median
and allocation probes matched across layouts. Conditional publication of
an imported result falls outside those nine workloads. With `--no-inline`
the linked probe dropped from 43,980 to 68 young bytes at 1,000 iterations.
With `--unboxed-calls` it dropped from 44,000 to 44. Both now match the
single-file probe at 1,000 and 3,000 iterations in each profile. Default
calls still use 44,024 bytes at 1,000 iterations in both layouts.
The numeric chain installed two inlinees in all layouts and none with
inlining disabled. The roughly 9 ms per dependency estimate covers the
shallow graph generator. Review measurements on linear chains showed
rising marginal cost. The 128 to 512 helper interval in a single file
remains worth profiling separately.

Tests include relocation, damaged owner and deoptimization records, repeated
slot numbers, mutable targets, throwing arguments, cyclic initialization,
private state and nested handlers, direct eval, namespace reflection,
virtual arguments and publication. Reproduce the checks from the root.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/node_modules/typescript/bin/tsc -p compiler --noEmit
"$node_bin" --test compiler/*.test.mjs
"$node_bin" compiler/check-differential.mjs
bash compiler/verify_native_artifact.sh
python3 benchmarks/optimization/run.py
python3 benchmarks/optimization/run.py chain-single chain-direct chain-barrel --linked
```

### Outside M2

Package and application tsconfig resolution, CommonJS, dynamic imports,
top-level await, whole-program tree shaking, lazy initializer execution
and general build-time execution of application code are separate projects.
