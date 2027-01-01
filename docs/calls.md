# Calls and objects

[Architecture](../ARCHITECTURE.md) · [Development](../DEVELOPMENT.md) · [V8 patch](../patches/v8.patch)

A public JS entry accepts ordinary JavaScript values. The host can inline
a known body, call a private leaf with selected scalar values, or retain
the ordinary call. Closed recursive groups have a separate private path.
The public entry and its bytecode stay available in every case.

| Decision | Evidence in `--explain` | Details |
| --- | --- | --- |
| Resolve a linked target | `stable-call` or `guard-call` | [Binding stability](#linked-calls) |
| Inline its body | `inline-root` | [Frame ownership](recovery.md#coordinated-deoptimization) |
| Transfer scalar arguments or results | `unboxed-call` or `aggregate-call` | [Calling convention](#compact-numeric-calls-on-x64) |
| Transfer only demanded fields | `field-demand` | [Recovery of omitted fields](#field-demand) |
| Update an existing identity | `writebacks` | [Mutations](#mutations-and-alias-identity) |
| Materialize a conditional escape | `materialize-before-call` | [Publication](#deferred-materialization) |
| Compile a recursive cycle | `closed-call` | [Record storage](calls.md#closed-recursive-calls-on-x64) |

These are compile-time decisions. Runtime guards can still select an
[alternative JS call](recovery.md#native-fallback-for-private-calls) or
resume at the original call in Ignition.

The V8 bytecode graph builder prepares the eager checkpoint after evaluating
arguments. An active AOT emission delegates to `BuildAotCall` in
`turbolight-call-lowering-inl.h`. This file also owns the scalar guards,
fallback joins and argument publication path. V8 defines the builder and
its private environment in one translation unit, so the implementation is
included after both definitions. Ordinary V8 calls keep their upstream
lowering path.

## Linked calls

A [linked cell](frontend.md#linked-bindings) identifies the declaration
behind an import or re-export. The value in that cell can change during
argument evaluation. For `f(changeF())`, JavaScript calls the `f` it
loaded before `changeF()`, even if the argument replaces the binding.

For normal hoisted functions the host prepares cold feedback and follows
the defining module's bytecode and predictions. Closed recursive groups remain
local. Unsupported foreign frames, including direct eval and missing nested
bytecode, keep ordinary dispatch. Namespace property calls retain their
receiver. No training calls are needed.

The graph builder records module loads in the function that emitted them.
For mutable bindings it compares the captured callee to the linked closure
at the original call checkpoint, after evaluating the arguments. Both
the scalar JS alternative and an Ignition resume use those arguments
and that callee. TurboFan applies its usual size and recursion limits.
Factory mode keeps independent native calls with inlining disabled.

A hoisted function is already initialized at link time. To use its identity
as a constant, the host scans the defining script's eager bytecode once per
linked program, including the initializer and nested functions. Each module store
rules out the named slot. Missing bytecode or direct eval rules out the
entire script. This proof says nothing about the purity of the body or
coercions in its arguments. The trace distinguishes `stable-call`,
`guard-call`, `ordinary-call` and actual `inline-root` records.

## Scalar definitions

`VisitScalarBytecode` in
`v8/src/compiler/turbolight-numeric.h` follows register copies, the
accumulator and numeric constants for private leaves, collection callbacks
and closed groups. Each consumer must prove a Number for each operand,
even when the computed result is dead. An unsupported scalar operation
rejects the candidate. A non-scalar bytecode passes to the enclosing
analysis, which must account for its effects or reject it.

The transfer keeps immediates on the right, implements negation by
multiplication by −1 and accepts an immediate exponent of two as a square.
It implements `>` and `>=` by exchanging the inputs of `<` and `<=`.
Negating the inverse comparison would change the result for NaN.
Remainder is available to TurboFan. The private backends decline it
because it can require an external helper.

`ScalarExpression` in `turbolight-scalar.h` records each definition once,
in dominance order. Number, Boolean and opaque JS values have distinct
uses. Comparisons produce Booleans for predicates or selects. Arithmetic
cannot consume those Booleans or an opaque value. A Number can travel
through the tagged ABI and still requires its guard. The machine graph
and the caller walk the same definitions from complementary sets of
result roots. `BindScalarExpression` emits the pure TurboFan nodes for
both omitted fields and fused callbacks. The closed-group solver instead
links Number requirements across recursive signatures and fields before
emitting any x64 instructions. It consumes comparisons at the next branch.

Constructing the definitions and walking backward from result roots cost
linear work and space in the definition count. Register lookup, path
interning, branch merges and recursive constraints have separate limits.
[Typed loops](loops.md) share the arithmetic capabilities and keep their
own range and memory proofs.

## Private leaves

The frontend supplies declaration locations,
parameter predictions, operation hints and command-line policy. It emits
no instructions for private calls. `BytecodeLeaf` in
`v8/src/compiler/turbolight-leaf.h` inspects the actual linked ordinary
function. It binds parameter registers, follows copies and records value
definitions in dominance order. Each supported arithmetic instruction
references earlier values. Literal definitions, path reads and writes
come from the same bytecode. The machine graph and any caller-side
reconstruction use the same value IDs.

For example, `return x + 1` and `return x + 1 as number` in the same
numeric declaration produce the same JS and the same call decision.
With `--no-inline` both use a private call. Passing `"4"` fails the
Number guard. The [JS call alternative](recovery.md#native-fallback-for-private-calls)
returns `"41"` and the next numeric input can use the private call again.

The analysis checks every instruction, including dead results.
Handlers, unsupported control flow, mutable captures, unknown calls and
unaccounted effects retain the original JS path. The walk accepts up to
16,384 bytecode bytes and checks a budget of 4,096 value definitions
between instructions. Finalizing the result can add path inputs. The
signature allows up to 252 inputs and 252 scalar results. Tree construction
budgets 1,024 fields. The host resolves
the signature and compiles machine code on the first usable edge per
caller graph. Reading a site table never compiles a private body.
`--explain` reports actual redirects, writebacks and demand masks.
The [measurements](../benchmarks/optimization/BYTECODE.md) compare build
time, image size, memory use and execution with the previous frontend.

With `--no-inline --no-unboxed-calls`, eligible number fields use a
private tagged calling convention. The caller checks the target and fields
and allocates a fresh HeapNumber for the result. The leaf accepts tagged
numbers, decodes Smis and HeapNumbers and fills that hidden result argument
without a safepoint. The original call checkpoint still describes the
literal. A failed guard can reconstruct it without repeating initializers.
Ordinary JS calls receive materialized values. No callee in another script
borrows a caller's stack storage.
The map used when allocating the literal and the map used for its field
checks must share the same canonical broker reference for TurboFan to
eliminate the allocation.

## Compact numeric calls on x64

The compact case carries up to eight numeric arguments or flat numeric
fields into a scalar helper. A numeric producer can also return two
doubles. The host uses the same value definitions and machine graph
lowering for compact and wider aggregate signatures.

The default build keeps normal TurboFan inlining available. With
`--no-inline` the compiler selects unboxed calls when eligible. Specify
`--unboxed-calls` to select this path while still allowing other functions
to inline. Use `--no-unboxed-calls` to measure the tagged scalar path or
`--no-scalar-calls` to disable both specializations. Look for
`unboxed-call` in `--explain` output. The private path adds no JS export.

The graph builder guards the previously loaded module target and the
numeric inputs after argument evaluation. A failed guard uses the
[native alternative](recovery.md#native-fallback-for-private-calls) where available or
resumes the call in Ignition. The public function retains its normal JS
calling convention and bytecode. A Float64 call descriptor carries the
private signature through TurboFan and Turboshaft. The instruction
selector recognizes the descriptor by identity within the synchronous
compilation. It uses V8's normal call operand placement, with a local
label as the target.

The x64 backend emits a direct relative call to an out-of-line arithmetic
function inside the caller's instruction stream. Arguments occupy xmm0
through xmm7 in order. A scalar returns in xmm0 and a pair returns in xmm0
and xmm1. V8 chooses temporaries and can leave forwarded arguments in place.
The small arithmetic fixtures need no stack frame in the helper. A leaf
cannot allocate, throw, call JS, reach a safepoint or deoptimize. All guards
and deoptimization metadata belong to the caller. A value returned to JS can
still need boxing. Extending this convention to allocating functions requires
a frame layout, stack maps and deoptimization support.

For a register-only Float64 signature, the compiler records the registers
V8 allocated to the body **after register allocation and before assembly**.
Assembly releases the instruction zone that owns the register sets. If no
general registers or spill slots were allocated, the caller treats every
allocated FP register as a fixed definition, including temporaries, unused
results and even read-only inputs. This conservative set leaves unrelated
loop state in registers. The x64 assembler's reserved scratch registers are
not allocatable by the caller. Mixed signatures, stack arguments or results,
spills, general-register use and handwritten recursive bodies retain full
call clobbers. A new lowering with implicit writes to allocatable registers
must account for them or use full call clobbers.

Repeated calls to the same numeric declaration or a peeled copy of the
same scalar call share a local label. Separate compiled callers can each
contain a copy of the helper. Relocating the caller preserves the relative
offset. The assembly test follows that offset and checks for double arithmetic
and a register return with zero inlinees.

## Mixed arguments and results on x64

With private calls enabled, a linked helper can return a fresh literal with
1 to 252 own fields. Each field can forward a tagged parameter or use
closed numeric arithmetic. A local literal can also supply the fields
for a numeric consumer or a direct tagged field read. The consumer takes
one object in its public signature. Both paths retain the public bytecode,
check the live module binding and guard numeric inputs in the caller.
The compiler falls back to the original call for unsupported expressions,
ambiguous bindings or unsupported literal layouts. Literal property order
comes from the actual boilerplate. An absent source prediction alone does
not prevent a private call.

The compiler host builds a machine graph for each private leaf. TurboFan
and Turboshaft schedule it, allocate registers and emit its instructions.
The helper has no calls, heap accesses, safepoints or exits to Ignition.
Only relocation-free code can be embedded behind a relative call in the
caller image. This includes small numeric leaves.

A single V8 call descriptor factory assigns arguments and results
independently in field order. The first eight doubles use xmm0 through
xmm7. The first four tagged values use rax, rdx, rcx and r8. Excess fields
use consecutive caller slots with V8's argument padding between the two
areas. Standard call lowering handles pushes, clobbers and stack result
loads. The caller projects the values and models the object using the
validated descriptor sequence. Tagged references stay visible to V8
across subsequent safepoints. An escaping result has ordinary heap
identity and write barriers. No stack object address crosses a call.

Use `--explain` to check `aggregate-call`, input and output classes, and
`stack-in` and `stack-out` slot counts. These describe the selected
signature. The assembly test separately checks the relative call,
stack load and store and absence of the result object's map.

## Fixed layouts with mixed fields

The frontend places no width limit on a fixed shape. A literal binding
includes ordered keys and, for a mixed layout, a parallel sequence of D
(double) and T (tagged) fields. V8 verifies the actual literal, constant
pool and matching definitions. Numeric fields use V8's mutable double
storage. Boolean, string, reference and unknown values retain JS tagging
and write barriers. A tagged prediction permits any JS value. Arithmetic
on it must still prove or guard its operands.

For a mixed layout, both processes construct the same descriptor sequence
on a private map root. Sharing the ordinary transition tree between two
incompatible representations can invalidate an earlier compilation. Cache
keys include instance capacity, ordered keys and representations. A map
in a deoptimization recipe can be a prefix of a larger layout and must
retain its original instance size. During relocation the loader validates
offsets and representations. String constants preserve UTF-16 code units.

On the pinned pointer-compressed x64 build up to 252 fields fit in the
object. A layout outside V8's fast representation uses the original
boilerplate in the owning bytecode constant pool. Creation and data-property
definition can use generic runtime paths without a feedback vector. This
keeps wide objects executable. It does not promise allocation elimination
for every shape. Use `compare_native.sh --mixed` for the local mixed loop.

## Field demand

The [source summary solver](../compiler/summaries.ts) propagates advisory
reads, writes and possible escapes along declaration edges, including
cycles. The executable decision belongs to the compiler host. Before
lowering calls in a graph, `TurbolightObjectUses` follows Ignition module
loads, local copies, literal allocations and call results. It unions field
reads across uses of the same linked producer in that graph. Separate
modules with identical source extents have separate masks. A write,
escape or ambiguous use can disable pruning. A graph may contain calls
outside this analysis, so recovery always retains the full JS result.

For the [nine-field example](../benchmarks/wide/fixture.ts), the private call
transfers two doubles each way. A backwards walk over value definitions
finds the inputs needed for those results. All argument evaluations and
numeric checks remain. The caller rebuilds omitted fields as pure graph
nodes over the original checked inputs. V8 can retain them for a frame
state or an escaping use and eliminate dead ones. The public entry still
returns the complete object. Use `--no-inline --no-field-pruning` to inspect
the full private signature.

The caller pass skips bodies above 8,192 bytecode bytes or 512 registers.
It limits register operands and copied branch state to 32,768 slots and
budgets another 32,768 key comparisons for result demand. Exhausting the
first budget discards the analysis. Exhausting the second keeps full
signatures for affected producers. Demand is local to one graph. Other
emissions reuse [verified bytecode](frontend.md#linked-bindings) and
compute their own demand, including when a helper appears in both graphs.

## Returning fresh numeric pairs in registers

A numeric helper can directly return a fresh object with two distinct
named numeric data properties. Both initializers must be closed arithmetic
expressions over the numeric parameters or constants. Shorthand properties
are supported. Returning an existing object, invoking a getter or reading
captured state would require a different proof.

For example, `step(x, delta)` can return
`{ scaled: x * 0.99999, increment: delta }`. The machine graph computes both
results from the original arguments. Register allocation must preserve any
input still needed by the other result. The public JS entry
continues to return a fresh object. Use `--explain` to check for
`unboxed-call=step f64=2 result=f64,f64`.

The caller projects the two doubles from the call. The graph builder
models a normal JS object with the callee's validated literal map and
mutable double fields. Field access specialization guards that map.
TurboFan can then eliminate the object and its two boxes when they are
only needed for local computation. Deoptimization after the call can
reconstruct the fields from frame state without repeating earlier effects.
If the object escapes, ordinary heap allocation in the caller preserves
identity, key order and mutation across garbage collection. This path
needs no stack-object pointers or shared frame storage.

## Nested results

For a closed result the host collects a postorder tree from the return
value. Each reference names a scalar definition, a Boolean root or an
earlier child allocation. Two fields may use the same scalar. Shared or
cyclic child identities, incomplete initialization and unsupported effects
keep the ordinary call. Repeated layouts still have distinct identities.

For a separate call, the private helper returns the selected scalar leaves.
For an inline call, TurboFan decides whether to inline. When it does, the
builder guards the parameters at the original function entry and lowers
the same pure recipes. Both paths construct the object graph from the
leaves up. A load of a child supplies a map prediction for the next guarded
access. Escape analysis can remove the entire tree or preserve a child
for an observable use. Opaque initializers keep the ordinary JS path.

The generic path can reference an inlined helper's literal boilerplate.
The image records its linked export, source extent and constant pool index.
The loader checks the declaration and literal kind before installation.

## Nested arguments and field demand

In the [distance example](../benchmarks/paths/fixture.ts), `run` passes the
result of `particle` to `distance`. Ignition loads of `position.x` and
`position.y` in the consumer identify two paths from its public argument.
The caller traces that argument to the linked producer and requests just
those two results. The private producer returns two doubles. The private
consumer takes those doubles and returns one. Neither call requires inlining.

The host interns each distinct path of up to 64 keys. A terminal load
covers its prefixes. Every property read must have a guarded path, even
a read whose result is discarded, because it could invoke a getter.
Arithmetic requires Number guards. A direct read can forward a tagged
value. Squaring and, in the frozen profile, `Math.sqrt` are supported.

For a fresh argument literal, the builder reads constants from V8's literal
description. Bytecode still evaluates dynamic initializers in order. For a
producer result, the builder uses the same tree as the recovery graph.
Child links predict layouts. The builder checks the actual map at every
level and loads current values before the call. A replaced child, accessor
or nonnumeric value can force a return to Ignition with the original argument.
V8 can remove redundant guards, loads and allocations.

## Composition across calls

The [composition example](../benchmarks/composition/fixture.ts) links a producer,
an object-to-object transform and a consumer. The compiler builds a separate
private machine graph for each function. The caller checks each live target.
An intermediate result can supply the paths for the next private call.
Each call keeps its own checkpoint and the public helper retains its bytecode.

One private plan can contain both input paths and a result tree.
A forward branch with an ordered less-than comparison and two pure
numeric arms can produce a select. Conflicting register values become
unknown at the join. The caller can recover a discarded field from the
same comparison and definitions.
Inlined transforms execute the original bytecode graph. The builder identifies
their literal sites by the inlinee and bytecode offset together.

A transform currently needs one object parameter and one literal return.
Arbitrary control flow, recursive private calls and effects keep ordinary
JS calls. Unknown uses retain the complete recovery graph.

## Mutations and alias identity

In the [mutation example](../benchmarks/mutation/fixture.ts), the helper
updates the same field twice through a child alias. The bytecode analysis
associates the root and child aliases with their access paths. A store
creates a new current value for its path. Subsequent reads use that
definition. A local holding the old value keeps its original definition.
Repeated updates such as `p.x += p.x` add one binary operation each.

The private helper computes the final values. The caller writes them back
in order of first write to each destination. Combining stores requires
ordinary writable data fields and no possible intervening observation.
The JS call can return a number, the original argument or `undefined`.

Before the call the caller checks each map, numeric operand and writable
data field. If two paths name the same key and one writes it, their owners
must be distinct. A failed check resumes the original call before the first
store. For example, a setter can observe earlier writes or throw. After a
successful call the caller stores the results into the original tagged
slots or mutable double boxes. No speculative check occurs between stores.
Escape analysis can remove the storage when the object stays virtual.

This lowering accepts one object argument, constant aliases and straight-line
numeric assignments. It excludes callbacks, arbitrary control flow and
unknown side effects. The ordinary JS entry remains available for every
helper. The image resolves
a captured local's function scope and context map from the loaded function
and native context.

## Deferred materialization

Keep a virtual identity for each dynamic allocation. On the first path
that publishes it to ordinary JS, materialize one heap object and redirect
all aliases to it. For two conditional logging calls, skipping both calls
avoids the allocation. Executing either or both costs one allocation.
The second call sees any mutations made by the first. At control-flow
joins preserve whether materialization already
occurred. Invalidate cached field values across calls that may mutate them.
When publication is unconditional, direct heap allocation may be cheaper.

The host tracks the origins of literals and flat private results through
register copies and forward branches. A disagreement at a join rules out
deferral if the alias is live. A publisher must be a conditional call
with an unused result. Captures, untracked uses, missing liveness,
resumable functions and local handlers prevent deferral. In a loop the
allocation must be local and all aliases must die before the backedge.
The host selects at most one candidate in a function with at most one
loop. The [caller analysis](#field-demand) also
bounds the bytecode length, register count and amount of state copied.

The graph builder keeps separate continuations before and after
publication. A join between virtual and real objects would force both paths
to allocate. Instead, each bytecode has at most two versions. On a first
ordinary call, the builder guards the layout, copies the current fields,
redirects every live register alias and passes the new identity to the call.
For multiple predicted targets this happens before dispatch. Each matching
branch uses the new identity in its lazy frame state and joins the
published continuation. A target miss resumes at the call with arguments
already evaluated. Later calls use the same object. Both paths rejoin at
the loop latch. An earlier failed guard uses normal V8 frame translation to
reconstruct the virtual identity and its aliases.

Use `--explain` to see each possible first publication as
`materialize-before-call`. These are static sites. Use the runner's
`--trace` option to measure `young_bytes` per call. This is the change in
the young allocation pointer, including any result boxing. A collection or
allocation area change yields `unknown`. This counter cannot prove the
absence of old-generation or external allocations.

## Closed recursive calls on x64

The compiler host binds a group of direct module
functions from their actual Ignition bytecode. It requires a reachable call
cycle, one or two arguments per function, a numeric public input signature
and a numeric result. A union-find solver connects values, formal parameters,
return values and named fields across every edge, including mutual recursion.
It rejects conflicts and unresolved values. Supported operations include
numeric constants, arithmetic, early returns, literal initialization,
own field reads and direct calls. Writes to existing objects, untracked
calls, exception handlers and control-flow joins decline specialization.

All private literals in the group must have the same set of own keys.
Only named reads can observe them, so field order can differ. The layout
packs inline Float64 values followed by 32-bit offsets into the owning
activation's buffer. Offset zero means null. No GC pointers enter the
buffer. No raw offset reaches a public entry, frame state or GC map.
The [region](runtime.md#reusable-regions) lives outside the JS stack. Managed objects still
use V8's ordinary field representations.

The graph guards the numeric inputs and all transitive module cells at
entry. A miss skips private execution and starts the original graph at
bytecode zero. The existing aggregate descriptor carries doubles into a local
x64 body and returns the numeric result and a fallback flag. The host
uses V8's assembler for relative calls, numeric registers and offset
registers inside the group. Each frame checks the isolate stack limit.
There are no safepoints or interpreter exits within these frames.
After 1,048,576 calls, a stack check failure or a null property
read, unwind normally and restart at the same bytecode. The group has
published nothing. Both edges share one copy of the original graph.
Binding the group selects generic bytecode lowering before graph
construction. The builder and later reducers use the same policy for
calls, site hints and object specialization. This avoids repeating a
failed prediction and retains the JS exception and deoptimization
continuations.

Numeric-only groups need no record buffer. Use `--explain` to see
`closed-call=run functions=3 record-bytes=16` for `trees`. This path works
with or without inlining. Disable it with `--no-unboxed-calls` or
`--no-scalar-calls`.

The runner [owns the region](runtime.md#reusable-regions) and can reclaim
pages between calls. No ordinary JS frame can hold a private offset.
