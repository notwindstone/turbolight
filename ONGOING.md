# Ongoing work

## Native recovery in four milestones

**Status** — Design discussed with Gemini 4 Neon on 21 December 2026.
Baseline `3c630fc`. Work through these in order, building, testing,
measuring and reviewing each before extending the next one.

**Milestone 1** — [Local recovery](ARCHITECTURE.md#local-fallback-for-binary-operations)
is implemented and [measured against the baseline](benchmarks/optimization/RECOVERY.md).
The initial version lost one matrix trip hoist and added 6,132 young bytes
to the depth-eight tree without region storage. Skipping splits in graphs
with loops or potential recursion restored both checks.

- [x] Rebuild, type-check, pass seven build tests and the native artifact
  check. Verify the exported patch against the pin and compare the
  result with the build checkout.
- [x] Pass 277 compiler tests and 1,356 differential cases with Node
  26.15.0, Bun 1.4.5 and both profiles. Check the three calls, a later
  deoptimization and the 100- and 10,000-member union probes. After
  interrupted reruns, verified all 115 differential programs in batches
  with the same default seed.
- [x] Inspect generated code, recheck throughput and RSS in interleaved
  runs and extend the build comparison to 1,024 helpers. All nine standard
  images retained their sizes and young allocation counts.
- [x] Gemini 4 Neon found no blockers in the compiler changes on
  21 December 2026. Added the suggested boxed comparisons, dynamic strings,
  existing control merge and discarded result to the differential suite.
- [ ] **Follow-up review pending.** `agy.send_and_wait` returned HTTP 403
  (`insufficient_user_quota`) for Gemini 4 Neon on the final test and
  measurement updates. The reviewed V8 sources are unchanged.

**Milestone 2** — [Native alternatives for private calls](ARCHITECTURE.md#native-fallback-for-private-calls)
are implemented against `23a4f08`. The review changes passed local
verification. Independent peer review is pending.

- [x] Decide scalar eligibility before extending a region. A temporary
  host forced an empty leaf at the second call. Both profiles emitted
  one ordinary call and kept all four eligible alternatives. The same
  host ran the scope assertions on 28 targeted tests and five
  differential programs.
- [x] Scope the second emission, retain agreeing bindings across forward
  joins and settle the closed-entry policy at bind time. Extend coverage
  for repeated calls, mismatched targets, context effects, the recovery
  budget, wide signatures, numeric edge pairs and closed-group exhaustion.
- [x] Share Number tests with unboxing. Inspect x64 and prevent Turboshaft
  from cloning calls and boxing in shared AOT return blocks. Keep checks
  foldable for computed values and inlinee arguments. A direct call to
  the inlined sum of squares again allocates only its 12-byte result.
- [x] Rebuild, type-check and pass seven build tests, the artifact check,
  316 compiler tests and 1,572 differential cases in both profiles
  with Node 26.15.0 and Bun 1.4.5.
  Verify that the patch applies at the pin and reproduces the checkout.
  Inspect bytecode and rerun the context and captured-target cases with
  their observer loads moved past the second call.
- [x] Verify all 54 saved-host inline counts and reject deliberately
  incorrect tree expectations. Unknown hosts retain observed counts.
- [x] Repeat the [build and runtime comparisons](benchmarks/optimization/REGIONS.md#review-measurements).
  Check linked build costs in six additional rounds, repeat the private
  calls with fixed CPU affinity and compare default images against Go,
  Node and Bun. The chain's first miss remains too noisy to rank.
- [ ] **Peer review pending.** Gemini 4 Neon returned HTTP 403
  (`insufficient_user_quota`) through `agy.send_and_wait` on both
  requests, including the final change for inlined results.

**Original milestone 2 implementation**

- [x] Use the captured JS target and evaluated arguments on a scalar miss.
  At closed group entry, miss directly to the graph used after exhaustion.
  Preserve coordinated caller recovery when the public helper deoptimizes
  with a shared object.
- [x] Keep one alternative across a bounded sequence of calls and proven
  arithmetic. Immediate joins raised the multiplication chain from 12 to
  48 young bytes and the linked sum of squares from 24 to 36 bytes per
  iteration with inlining disabled. Both are back at the previous counts.
- [x] Rebuild, type-check and pass seven build tests, the artifact check,
  301 compiler tests and 1,395 differential cases in both profiles with
  Node 26.15.0 and Bun 1.4.5. Verify the patch at the pin and compare
  against the built sources. Check mutable targets, coercions, handlers,
  aliasing, later deoptimization and independent loads.
- [x] Compare [runtime and build scaling](benchmarks/optimization/REGIONS.md)
  with both saved hosts. The frozen private increment miss fell from
  41.8 to 6.0 µs. The tree image shrank by 3,482 bytes. Rechecked the
  hot paths with fixed CPU affinity and inspected the generated calls.

**Remaining costs** — The [review changes](benchmarks/optimization/REGIONS.md#review-measurements)
cut image growth against local recovery from 3.2% to 1.2% at 512
wrappers and from 8.2% to 3.5% at 128 imported wrappers. Crossing the
four-operation budget still costs one extra 12-byte box in a numeric
multiplication chain. Keep the expansion bound. Investigate sharing
cold code across distinct callers while preserving their frame states.

**Milestone 3** — [Invocation-only deoptimization](ARCHITECTURE.md#invocation-only-deoptimization)
is implemented and [measured](benchmarks/optimization/INVOCATION.md)
against `e379cec` and the original baseline.

- [x] Record direct numeric argument guards through lowering, selection
  and assembly. Release builds now preserve their relocation IDs and
  reasons. An old image with the same reason but no guard record retires
  normally. Recovery is independent of the four-site expansion budget.
- [x] Verify Ignition resume and TurboFan re-entry with a frame observer
  in both profiles. Cover repeated misses, recursion, GC, exceptions,
  shared callers, computed inputs, invalid records and independent loads.
- [x] Gemini 4 Neon reviewed the implementation and its interaction with
  private calls on 22 December 2026. The follow-up approved deferred
  tiering decisions, coordination diagnostics, isolation of nested leaf
  compilation and consistent oddball checks across static-root settings.
- [x] Rebuild, type-check and pass seven build tests and the native
  artifact check. Verify the patch at `085d36ab1dac` against the built
  sources. All 1,601 differential cases agreed across Node 26.15.0,
  Bun 1.4.5 and both profiles.
- [x] Repeat the paired builds and runtime measurements after review.
  At 512 helpers the image grew by 1.33%. The multiplication probe kept
  the same 344 instruction bytes. The two guards added 31 metadata bytes.
- [x] Pass all 333 compiler tests after extending dispatch coverage to
  check both retained and retired helpers. After an interrupted combined
  run, verified all 257 image tests and 76 other tests by name.

**Before extending recovery** — Reuse the [M3 frame probe](ARCHITECTURE.md#invocation-only-deoptimization)
to test how we distinguish a retained entry from native execution. In the
[multiplication probe](benchmarks/optimization/INVOCATION.md#evidence-from-installed-images),
all three calls report `native=1` even though the middle call resumes in
Ignition. The image tests already distinguish these events. The differential
runner checks entry retention. Keep that contract for tests that only need it.

- [ ] Give recovery fixtures a shared way to assert per-call execution and
  post-call entry state separately. Use the same installed release image for
  hit, miss and hit again in both profiles. Show that a claim of uninterrupted
  native execution fails on the middle call even though retention passes.
  Verify helper exits separately. Require positive evidence for M4's generic
  path so repeated Ignition resumes cannot masquerade as successful adaptation.

**Next step** — Milestone 4 should address recurrent misses. After one
unexpected string, the frozen loop's subsequent numeric calls fell from
11.20 to 0.95 µs. A sustained stream of strings in the multiplication
probe cost 1.14 µs per call compared with 0.11 µs in Ignition after
retirement. Preserve recovery on a later return to numeric inputs.
Track rising single-module image load costs separately from compilation.

**Goal** — An unusual argument should affect that invocation. Preserve
the native entry whenever its dependencies and recovery state permit.
Keep normal V8 invalidation for broken dependencies. Always account for
effects already performed, pending exceptions and shared object identity.

1. [x] **Local fallback.** Start with numeric addition and strict
   comparisons. Prefer proven constants over contradictory predictions.
   Branch on the evaluated operands before coercion, use pure operations
   on the fast path and ordinary JS on the cold path. Merge values, effects
   and control with the right exception and frame states. Bound expansion
   per body. Keep tagged joins out of hot numeric loops. Require the
   [three calls](#speculation-and-representation) to stay native in both
   profiles, including erased-syntax controls. Test wrong constants,
   non-string comparisons, getters, coercions, throws and catches.
2. [x] **Alternative native regions.** Reuse the original call or graph
   on an entry miss. Start with private scalar calls and closed groups.
   Guard the captured target and full input requirements before private
   work. Reuse arguments exactly once. Require proof of ownership and
   replay safety before extending to writes or virtual objects. Bound
   the number of alternatives and avoid nested copies. Check inlining
   on and off, live binding changes, aliasing and allocation behavior.
3. [x] **Invocation-only deoptimization.** When no cheap native join
   exists, use V8's unaffected-code path for positively identified
   input misses in installed AOT code. Verify that reason metadata
   survives deployment. Preserve frame materialization, coordinated
   caller recovery and invalidation of marked code. Fail closed on
   ambiguous exits. Trace an actual Ignition resume and native re-entry.
   Test invalid dependencies, recursion, GC, effects and separate loads.
4. [ ] **Classify and adapt.** Distinguish invalidation, isolated input
   misses and recurrent misses. Use bounded, instance-local state on
   cold paths to select a precompiled generic continuation for recurrent
   misses where profitable. Avoid a second body for every function,
   per-hit counters and permanent retirement after a lifetime total.
   Compare isolated, alternating, sustained and recovered inputs.
   Verify that generic dispatch cannot revive invalidated code.

**Measurement and acceptance** — Save each host, runner and image sizes.
Compare against its predecessor and the original baseline. Use the pinned
Node and Bun with both profiles, the artifact check, compiler suite and
differential runner. Verify the exported V8 patch at the pin. Use
`benchmarks/optimization/run.py` with Go controls where available. Separate
first call, steady state, launch and load. Inspect optimized decisions,
young allocations, temporary storage, executable mappings and compiler
and runner peak RSS separately. Investigate repeatable throughput or RSS
losses before proceeding. Recheck small differences in interleaved runs.
Measurements bound detectable changes on these workloads and cannot
guarantee zero regression for every program.

Use `benchmarks/optimization/build_times.py` and paired cold and warm
builds with increasing source, module and helper counts. Plot medians
and ranges, inspect marginal costs and report image growth. A full build
must read its inputs and write its outputs. Aim for constant extra work
per eligible site and bounded expansion per function. Sublinear work in
total program size requires skipping unchanged units on incremental
builds. Fresh processes with warm caches still compile the program.
Track [repeated transitive binding](#performance-follow-ups) separately.

## Shared numeric analysis

**Status** — [Implemented](ARCHITECTURE.md#shared-numeric-specialization)
and compared with `1e155b3`. Gemini 4 Neon approved the changes and
the follow-up on 21 December 2026.

- [x] Share scalar bytecode interpretation, typed definitions and pure
  lowering across private calls, reconstruction, fusion and closed groups.
- [x] Share arithmetic capabilities, loop range guards and memory effects
  across typed indices, private storage and managed and private SIMD.
  Keep the recovery decision tied to ownership of prior writes.
- [x] Rebuild, type-check and pass seven build tests and the native
  artifact check. Verify the exported V8 patch against the pin and
  compare the applied sources with the build checkout.
- [x] Compare [build scaling, runtime and memory](benchmarks/optimization/SHARED.md).
  The default reverse private loop grew by 78 bytes. The two targeted
  probes qualified for fusion and private calls with inlining disabled.
- [x] Verify numeric guards, omitted-field reconstruction, aliasing,
  effect order and ascending and descending trip guards in both profiles.
  All 267 compiler tests passed. All 1,329 differential cases agreed
  across Node 26.15.0, Bun 1.4.5 and both Turbolight profiles.

**Next step** — Use the shared transfer for new scalar operations.
Keep generic JS on unsupported effects and track image growth when
enabling additional specializations. The [native fallback work](#speculation-and-representation)
remains separate.

## Frontend and executable optimization decisions

**Status** — The [bytecode analysis](ARCHITECTURE.md#scalar-calls-across-module-functions)
is implemented and tested against `40a5d9f`. Gemini 4 Neon approved
`632414e` on 21 December 2026 with no blockers.

- [x] Replace private programs in site files with declaration ends,
  parameter predictions and policy. Keep source summaries advisory.
- [x] Derive private calls, field versions and object reconstruction from
  linked Ignition bytecode. Keep the original call for unsupported effects.
- [x] Track local identities, publication and field demand in V8. Use one
  set of definitions for private code and omitted values in frame states.
- [x] Check plain, asserted and `satisfies` expressions with default
  inlining and `--no-inline` in both profiles. The same guard failure
  still retires the native entry. See [recovery work](#speculation-and-representation).
- [x] Rebuild, type-check and pass seven build tests, the native artifact
  check, 258 compiler tests and 1,304 differential cases against Node
  and Bun in both profiles. The exported V8 patch applies to the pin
  and reproduces the built sources.
- [x] Compare [build scaling, runtime and memory](benchmarks/optimization/BYTECODE.md)
  with the saved compiler.
- [x] Review the findings against the implementation. A direct call to
  `publish(this: void, p: Point)` correctly uses declaration index 1 in
  the escape summary. The reader predicts both layouts and stays native
  in both profiles. Only the runtime signature omits `this`.

### Frontend follow-ups

- [ ] Audit how [alias and escape summaries](compiler/escape.ts) feed
  [layout predictions](compiler/frontend.ts). Keep source information,
  declaration relationships and type predictions in the frontend. Move
  any remaining decisions about which optimizations are safe to shared
  Ignition bytecode or SSA analysis in V8.
- [ ] Extend the erased-syntax regression tests to object aliases, field
  updates and cross-module publication. When variants emit identical JS
  and convey the same type information, require matching layout predictions,
  specialization decisions and recovery behavior. Check both profiles with
  default inlining and `--no-inline`, including a mispredicted argument.

### Bytecode analysis follow-ups

- [ ] Track reachable fallthrough in `TurbolightObjectUses`. Reassigning
  a pair before an early return can disable pruning on the surviving
  path even when that path only reads the first field.
- [ ] Account for live aliases at loop backedges independently of
  publication deferral. In a two-loop test the mask was `10` even though
  the next iteration read the second field. Caller reconstruction kept
  both profiles correct. Compare the cost of recomputing that field
  against returning it from the private call.
- [ ] Extend coverage for numeric joins, conditional publication after
  private reads and literal spreads. Exercise zero-input private calls
  after pruning, signed zero, NaN, untaken getters and early loop exits.

## Speculation and representation

**Status** — [Local fallback](ARCHITECTURE.md#local-fallback-for-binary-operations)
now covers selected additions and strict comparisons. The baseline
observations below describe `024365c`. Keep the [M2 follow-ups](#gemini-review-follow-ups)
and [build scaling work](#performance-follow-ups) in scope when extending
the analyses.

**Regression** — For `(x as number) + 1` with `x: unknown`, the
[image tests](compiler/image.test.mjs) require `2`, `"41"` and `3` from
`1`, `"4"` and `2` on the same instance. All three calls stay native in
both profiles, as do the equivalent `number`, `any` and JS variants.
Separate cases check contradictory constants, getters, throwing
coercions and later deoptimization.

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

- [x] **Native fallback.** Resolve conflicting facts before specializing.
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
- Resolve imported producers and re-exports through linked bindings.
  The host lowers private bodies on demand per caller graph.
- Include the tagged layout of deferred literals in declared and structural
  predictions. A reader of the published alias stays native in both profiles.

### Gemini review follow-ups

- [x] **Escaping arguments after guarded mutation.** Predict tagged and
  ordinary layouts for published literals, including arguments also used
  for updates. Both `linked-published-mutation` variants return 2, 4 and 5
  and keep the entry native in both profiles.
- [x] **Inferred and declared producers sharing a reader.** Include
  inferred layouts on direct edges to parameters that can publish the
  argument. Both `linked-published-layout` variants stay native in both
  profiles. The module tests check that unrelated declarations with the
  same fields retain independent predictions. A read-only recursive
  consumer still rejects an unexpected field order.
- [ ] **Allocation on a callback target miss.** Measure whether a miss
  allocates an unused object in `BytecodeGraphBuilder::BuildCall`. If so,
  evaluate checking target membership before `AllocateAggregate`. Preserve
  one identity on every matching branch and resume a miss after argument
  evaluation so effects occur exactly once. The suggested debug assertion
  is unconfirmed. AOT emission disables `bailout_on_uninitialized`. Check
  the eager checkpoint with `dcheck_always_on` if changing this path.

### Performance follow-ups

- [ ] **Recovery eligibility.** Test mutually recursive inlinees whose
  cycle excludes the owner, and a loop-free wrapper that compares a
  bound before an inlined loop. Check for boxing and lost hoists before
  broadening the recursion or loop exclusions.
- [ ] **Recovery size and load cost.** The [addition-heavy comparison](benchmarks/optimization/RECOVERY.md#larger-single-modules)
  added about 190 bytes per exported helper and 448 KiB to median peak
  RSS at 1,024 helpers. Investigate sharing cold code without sharing
  frame states. Profile the rising marginal cost of compilation and
  image load on both hosts, separating the growing caller from the
  cost of emitting, relocating and installing many small functions.
- [ ] **Build scaling.** Bound transitive binding work per emitted body
  and reuse module analysis across bodies. A 128-module linear chain
  produced 8,128 binding records. Compare cold and warm builds, compiler
  RSS and image sizes across increasing chain depths.
- [x] **Benchmark reliability.** The [benchmark runner](benchmarks/optimization/run.py)
  checks known saved hosts against independent inline counts. Samples
  with no baseline record a null expectation and the observed count.
- [ ] **Throughput.** Repeat the single-file, direct and barrel
  comparisons in rotated process order as policies change. Report ranges
  and medians separately for first calls and steady state.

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
- **M2.4** — Solve advisory parameter summaries across the program. V8
  tracks return demand per linked producer in each caller graph. An
  unrecognized use keeps every field. Do not infer the materialized layout
  of a conditionally published object from its field names alone.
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
