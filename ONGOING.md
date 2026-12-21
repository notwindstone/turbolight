# Ongoing work

## Speculation and representation

**Status** — [Design documented](ARCHITECTURE.md#speculation-and-native-fallback).
Gemini 4 Neon found no blockers in the design review. The observations
below describe `024365c`. The proposed compiler changes and regression
tests are open. Keep the [M2 follow-ups](#gemini-review-follow-ups)
and [build scaling work](#performance-follow-ups) in scope when extending
the analyses.

**Next step** — Add a three-call regression for
[type assertions](ARCHITECTURE.md#type-assertions-and-recovery). For
`(x as number) + 1` with `x: unknown`, require `2`, `"41"` and `3` from
`1`, `"4"` and `2` on the same instance. Keep the entry native through
all three calls in both profiles. Cover a contradictory constant, a getter
and a throwing coercion. Check exact effect order before extending the
local fallback to other operations.

### Baseline probes

On Linux x64, single-module probes in both profiles agreed with Node.js
26.15.0 and Bun 1.4.5 on the emitted JS results. These are focused
observations from `--trace`. The native flag describes the entry after
each call. Young bytes measure allocation within one allocation area.
An unknown sample gives no byte count.

| Probe | Observed behavior in both profiles |
| --- | --- |
| Three calls above | `native=1,0,0`. The `any` and plain JS controls stayed native. |
| `const x = "4" as unknown as number` followed by `x + 1` | Returned `"41"` and retired the entry on the first call. |
| Indirect eval of `typeof` on a caller-local name | Returned `"undefined"` for the lookup and kept the caller native. The no-argument JS call also stayed native. TypeScript rejected `(0, eval)()` with TS2554. |
| `as const` table written through a mutable alias | TypeScript accepted the write. A subsequent comparison observed the changed string. |
| `x + 1` with `x: number` for `1`, `2147483647`, `2.5` and `1` | Stayed native with 0, 12, 12 and 0 young bytes per call. This does not isolate arithmetic from return boxing. |

For [large string literal unions](ARCHITECTURE.md#large-string-literal-unions),
generate `type HugeUnion` with `"string1"` through `"stringN"` and export
`function run(x: HugeUnion) { return x === "string42"; }`. At both 100
and 10,000 members the frontend predicted String and each `app.tli` was
2,389 bytes. The sequence `"string42"`, `"string99"`, `"outside"`,
`"string42"`, `42`, `"string42"` gave `true, false, false, true, false, true`
and `native=1,1,1,1,0,0`. The out-of-union string stayed native. The
non-string retired the entry. Equal image sizes say nothing about build
time. Single-run compiler peak RSS was 96,640–96,720 KiB at 100 members
and 113,708–113,776 KiB at 10,000. Runner peaks were 14,564–14,712 KiB
and 15,736 KiB respectively.

For the loops below, start `i` and the sum at zero, increment `i` by one
and return the sum. All stayed native. The scalar tuple control and the
constant-count control each used zero young bytes.

| Work per iteration | Young bytes at 1,000 iterations | Observed growth |
| --- | ---: | ---: |
| Create `t: [number] = [i]` and add `t[0]` | 28,000 | 28 B/iteration |
| Create `t: [number, string, [{ hi: any }]] = [i, "a", [{ hi: i }]]` and add `t[0] + t[1].length + t[2][0].hi` | 92,000 | 92 B/iteration |
| Add `Object.keys(obj).length` for `obj = { a: 1, b: 2 }` created once before the loop | 32,044 | 32 B/iteration plus 44 B fixed |

### Implementation priorities

- [ ] **Native fallback.** Resolve conflicting facts before specializing.
  Start with the three-call case above. Test strict string comparisons
  with non-strings and retain an ordinary JS continuation on misses.
- [ ] **[Shared facts and effects](ARCHITECTURE.md#shared-value-and-effect-analysis).**
  Propagate facts through joins, loops and calls. Compare typed, `any`
  and plain JS inputs. Add [direct and indirect eval](ARCHITECTURE.md#direct-and-indirect-eval)
  regressions including a global callback that mutates captured state.
- [ ] **[Virtual arrays](ARCHITECTURE.md#virtual-arrays-and-tuples).**
  Eliminate per-iteration allocation in the tuple probes. Then test
  `push`, holes, repeated aliases, conditional escape and reconstruction.
- [ ] **[Numeric representations](ARCHITECTURE.md#numeric-representations-across-calls-and-storage).**
  Select integer or double storage by range and use. Test native widening,
  signed zero and mixed joins. Measure boxing at calls and fields separately.
- [ ] **[Built-in results](ARCHITECTURE.md#eliminating-unused-built-in-results).**
  Eliminate the keys array when only the count is needed. Verify indexed
  keys, non-enumerable properties, symbols, getters, proxies, shadowing,
  replaced methods, primitive strings and nullish input errors.
- [ ] **[Finite values](ARCHITECTURE.md#private-encodings-and-discriminated-objects).**
  Compare constant folding, private tags and string references. Cover
  mutable aliases, equal strings built at runtime, unknown values and
  recovery of the original strings and missing fields on deoptimization.
- [ ] **[Type analysis](ARCHITECTURE.md#javascript-and-complex-typescript-types).**
  Cache common predictions and bound recursive queries. Compare equivalent
  handwritten and schema-derived types. Separately vary string union size,
  use count and executable switch size. Track diagnostic IR size separately
  from image size. Measure object layout deduplication independently of
  string unions.
- [ ] **Diagnostics.** Evaluate opt-in `--allow-type-errors` with strict
  defaults. Test valid emit despite a semantic error and hard failures
  for unusable output. Measure checker cost separately.

For compiler changes run [differential testing](ARCHITECTURE.md#differential-testing)
and compare with the previous compiler. Use [build_times.py](benchmarks/optimization/build_times.py)
for cold and warm scaling and [run.py](benchmarks/optimization/run.py) for
covered workloads. Track compiler RSS, image size, runner RSS, allocations,
first calls and steady state separately.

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
lane schedule.

## M2 — Cross-module optimization

**Status** — M2.1 through M2.6 implemented. Four review fixes passed
type checking, all 258 compiler tests, 1,262 differential cases in both
profiles, seven build tests and the native artifact check. All 16 default
benchmark fixtures passed one comparison round. The regenerated V8 patch
applies to the pinned revision. Gemini 4 Neon approved `024365c` on
21 December 2026 after rechecking all four fixes. It found no correctness,
relocation or deoptimization blockers in either profile.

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

### Gemini review follow-ups

The first two cases return correct values but lose native code on the first
call in both profiles. Add regression tests that compare results with Node
and Bun and require `native=1` on all three calls in each profile.

- [ ] **Escaping arguments after guarded mutation.** In
  [ProgramPredictions.resolve](compiler/frontend.ts), include the tagged
  layout for `argumentObjects` that [site preparation](compiler/sites.ts)
  selects for `guarded-mutation`. Retain the ordinary layout too. With
  `--unboxed-calls`, increment `p.x`, publish `p` and read the saved alias
  from another module. Inputs 1, 3 and 4 should return 2, 4 and 5. Repeat
  with default flags as a control.
- [ ] **Inferred and declared producers sharing a reader.** Track tagged
  layouts from inferred deferred literals through direct calls to typed
  parameters. An existing declared producer must not hide a layout that
  can reach the reader. Test conditional publication of an inferred
  `{ x, y: x }` with and without an unused function returning `Point`.
  Check that unrelated declarations keep independent predictions.
- [ ] **Allocation on a callback target miss.** Measure whether a miss
  allocates an unused object in `BytecodeGraphBuilder::BuildCall`. If so,
  evaluate checking target membership before `AllocateAggregate`. Preserve
  one identity on every matching branch and resume a miss after argument
  evaluation so effects occur exactly once. The suggested debug assertion
  is unconfirmed. AOT emission disables `bailout_on_uninitialized`. Check
  the eager checkpoint with `dcheck_always_on` if changing this path.

### Performance follow-ups

- [ ] **Build scaling.** Bound transitive binding work per emitted body
  and reuse module analysis across bodies. A 128-module linear chain
  produced 8,128 binding records. Compare cold and warm builds, compiler
  RSS and image sizes across increasing chain depths.
- [ ] **Throughput and benchmark reliability.** Repeat the single-file,
  direct and barrel comparisons in rotated process order. Report ranges
  and medians separately for first calls and steady state. In the
  [benchmark runner](benchmarks/optimization/run.py), check prior-host
  inline counts against independently known expectations. Report counts
  as observations when no baseline is available.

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
