# Loops, private buffers and SIMD

[Architecture](../ARCHITECTURE.md) · [Recovery](recovery.md) · [V8 patch](../patches/v8.patch)

A loop can run faster by eliminating intermediate arrays, proving bounds
once, borrowing temporary storage or processing independent iterations
together. Each transformation needs its own proof. In particular, proving
an index is in bounds says nothing about whether a store changes the next
iteration's input.

| Decision | Evidence from `--explain` | What can still happen at runtime |
| --- | --- | --- |
| [Fuse ordinary array callbacks](#numeric-array-pipelines) | `collection-fusion` | A non-number can resume the original calls in Ignition. |
| [Specialize an index](#checked-indices) | `typed-index` | Overflow can still deoptimize. |
| [Generate a second scalar loop](#scalar-loop-versioning) | `typed-loop` | A failed range check selects the original loop. |
| [Use private storage](#private-buffers) | `buffer-candidate` describes analysis only | Constructor, length or capacity checks can still require managed buffers. |
| [Pack independent iterations](#simd) | `typed-memory` describes dependencies. `private-loop` or `managed-loop` with `simd=f64x2` identifies an emitted loop. | Aliasing, storage guards or a short trip can keep execution scalar. |

## Numeric array pipelines

In the frozen profile TurboFan can combine a chain of `filter` and `map`
calls, an optional reversal and a final `reduce` into one loop. A
`frozen-call` message alone identifies the method. `collection-fusion`
reports the number of stages and direction.

The reducer checks the closure kind, arity and eagerly compiled bytecode.
It follows locals and the accumulator with the [scalar transfer](calls.md#scalar-definitions).
Callbacks are limited to 256 bytecode bytes with parameters and numeric
constants as inputs. Comparisons can terminate a predicate. The initial
accumulator must be a numeric constant. Reverse traversal also requires
the preceding callbacks to ignore their index.

Ordinary array maps, array species and indexed prototype protectors must
be valid. Each intermediate has a single use and no surviving frame state
that needs its identity. Packed doubles already satisfy the numeric
contract. Tagged elements require a Number check before arithmetic because
coercion could run JS. On a miss, an eager checkpoint before the first
eliminated call allows Ignition to repeat only pure numeric work.

`map` and `reverse` preserve holes, `filter` compacts elements, and
`toReversed` and `toSorted` produce dense arrays. A hole that would reach
`toReversed` as an explicit `undefined` triggers fallback. A mutating
`reverse` can disappear only with an unobservable producer. Calls outside
the fused region retain their original semantics.

## Checked indices

After inlining and before TurboFan's loop variable optimizer and typer,
`turbolight-indices.h` walks backward from bounds-checked typed element
accesses through speculative addition, subtraction and multiplication.
Candidates have a two-input loop phi, a constant Int32 start and an
increment, decrement or constant integer step. Updates with exception
projections are excluded.

The forward walk specializes only operations from the counter to the
indices. Each speculative small-integer operation keeps its original
effect and control position. Representation selection proves narrowing
or inserts checks, so overflow can resume at the computation without
replaying preceding stores. The loop limit can still be fractional.
`typed-index` counts specialized counters and derived operations.
Bounds elimination is a separate decision.

## Scalar loop versioning

Before machine lowering and unrolling, Turboshaft looks for a small
two-block loop with one backedge. `TurbolightLoopPlan` records accesses
in program order, including view, base, external pointer, width, element
type, canonical index and read or write effect. `TurbolightTrip` describes
the counter interval. The planner admits up to 128 operations by V8's
upper bound and eight affine terms. These records live only during compilation.

The header tests `i < limit` with positive integer step or `limit <= i`
with negative step. The comparison uses Float64. Word32 counters support
affine and direct indices. Float64 counters support direct indices.
Start, limit, buffer, pointers and checked bounds must already be invariant
SSA values. Calls, extra exits, unknown checks and unsupported operations
prevent this transformation. Existing map and buffer guards remain.

Supported views include signed and unsigned 8-, 16- and 32-bit integers,
Uint8Clamped, Float32 and Float64. Bounds use each view's element count.
Both copies keep V8's element conversions, including unsigned widening,
integer wrapping, ties-to-even clamping and Float32 rounding. Float16 and
BigInt views are outside this subset.

### Trip and range proofs

Check the loop at its actual entry, which can follow a peeled iteration.
Require exact nonnegative Int32 start and limit, using non-deoptimizing
round trips for Float64 values.

- **Ascending direct access** requires `limit <= bound` and
  `limit <= INT32_MAX - (step - 1)` so even the final update fits.
- **Descending direct access** requires `start < bound`. Each update
  starts at a nonnegative counter, so even the final overshoot fits Int32.
- **Translated indices** of the form `base + i` can use one exclusive
  extent, `limit` ascending or `start + 1` descending. In Word64 add the
  zero-extended Word32 base to the extent. Require the sum to be at most
  both the view length and 2³¹. This can reject valid negative offsets.
- **General affine indices** allow checked Word32 addition, subtraction
  and multiplication without minus-zero checks. Only one operand of a
  product may vary. Evaluate the graph in Word64 at the start and at
  `limit - 1` ascending or `limit` descending. Check that every intermediate
  fits signed Int32 at both endpoints. Each operation then has Int32
  inputs, fits Word64 and remains affine, so its extrema occur at the
  endpoints. Check each derived index against zero and its own exclusive
  bound at both ends. The interval can include extra indices for nonunit steps.

`CloneSubGraph` produces native copies with a shared exit. The fast copy
uses integer comparisons and plain Word32 updates and omits the proven
bounds checks. For a Float64 counter a parallel integer phi drives
addressing. The original phi preserves an initial `-0` for data and frame
states. Subsequent exact nonzero integer steps cannot produce negative
zero in this domain. Accumulators keep their original precision.

Both loops retain stack checks, frame states and memory order. A failed
guard takes the original loop at its **current** counter and accumulator.
An actual out-of-bounds access there can still deoptimize. `bounds`
counts distinct index/bound pairs and `affine` counts proven operations.

### Nested guard placement

The trip guard checks the counter interval and final update. The range
guard also needs bounds and affine inputs. Walk enclosing loops outward
until a forward preheader is missing or a definition fails to dominate it.
Word32 constants can be recreated there. The range guard can move at most
as far as the trip guard. `trip-hoist` and `range-hoist` report crossed
levels. In [matrix-kernel](../benchmarks/matrix-kernel/fixture.ts) the
dimension check crosses two loops while row offsets stay at the inner entry.

Only non-trapping arithmetic on available values moves. Moving a conversion,
map check, metadata load or peeled access could add effects on a zero trip.
The branch and cloned body stay at the inner loop. A miss cannot replay rows.

## Private buffers

A temporary typed array can use the runner's [4 MiB region](runtime.md#reusable-regions)
when every effect before its last use is private or safely repeatable.
Both profiles enable this by default. `--no-private-buffers` is the managed
control. Native feature bit 5 identifies the region descriptor with buffer
counters. Other supported hosts leave embedder slot 3 null.

### Eligibility and guards

1. Follow the normal result of a one-argument construct with identical
   target and new target. In the pinned engine a global lookup and the
   generic `Construct` builtin can produce this pattern. Check every use,
   including peeled accesses, aliases and frame states. Map checks, types,
   metadata and element pointers must agree on one fixed view kind.
   A candidate alone cannot establish that the constructor is intrinsic.
2. Analyze the suffix from the first uncaught construct in the entry
   block. Require supported two-block loops, polls on backedges and
   numeric inputs available before construction. Reject unrelated calls,
   stores, other memory and escaping views. Final Number boxing can happen
   after the last private access. General JS double-to-integer truncation
   can call a stub and stays managed. Word32 integer stores can qualify.
3. Split immediately before construction. The original graph and clone
   share the evaluated lookup and arguments. Check each actual constructor
   against its native-context slot, numeric operands, a common nonnegative
   Smi length and capacity before borrowing any storage.

Up to eight views can share one SSA length. All targets must already be
available before the first construction. A second global lookup between
constructs can have effects and prevents the combined transformation.
Divide usable capacity by the sum of widths before multiplying by length.
Pack independent spans widest first. Each preceding width is a multiple of
the next, so odd lengths need no padding. Shared backing stores and nested
owners are excluded.

### Initialization and failure

There are no JS calls, safepoints or managed stores while the bytes are
live. No frame state or JS object contains a private pointer. The clone
checks unproven accesses and replaces deoptimizing checks with branches
to the original construction. It polls V8's no-heap-write interrupt
request while clearing and at loop checks. A pending request stays pending.
Discard private work and restart the entire interval, including all views.

For ascending Word32 loops starting at a nonnegative constant, the limit
can convert the guarded length. If the maximum length plus `step - 1`
fits Int32, each visited counter is in bounds and the final update fits.
Check original bounds on the forward edge. Peeled accesses and unrelated
limits retain checks. A strided loop can pass this proof and leave gaps.

Clear exactly the requested span unless a separate proof establishes a
full write before reads. Require a unit-step direct store in an unconditional
loop with no reads of that span. Ascending Word32 covers `[0, length)`.
Descending Float64 covers `length - 1` through zero. A peeled iteration
requires a matching endpoint store on the forward edge. Checked Float64
index conversions use an integer round trip and restart on failure.

Walk from construction to the certified loop header and reject any earlier
reachable read of the span. For positive lengths `0 < length` and
`0 <= length - 1` are true. Follow both edges of other branches. At zero
length no private access can succeed. An interrupted fill never publishes
partial bytes. `--keep-buffer-zeroing` isolates the benefit of this proof.
Traces count successful buffers, restarts per group and fully cleared bytes.

### Returning to managed code

One loop-free suffix can follow private work. Its entry must dominate
every block in the suffix, with only forward jumps into the entry and no
successor outside. Check every incoming edge, including phi operands and
frame states. Permit constants, pre-construction values and untagged
Word32, Float32 or Float64 results. Reject new private frame states, live
views and raw pointers.

Leave that suffix out of the clone. The private and managed paths join
before any further call, store, throw or deoptimization. V8 merges scalar
results and handles the original continuation. No restart edge leaves
the continuation. A view needed after a callback must stay managed.

## SIMD

The private and managed paths share one schedule and packed emitter.
Only independent, directly indexed unit-step Float32 or Float64 loops
with a store and no loop phi except the counter qualify. Reductions keep
their original order. Hosts without SIMD128 execute scalar code.

### Dependence and aliasing

Compare every access pair involving a write, including a store with itself
across iterations. At most `A × (A + 1) / 2` pairs exist for `A` accesses.
Distinct private spans are disjoint. Distinct managed views can share
bytes. For example, a store to `out[i]` can change the next load from
`a[i + 1]` when the output starts one element later.

For an identical origin and equal element widths, reduce checked constant
affine terms to `scale * counter + offset` on the guarded domain. With
equal scales and nonzero stride (`scale * step`), equal offsets imply
same-iteration access. Different residues modulo stride prove disjointness.
A possible cross-iteration collision or repeated constant address is a
carried dependence. Unhandled slopes, coefficient overflow and mixed
widths at one origin stay unknown. Preserve program order inside each
iteration and decline packing for carried or unknown dependencies.

For uncertain managed origins, verify the pointers came from the views.
After trip and range guards, a nonempty packed loop requires an off-heap
base and fixed, attached, unshared, mutable buffers. Check the view has
`extent * element_width` bytes. For each uncertain pair involving a store,
check actual data pointers including view offsets against the two byte
ranges. Including the prefix before the initial counter is conservative.
Two disjoint views on one buffer can pass. Retain the views and memory
effects across packed accesses. `managed-ranges` reports these checks.

### Lane order, rounding and interrupts

Group two iterations in increasing address order. Ascending pairs use
`[i, i + 1]` when the second index is below the limit. Descending pairs
use `[i - 1, i]` when `i > limit`, then subtract two. Compare the next
counter as signed because it can reach −1. Require exact nonnegative Int32
endpoints for Float64 counters and keep an observable `-0` start scalar.
Emit both lanes of an earlier access before either lane of a later access.

Broadcast invariant numbers and form exact index pairs. A Float64 pair
transfers 16 bytes, possibly unaligned. A Float32 pair transfers exactly
eight bytes in the low half of a register. Reading 16 could cross a span
boundary. Widen to Float64 before double arithmetic and round back at
the original narrowing operation. Each add, subtract, multiply and divide
retains its own rounding step.

Poll between groups. Private loops can discard work and restart on an
interrupt, with zero or one scalar tail iteration on success. Managed
loops reserve at least one scalar iteration for the original stack check
and frame state. A failed storage guard starts scalar at the original
counter. After any packed store an interrupt resumes scalar at the first
unprocessed element. Restore both the Float64 counter and integer index
together. If no pair ran, preserve the original start.
