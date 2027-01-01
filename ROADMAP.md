# Optimization roadmap

[Current work](ONGOING.md) · [Implemented architecture](ARCHITECTURE.md) · [Performance](PERFORMANCE.md) · [Experiment reports](benchmarks/optimization/README.md#experiment-reports)

Turbolight aims to beat Go, Node.js and Bun in sustained throughput and
runtime memory efficiency while compiling large programs quickly. The
working hypothesis is that developer-provided types can guide aggressive
optimization without training runs or expensive whole-program proofs.
Prefer inexpensive guards where prediction helps. A proven fact wins
when it contradicts a prediction.

These are proposals and experiments. Revisit their order as measurements
change. Start with opportunities implied by the IR and JS semantics.
Then compare approaches in other compilers and inspect remaining costs
in generated code. Use profiling and experiments throughout.

| Priority | Question | First useful result |
| --- | --- | --- |
| [Build scalability](#compilation-and-image-loading) | How much work can stay inside the native checker? | Return a compact table of bindings and operand types while preserving diagnostics and generated code. |
| [Recovery](#recurrent-misses) | Can repeated misses avoid repeated deoptimization? | Lower sustained miss cost while preserving native hits after recovery. |
| [Shared analysis](#facts-effects-and-specialization) | Which facts survive branches, effects and calls? | Reuse the same proof across multiple optimizations. |
| [Allocation](#virtual-arrays-and-tuples) | Which identities or elements can remain virtual? | Remove per-iteration allocation in the tuple probes. |
| [Representations](#numbers-and-layouts) | Where do conversions and boxes survive? | Keep numbers unboxed across more calls, fields and joins. |
| [Further experiments](#built-in-results) | Which temporary results and scalar operations can disappear? | Demonstrate a gain with the full cost of guards and recovery included. |

## Recurrent misses

[Invocation-only deoptimization](docs/recovery.md#invocation-only-deoptimization)
helps after an isolated numeric argument miss. [Repeated misses](benchmarks/optimization/INVOCATION.md#miss-cost-and-recovery)
can make a small operation substantially slower than continued interpretation.
The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
now distinguish dispatch, entry and helper exits, and post-call attachment.
They also measure the first numeric hit after a burst of 64 misses.

Try bounded, instance-local state updated on cold paths. Distinguish broken
dependencies, isolated input misses and recurrent misses. Evaluate selective
dispatch to a precompiled generic continuation. Avoid per-hit counters,
a duplicate body for every function and retirement based on a lifetime
miss total. A return to numeric inputs should recover the fast path.
Invalidated code must never become eligible again.

Start with the cost of testing the verified argument at entry on subsequent
calls. A guard can route a new invocation to ordinary bytecode before any
user effect. An exit mid-call still needs its original continuation.
Measure false positives when a branch skips the operation and when only
one input of several misses. Compare hits, isolated misses, alternating
inputs, sustained misses and recovery after a burst. Include helpers,
recursion, GC, throwing coercions and separate loads. Confirm generic
dispatch directly. Check that the
decision preserves completed effects, exception order and shared identities.
Measure isolated miss latency separately from steady cost and tracing I/O.

## Compilation and image loading

A fresh process with a warm filesystem still needs to build the whole
application. Keep [cold builds](benchmarks/optimization/COLD_BUILDS.md)
as the primary control. Incremental compilation is a separate project.
The current changes remove repeated work, including a cubic checker
walk, but leave a substantial fixed cost and large per-module costs.

- **Checker communication.** A [four-function probe](ONGOING.md#next-experiment)
  received 7.5 MB for 16,029 symbol lookups with only 16 distinct results.
  The API returns complete descriptors for repeated identities, and the
  Node driver materializes both source trees and emitted JS trees.
  Prototype dictionaries local to a single response, preserving checker
  identity, declaration ownership and query order. Compare with doing
  more of the analysis inside the pinned Go server. For import graphs,
  batch emit and resolution while retaining the runtime graph determined
  by emitted ESM, including erased imports and cycles. Require identical
  JS, source maps, diagnostics and specialization on the two paths.
- **Fixed cost.** The [smaller declaration set](docs/frontend.md#program-identity)
  still reads the full library to verify it. Programs that use browser
  globals can create two programs. Compare a lazy binder for the exact
  platform libraries with this scope check and measure projects that
  force a retry. The separate eager bytecode host uses deployment flags.
  Overlap it with site preparation if the benefit warrants concurrent
  error handling. Keep the bytecode tag and output cleanup intact.
- **Native emission.** [Partitioning](docs/frontend.md#parallel-native-emission)
  shortens large builds but each isolate links the program. Vary operation
  count independently of body count, including a few very large functions.
  Measure duplicated preparation, worker memory and load imbalance before
  adjusting thresholds. Compare batched output with one file per body.
  Keep worker results isolated and validate every entry before publishing.
- **Strict checking.** The [optional checker](benchmarks/optimization/CHECKER_FLOW.md)
  summarizes consecutive assignments to plain identifiers. It preserves
  TS2563 at the original boundary and still uses the general implementation
  at shared nodes. Investigate property writes and interleaved nested
  queries. Check reduced labels and diagnostic equivalence in ordinary
  projects before extending the summary or proposing an upstream change.
- **Runtime residency.** The [startup order](benchmarks/optimization/RESIDENCY.md)
  reduces file-backed code pages. Separate install-time buffers and
  retained heap objects from shared pages. Profile larger graphs after
  installation and during sustained work. Check relocation packing only
  against the supported dynamic loaders.
- **Higher-order calls.** Named callback hints now reuse a per-script
  index while the module is linked. Keep the `callbacks` regression
  check at one scan per linked script. The evaluated case re-reads
  exports. Measure how often evaluated modules contain callback hints
  before trying to reuse lookups across initialization.
- **Deep imports.** [Batch binding](docs/frontend.md#linked-bindings)
  eliminates repeated table decoding and bytecode binding. With inlining
  enabled, a bounded lookahead can still prepare more callees than the
  inliner uses. Compare candidate visits with realized inlinees on deep
  chains and wide fan-out. Investigate preparing plans when the inliner
  accepts a body. Keep handle lifetimes, private signatures, recursive
  groups and frame ownership explicit.
- **Recovery code size.** At 1,024 addition helpers local recovery added
  about 190 image bytes per helper and 448 KiB to median peak runner RSS.
  Investigate sharing cold code
  across callers while retaining independent continuations. Compare
  [wrapper costs](benchmarks/optimization/REGIONS.md#revised-builds) with
  the original expansion budget and track resident executable pages.

Use [paired cold and warm builds](DEVELOPMENT.md#performance-checks).
Report the range, median, marginal and normalized cost against source,
module and generated-function counts. Keep runner and compiler peaks separate.
When changing call policies, rerun the [single-file, direct and barrel
layouts](benchmarks/optimization/README.md#linked-layouts) in rotating
process order. Compare first-call and steady-state distributions separately.

## Facts, effects and specialization

Extend [bytecode binding](docs/frontend.md) and V8's SSA analyses with
constants, small value sets, ranges, layouts, targets, nullability and
allocation identities. Track reads, writes, captures, publication, throws
and possible callbacks per alias. A call may invalidate a field read
while leaving the primitive already loaded into a local unchanged.

At a join retain facts true on every edge and merge possible values.
Revisit affected uses when a summary changes. Solve recursive groups to a
fixed point, widening growing sets to coarser facts such as String. If a
budget runs out, keep the ordinary JS path. Compare LLVM's Attributor for
interprocedural effects and sparse conditional constant propagation for
reachable edges and constant arguments.

Specialize private bodies by proven constants, guarded layouts, live
targets and field demand. Share identical versions and limit growth per
function and image. Public exports have unknown callers. For example, a
known `debug = false` at one call may eliminate a logging branch. Recompute
escape information for that version. A point retained only by the logger
could stay virtual there.

Use facts from callers and operators in typed code, `any` and plain JS.
For `square(5)` the caller can establish a Number. In `10 * 20 + x` the
multiplication can fold even when the addition must remain generic.
Compare identical emitted JS with equivalent predictions across annotations,
assertions, `satisfies`, aliases, updates and imported producers.

**Dynamic scope.** Preserve direct eval restrictions on lexical access,
binding stability and foreign inlining. Indirect eval and `Function` lack
the caller's lexical environment. Verify the actual intrinsic, especially
in compatibility mode. Dynamic code can mutate globals, throw or call
a closure that reaches locals. Test a global callback that mutates captured
state and retain only facts independent of those effects.

**Coverage for private calls.** Exercise numeric joins, conditional
publication after private reads and literal spreads. Include a call with
no arguments left after pruning, signed zero, NaN, getters on untaken
paths and early loop exits. Check reconstruction as well as fast results.

## Virtual arrays and tuples

Extend [logical object analysis](docs/frontend.md#logical-objects-in-the-frontend)
to array producers in JS and TS. Derive length, index presence, stored values
and nested identities from bytecode and effects. A tuple type only predicts
positions. The [baseline probes](benchmarks/optimization/PROBES.md#allocation-probes)
used 28 and 92 young bytes per iteration.

```ts
function read(x: number, y: any) {
  const t: [number, string, [{ hi: any }]] = [x, "hello", [{ hi: y }]];
  return t[0] + t[2][0].hi;
}
```

Forward `x` and `y` to the original JS addition when those are the only
uses. Keep effects and throws from every initializer, including unread
elements. Start with dense literals, fixed indices, stores and `length`.
Distinguish a hole from an own property containing `undefined`.

For `const t: [number] = [0]` followed by `t.push(1)` and `return t.length`,
prove the original method, extensibility, writable length, valid index and
absence of interfering inherited properties before folding the result to
two. Bound growing state and update all aliases. On conditional publication
[materialize](docs/calls.md#deferred-materialization) the reachable graph
once. Test callback mutation, getters, custom iteration, holes and recovery.

## Numbers and layouts

Select storage separately for every argument, result and field. Float64
is the general unboxed Number representation. Choose Int32 or Uint32 from
ranges and uses across the computation. A counter in `[0, 1000]` and an
accumulator adding `0.1` need different treatment. Preserve explicit JS
bitwise truncation.

On speculative integer overflow recompute from the original operands in
Float64. Widening a wrapped result gets `2147483647 + 1` wrong. Keep JS
rounding, NaN, infinities and signed zero, including `0 * -1`. Non-numbers
may require coercion or concatenation. At joins convert on incoming edges.
Materialize a private reference before a tagged join unless all users
understand the private form.

Infer layouts per allocation site across branches, loops and calls. Flatten
children only where ownership, mutation and identity allow. Preserve key
order and distinguish absent properties during reconstruction. Separate
boxing at call boundaries from field storage with the fractional and
integer [tree controls](benchmarks/optimization/RESULTS.md#follow-up-on-recursive-calls-and-inline-fields).

### Recursive groups in Turboshaft

Solve mutually recursive signatures before compiling the bodies. Lower the
[current closed subset](docs/calls.md#closed-recursive-calls-on-x64) to
Turboshaft first, using existing call descriptors, explicit stack checks,
effects and internal links. Compare spills, generated instructions, image
size and throughput against the handwritten x64 path. Keep public JS entries,
transitive target guards and resource fallbacks.

A general non-leaf ABI needs precise frame maps, exceptional exits and
deoptimization translations. A suspended caller expecting Float64 must
accept a tagged return after callee deoptimization or deoptimize with it.

### Escape, lifetime and placement

Separate who can observe an object, how long its aliases live and where it
resides. Distinguish a fresh result from an alias of an argument. Follow
captures, exceptions, reentry and suspension. Unknown calls can retain
arguments. Simultaneously live instances need distinct identities.

| Placement | Condition to investigate |
| --- | --- |
| SSA values or register results | Recovery can reconstruct the identity from live fields. |
| Local stack | A bounded, addressable aggregate dies in its creating frame. |
| Caller or ancestor stack | All uses fit an older activation and intermediate callers can forward a hidden result pointer. |
| Region | The group has a common release point and a proven memory budget. |
| GC heap | A lifetime proof fails or materialization would cost more than direct allocation. |

A stack argument slot carries a value. An addressable stack object needs
ownership, lifetime and GC rules. Never expose a raw address as a tagged
reference. Before sharing storage across frames, extend [coordinated recovery](docs/recovery.md#coordinated-deoptimization)
to find owners, borrowers and forwarding frames at guards and suspended
calls. Root shells before filling fields and use one identity table across
physical and inlined frames. Restore pending returns and exception handlers
before resuming any affected frame. Materialize before unsupported boundaries,
including suspension across `await`.

### Managed storage and collection

Managed Double fields currently use mutable HeapNumbers. Inline doubles
need a distinct layout, validated descriptors, GC scanning, barriers, map
migration, reflection, serialization and recovery. Investigate reserving an
eight-byte slot through a Double-to-Tagged transition. Prove concurrent
marking and moving GC agree on the active layout even during migration.
Test generic stores through aliases under forced collection.

Evaluate non-moving spaces or pinning separately. Object Map keys require
stable identity through promotion and compaction and JS SameValueZero
semantics. Measure locality, pauses, fragmentation and peak memory.
Measure residual boxing in Ignition, including dynamic code, before considering
a wider NaN-boxed value with a new ABI, snapshot format and GC rules.

A heap-free executable requires a whole-program proof covering module
initialization, runtime helpers, exceptions and every reachable fallback.

## Built-in results

The [keys probe](benchmarks/optimization/PROBES.md#allocation-probes)
spent 32 young bytes per iteration on `Object.keys(obj).length`. Follow
aliases and all live frame states before eliminating the array. A later
enumeration after mutation cannot reconstruct the original keys.

Prove the captured intrinsic, preserve argument evaluation and count only
enumerable own string keys. Try a virtual object's known keys first, then
the pinned `ObjectKeys` builtin's enumeration-count and empty-indexed-elements
checks. Retain primitive conversion, nullish errors, proxy traps and throws.
Test symbols, shadowing, inherited and non-enumerable properties and replaced
methods. `Object.values` and `Object.entries` can run getters. Array methods
also require callback, hole, iterator and species semantics.

## Type analysis and finite values

Resolve relevant properties on demand. Compare handwritten interfaces,
mapped types and inferred schema types. Cache classifications by checker
type identity within a live program and bound recursion, unions, intersections
and diagnostic text. A validator's type predicate is advisory. Reuse an
actual check only if it implies the needed fact and still dominates the use.

[`moduleQueries`](compiler/typescript.ts) caches `typeToString` per type
within a batch of modules. [`isString`](compiler/frontend.ts) can still revisit every
union member at each use. Binary and comparison sites also write operand
descriptions to `module.ir.json`.

For [large literal unions](benchmarks/optimization/PROBES.md#literal-unions),
vary member count, use count and executable switch size independently.
Measure diagnostic IR size separately from image size. Forwarding a value
requires no membership test. A comparison needs one literal. A large switch
may benefit from a table with exact equality, preserving unmatched values,
case effects, fallthrough and default. Bound distinct layout keys early in
`typeKeys` independently of string unions.

For discriminated objects, compare folding, private integer tags and ordinary
string references. A table declared `as const` can still change through a
mutable alias. Validate the actual discriminant by UTF-16 content. Recover
the exact strings and missing fields on publication or deoptimization.
Never expose a private encoding to JS.

An optional `--allow-type-errors` mode remains a proposal. Measure checker
cost separately. Keep strict diagnostics by default, drop unreliable hints
and reject errors that prevent faithful emit, binding or execution.

## Loop and graph experiments

- Start affine SIMD with contiguous translations such as `out[base + i]`.
  Reuse [scalar range proofs](docs/loops.md#trip-and-range-proofs) and derive
  byte ranges per access before testing overlap. Interleaving needs its
  own lane schedule. Measure guard and code size costs on short loops.
- Investigate loop unswitching, invariant motion and superword-level
  parallelism across scalarized fields. Include packing, unpacking and
  spills. Preserve floating-point reduction order and individual rounding.
  Use V8's existing value numbering, load elimination and machine simplification
  before adding new memory analysis.
- Test producer-consumer fusion on `sum(build(depth, delta))`. Preserve
  addition order, additions of zero, effects, exceptions and termination.
  Keep a control requiring a live graph. Separately compare allocation
  and first writes in [published buffers](benchmarks/optimization/PROBES.md#allocation-and-first-touch).

## Differential testing

Extend [seeded tests](DEVELOPMENT.md#differential-testing) to structured
programs with branches, loops, calls and shared objects. Consider
[Fuzzilli](https://github.com/googleprojectzero/fuzzilli) for program
representation. Generate both matching and unexpected inputs. Compare
equivalent programs with optimizations enabled and disabled, including
alias identity and exception order. Reduce failures to a minimal program
and call sequence retaining the mismatch and relevant optimization.
