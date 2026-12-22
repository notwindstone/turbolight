# Turbolight

Turbolight targets the code quality of a warmed V8 top tier on the first
invocation of strict JavaScript. TypeScript supplies predictions. JavaScript
semantics, including observable side effects on a failed prediction, are the
contract. No representative execution or production training run is required.

## Target system

```text
build host
  TypeScript program + checker
    ├─ strict JavaScript + source mapping ──→ V8 parser → Ignition bytecode
    └─ typed operation sites and allocations ────────────────┘
                          ↓ bind and verify
             annotated bytecode + function summaries
                          ↓
              TurboFan → Turboshaft → native code
                          ↓
                 versioned application image
                          ↓
deployment
  validate → instantiate contexts and layouts → install native entries
                    ↕                                ↓ deopt
              V8 runtime and GC ←──────────────── Ignition
```

The host owns speculation, optimization, instruction selection and linking.
Use V8's bytecode as the common executable IR. Bind the typed frontend records
to that IR before building the optimizing graph. This keeps one definition of
evaluation order, exception handling, live registers and interpreter resume
positions. Let V8 build SSA. Avoid maintaining a second JS implementation in
the TypeScript frontend.

The deployed engine needs the object model, builtins, GC, stack walking,
exception handling, loader, deoptimizer, interpreter and parser/bytecode
generator for dynamic code. Ship no Sparkplug, Maglev, TurboFan, tiering
scheduler or optimization profiling. Audit feedback-vector users individually.
Separate state required by interpreter operations and closures from counters,
type recording and IC training. Use feedback-independent handlers where needed.
Build-time tools may still need the optimizer to generate builtins.

Treat this as a separate build target. Move artifact decoding and installation
out of the compiler library before removing that dependency. Verify the link
map, binary size and runtime behavior. Disabling tiers in d8 is only a test
configuration. A loader must be able to install validated native code with
write/execute separation even when runtime code generation is forbidden.

## Binding predictions to execution

* Source content and compiler settings identify a build input. In a linked
  graph each canonical file has its own module instance, even when two
  inputs are identical. A binding resolves to a declaration in its defining
  module. A frontend site identifies an operation in that declaration by
  source span. Spans use zero-based UTF-16 offsets with an exclusive end.
  An allocation site can produce many distinct objects at runtime.
* Map emitted JS positions back to TypeScript. Within the exact bytecode body,
  check the opcode, operands, property key and applicable source range. Address
  a bound site by function ID, bytecode identity and bytecode offset. Omit
  ambiguous or eliminated sites. Traversal ordinals cannot account for
  constant folding, lowering or duplicated code.
* Keep declared types, speculative representations and proven facts distinct.
  A type assertion cannot remove a guard. A dominating check or a validated
  dependency can. Kill facts across effects that can invalidate them.
* Feed bound facts directly to graph construction and specialization.
  Do not fabricate a profiled feedback vector. Unsupported sites retain
  generic semantics. Report missed specializations with source spans, the
  failed assumption and the chosen fallback at build time.

### Shapes and numbers

Predict layouts from allocation sites, including initialization order,
prototype, elements kind and property attributes. An interface describes
accessible fields. It does not specify their physical order or exclude extra
keys. Prefer one guarded layout, then a small set of alternatives where
worthwhile. Reordered or extra fields can take a generic path without forcing
a dictionary conversion. Accessors, proxies and unknown mutations require
ordinary JS behavior.

For [milestone 1](benchmarks/milestone1/fixture.ts), validate the captured
receiver and resolve the real Map and field descriptor in each isolate.
Only then use the field offset for `outer.value`. The current Double layout
uses a mutable HeapNumber. Keep arithmetic in float64, preserve NaN and
negative zero, and respect representation, constness and write barriers on
stores. Register invalidation dependencies even for descriptor changes that
can occur without changing Map identity. Never serialize a heap address as
the layout contract. The local `inner` should become two scalar values with
no heap allocation in the loop.

## Speculation and native fallback

The deployed runtime has no optimizing tier to rebuild a retired entry.
The host can [recover locally](#local-fallback-for-binary-operations)
from some addition and strict comparison misses and use
[alternative native paths](#native-fallback-for-private-calls) for scalar
calls and closed groups. A direct numeric argument miss can also
[resume in Ignition for one invocation](#invocation-only-deoptimization).
Other guards can still retire the entry.
The [recovery milestones](ONGOING.md#native-recovery-in-four-milestones)
describe how to extend coverage.

### Shared value and effect analysis

Use the [frontend](compiler/frontend.ts) for predictions and declaration
relationships. Bind them to bytecode, then let the host decide which
specializations are legal and profitable.
For each use, distinguish what JS can do, what the types predict, and how
to store the value. For example, a Number may live in an Int32 register,
a Float64 register or a tagged slot.

| Evidence at an operation | What the optimizer can do |
| --- | --- |
| Constant, allocation or fact proved by control flow | Use the fact even if it contradicts a type assertion. |
| Dominating check or validated dependency | Reuse the fact while its preconditions hold. |
| Inferred type, annotation, `as T` or non-null assertion | Choose a candidate fast path and guard its unproved requirements. |
| `any`, `unknown` or missing prediction | Use facts from JS operations and callers. Keep a generic operation where needed. |

Extend the [call summaries](#function-specialization-across-calls) and V8's
SSA analyses. Track constants, possible value kinds, small sets of values,
numeric ranges, layouts, call targets and allocation identities. Track
which aliases an operation can read, write or publish, whether it can
throw and which callbacks it can invoke. A call may invalidate a field
read while leaving the already loaded primitive unchanged.

At joins retain facts true on every incoming path and merge possible
values. Revisit affected uses when a summary changes. Bound work across
loops and recursive groups by widening growing sets to a coarser fact,
such as String. Share summaries within a build and limit specialization
per function and image. If a budget runs out, discard precision and keep
the ordinary JS path. Avoid repeating a whole-program scan per caller.

### Type assertions and recovery

An [assertion](https://www.typescriptlang.org/docs/handbook/2/everyday-types.html#type-assertions)
performs no JS conversion. In `const x = "4" as unknown as number`,
the bytecode proves that `x + 1` produces `"41"`. Discard the conflicting
numeric prediction. With an unknown input the decision is different.

```ts
export function run(x: unknown) {
    return (x as number) + 1;
}
```

Check only what the operation needs. A Number check permits unboxed
addition. On a miss, the original `+` may concatenate, invoke coercion or
throw. Choose a continuation based on the cost and the live state.

1. **Local fallback.** Run the generic operation with the already evaluated
   operands. Merge its result, effects and control into the native graph.
   Keep the exception edge. A joined result may need a tagged representation.
2. **Alternative native path.** For a longer specialized region, share a
   wider or more general implementation when it saves repeated checks.
   [Loop versioning](#loop-analysis-and-native-fallback) is one precedent.
3. **Deoptimization.** When a native continuation is too costly or cannot
   represent the live state, reconstruct it in Ignition. Resume before
   the first pending operation, preserving completed effects exactly once.

For example, if a getter produced `x`, a failed check must use that value.
If coercion has already run, resuming at the original addition could run
it again. Place the check before coercion or provide a later continuation.

### Local fallback for binary operations

The AOT bytecode graph builder shares lowering across register operations,
immediate operands and comparisons. A number or heap constant that contradicts
the prediction selects the unhinted JS operation directly. Otherwise a
predicted numeric `+`, or a numeric or string `===` (including the comparison
in `!==`), can split before coercion. Both profiles use the same rules.

The builder tests the evaluated operands once per distinct unknown value.
Only the successful branch narrows their types and emits `NumberAdd`,
`NumberEqual` or `StringEqual`. The other branch uses ordinary JS semantics.
With one matching constant, a failed type check proves strict inequality.
With two unknowns, both might have the same unexpected type or refer to
the same object, so the slow branch must compare them.

Local recovery and private calls share a Number guard. For a tagged
entry parameter, a Smi contributes its signed value. On the other edge
the guard checks for a HeapNumber before loading its Float64 payload.
The two values meet at a numeric phi. Computed values and inlinee
arguments use a type test that can fold away after inlining. Loading
their payload explicitly could force an intermediate box.
The original tagged operands remain available to the fallback. Turboshaft
keeps AOT return blocks containing a call or JS primitive conversion shared
when cloning them would duplicate those operations at a merge.

The generic operation uses the usual exception edge and lazy frame state.
The environments merge at the next bytecode with its normal liveness and
checkpoint rules. This preserves finished coercions across a later guard
failure. The joined addition can yield a string or BigInt, and subsequent
numeric uses still need their own checks.

`--explain` reports `local-fallback` with the fast operation and bytecode
offset for each split. A graph shares four splits across its body and
inlinees. A loop disables further expansion, including before its header
where a split could interfere with range checks. The host also skips splits
when binding finds a reference back to the owner or a directly self-referencing
callee. This conservative recursion policy avoids boxing intermediate results
on each return. Deferred publication and OSR use the existing lowering.

### Native fallback for private calls

On x64 the graph builder can keep a [private scalar call](#scalar-calls-across-module-functions)
and the original JavaScript call in the same graph. The caller captures
the target before evaluating arguments. Once they are ready, it checks
the captured closure for a mutable binding and every required Number
input, including stack arguments and inputs unused by the private body.
Only the successful edge gets the narrower types and private descriptor.

On a miss, the original call bytecode reads the captured target, undefined
receiver and arguments from the alternative environment. A cold,
non-speculative JS call retains the usual exception edge and lazy frame
state. Coercion can run user code, throw or replace the binding. Later
loads observe those effects. A later deoptimization can resume after
the completed call. The public helper can itself deoptimize, and V8 can
still require coordinated caller recovery for shared objects.

The builder checks arity, recovery eligibility and successful leaf code
generation before extending a region to a call. It caches the compilation
outcome. A declined call rejoins before ordinary lowering. The two
environments stay separate across register moves, loads and eligible
calls. If another check fails, its edge joins the earlier misses
**before** that call. Each bytecode has at most one alternative. This
keeps intermediate doubles unboxed on hits, including through addition,
subtraction, multiplication and division when both fast operands already
have Number proofs. The other path uses generic arithmetic. A control
join, unsupported instruction or exhausted budget merges the live values,
effects and control. A merged function value retains its binding prediction
only while every incoming edge agrees on the cell and declaration.
Loop phis cannot establish agreement before their backedges arrive.
The call still checks mutable targets.

The alternative runs in a scope that restores the fast environment and
requires a fresh checkpoint on exit. Debug checks couple the alternative
to the current bytecode offset and protect hint ordinals, handler and
publication state. Only an exception can add a successor to the active
handler during this second visit.

The four-site [code expansion budget](#local-fallback-for-binary-operations)
also pays for each copied call and arithmetic operation. Each copied call
allows up to 16 intervening loads or moves. The same loop, recursion,
OSR and deferred-publication exclusions apply. Field paths, writebacks
and aggregate results retain the existing deoptimization checkpoints.
Use `--explain` to see `region-fallback=call` at call guards or
`region-fallback=entry` for a [closed group](#closed-recursive-calls-on-x64).
Each `region-guard=Number` line gives the bytecode offset and zero-based
input index checked by that site. These are compile-time diagnostics.
There is no per-invocation miss counter or persistent record of the
input that failed at runtime.
The [measurements](benchmarks/optimization/REGIONS.md) cover both profiles.

### Invocation-only deoptimization

When a direct numeric argument fails a guard in an installed function,
V8 can reconstruct the current invocation in Ignition and leave the
same TurboFan code installed for the next call. The four-site limit
above bounds duplicated code. It places no limit on the number of
eligible exits or how often they can fire. There is no counter on hits
or misses. [Repeated misses](benchmarks/optimization/INVOCATION.md)
can therefore cost more than staying in Ignition.

**Identify the guard.** For `x * y`, both checks can have the same
bytecode offset, reason and frame state. During synchronous AOT emission,
Turboshaft records a check only when its value is a direct parameter
other than the receiver and the check has no feedback source. The check's
deoptimization parameters carry its identity through lowering. Instruction
selection associates it with a single eager exit for a non-inlined JS
frame. Assembly assigns the final exit number after sorting. No generated
instruction or runtime argument scan is needed on the successful path.

**Preserve the reason.** Release builds normally omit most numeric
deoptimization reasons. For each eligible exit, the assembler writes
`DEOPT_REASON` and `DEOPT_ID` at the return PC. The image copies those
relocation bytes unchanged. The emitter also appends a protected literal
containing ordered records of exit number, zero-based argument index and
expected reason. The installer checks the order, eager exit range, arity
and reason and stores the records in trusted memory owned by that code.
Bodies without eligible checks need no extra literal.

**Decide at the exit.** The host and deployed runtime require active,
unmarked TurboFan code, an eager non-OSR exit, and a single ordinary
interpreter frame without throw or restart handling. The exit computed
from the return address must match the installed relocation ID. A binary
search finds the guard. Its reason must agree with the relocation and its
original tagged argument must fail the corresponding Number or
Number-or-Oddball test. Reading the incoming formal avoids confusing it
with a reassigned interpreter register. No user coercion runs during
classification. Missing records, intermediate values, map checks, range
checks and ambiguous frame states retain V8's usual behavior.

An eligible exit uses V8's `kUnaffected` path. V8 still materializes
objects, restores the context and resumes at the existing bytecode
continuation. [Coordinated deoptimization](#coordinated-deoptimization)
takes precedence for suspended borrowers. A dependency invalidation,
including one triggered by the resumed bytecode, can still retire the
entry. The runtime never reinstalls code.

**Observe the resume.** For `export function run(x: number, y: number)
{ return x * y; }`, run the installed image with three argument lists.

```sh
scripts/run_image.sh --trace build/app.tli '[2,3]' '[2,"4"]' '[3,4]'
```

The results are `6`, `8` and `12`. The middle call reports
`exit=1 input=1 reason="not a Number or Oddball" resume=ignition offset=2 recovery=invocation`.
All three calls report `native=1`, which describes the entry after return.
The [image tests](compiler/image.test.mjs) also call the host-only
`Turbolight.callerTier` before and after a multiplication. The running
frames are `turbofan/turbofan`, `turbofan/ignition`, then
`turbofan/turbofan` on the same instance.

### JavaScript and complex TypeScript types

**Current behavior.** `--module` accepts `.js` and `.mjs` through `allowJs`.
The checker can infer predictions without annotations. Both frontend modes
reject reported semantic errors in [`checkProgram`](compiler/frontend.ts).
An unpredicted operation can still execute in a native function.

**Plan.** Use the same analysis for typed and untyped inputs. In a closed
call to `square(5)` with a known `x * x` body, the caller supplies the
numeric fact. In `10 * 20 + x` with `x: any`, fold the multiplication
independently of the addition. Neither use requires a declared type.

For `user.id + 1`, ask the checker for the relevant property and possible
operand kinds. A handwritten interface, a mapped type and a type inferred
from a TypeBox schema should have equivalent opportunities. Query resolved
properties on demand, cache results by type identity and query within the
live program, detect cycles and bound expansion of unions and intersections.
An opaque result loses only the affected prediction. A validator's type
predicate is a hint. Reuse an actual runtime check only if its success
implies the required fact and intervening effects preserve it. Runtime
package resolution remains a [separate limitation](#checking-the-compiler-frontend).

Keep strict diagnostics by default. A proposed `--allow-type-errors` mode
would report semantic errors, drop unreliable predictions and compile
valid emitted modules. Syntax, binding, resolution and emit failures that
prevent faithful execution still fail the build, as do unsupported runtime
features. Measure the cost of checking separately before considering a
mode that skips semantic diagnostics. Neither option exists today.

### Large string literal unions

Consider `HugeUnion` containing every string literal from `"string1"`
through `"string10000"`. The [frontend](compiler/frontend.ts) already
recognizes unions of string literals as string-like for selected operations.
The type disappears during emit. Its size alone should add no runtime
membership test, lookup table or specialized function to the image.

| Use of `x: HugeUnion` | Proposed lowering |
| --- | --- |
| Forward `x` unchanged | Pass the value through. No membership check. |
| `x === "string42"` | Compare with that one string by value. Any non-string gives `false` without coercion. |
| `x.length` | Use a string fast path for any primitive string. Preserve ordinary property access on a miss. |
| A switch testing three literals | Dispatch on the three tested values and keep the original unmatched path. |
| A large switch over literal cases | Consider a shared lookup table if its cost beats ordinary dispatch. Verify exact equality on a hit and preserve fallthrough and default behavior. |

Even a switch covering every declared member can receive `"outside"`.
Only a proof about the incoming values can make that path unreachable.
Preserve the order and effects of dynamic case expressions. Restrict table
dispatch to cases where skipping comparisons is safe.

Today [`moduleQueries`](compiler/typescript.ts) caches `typeToString`
per type within a module. Binary and comparison sites still include the
operand descriptions in `module.ir.json`. Formatting a type once does
not prevent repeated traversal of its members by `isString`.

**Plan.** Classify a large union once per checker type and reuse the
result across sites and modules in that program. Bound diagnostic text
per site and avoid copying member lists. When precise alternatives are
too expensive, retain a cheap common prediction if available or use
generic JS. Measure member count and use count independently. A large
type used at one comparison and a large executable switch have different
scaling costs.

### Private encodings and discriminated objects

```ts
const Literals = { one: "literal1", two: "literal2" } as const;
type T = { kind: typeof Literals.one; value: number }
       | { kind: typeof Literals.two };
```

**Plan.** If the producer and consumer agree on the exact possible values,
fold a known discriminant or encode `"literal1"` and `"literal2"` as
private integer tags `0` and `1`. A branch can select a payload at a known
offset. The second variant lacks `value`. Preserve that distinction from
an own property containing `undefined` when reconstructing a JS object.

`as const` leaves the table mutable through aliases. For example,
`const alias: { one: string } = Literals` permits `alias.one = "other"`.
Prove or guard the actual reads. A layout alone cannot prove a field's
string value. Check incoming strings by UTF-16 content, including strings
constructed at runtime. Keep unrecognized values on an ordinary path.
Never expose a private tag to JS. Restore the exact string on publication,
generic use or deoptimization. Across calls, use the same encoding or
translate it. Compare conversion costs and table size with keeping ordinary
string references. The same analysis can track small sets of numeric
literals, enum values, booleans, nullable references and call targets.

Object unions pose a separate problem. Today `ProgramPredictions` accepts
up to 64 layouts for a field access. Above four, all must agree on field
offset and representation. Group compatible accesses, validate the actual
receiver and descriptors, and fall back on unexpected layouts or writes.
Bound work early in `typeKeys` by deduplicating with a set and stopping
once the distinct key budget is exceeded. These layout limits have no
bearing on the number of strings in `HugeUnion`.

### Direct and indirect eval

The host already checks for `ResolvePossiblyDirectEval` when deciding
whether linked exports are stable and foreign frames can be inlined.
Direct eval can access local bindings. Preserve those restrictions when
dynamic scope is possible. [Indirect eval](https://tc39.es/ecma262/multipage/global-object.html#sec-performeval)
such as `(0, eval)(code)` or `eval?.(code)` uses the intrinsic's global
environment. Code created by `Function` also lacks the caller's lexical
environment. Verify the actual target before relying on intrinsic behavior,
especially in `--compat`.

Treat dynamic code as an effectful call. It may throw, mutate globals or
invoke a closure that reaches local state. Invalidate affected facts while
retaining independent local facts. Indirect eval alone should require
neither deoptimization nor a ban on optimizing the caller.

## Allocation across function boundaries

**Planned design.** The current runtime can reconstruct several inlined
calls from one optimized frame. Sharing unboxed objects across independently
compiled native frames requires the additional machinery below.

### Virtual object milestones

| Priority | Deliverable | Status |
| --- | --- | --- |
| 1 | Logical virtual object IR with stable allocation identities, ordered shapes, typed initial values, uses and effects | Implemented |
| 2 | Fixed layouts of arbitrary field count and mixed representations | Implemented |
| 3 | Calling convention for aggregate arguments and results in registers and stack slots | Implemented on x64 for closed leaves |
| 4 | Nested virtual objects and dead-field elimination | Implemented for fixed trees and closed numeric consumers |
| 5 | Composition through several independently compiled functions | Implemented for chains of closed numeric transforms |
| 6 | Interprocedural mutation and alias analysis | Implemented for guarded numeric updates and immutable aliases |
| 7 | Deferred materialization and coordinated deoptimization of affected frames | Implemented for conditional publication and shared heap identities |
| 8 | Local, caller and ancestor allocation of objects | Bounded reusable regions for closed recursive groups on x64 |

A stack argument slot in priority 3 carries a value. A stack object in
priority 8 has an address, identity, lifetime and GC obligations. Keep these
decisions separate.

The [closed recursive path](#closed-recursive-calls-on-x64) implements
part of priority 8. The next steps, in proposed implementation order, are

1. Infer [signatures and layouts](#numeric-representations-across-calls-and-storage)
   across branches, loops and calls with multiple record types.
2. Lower [recursive groups through Turboshaft](#recursive-groups-in-turboshaft).
3. Extend [escape and lifetime analysis](#escape-lifetime-and-placement)
   so more programs qualify for scalar, stack or region placement.
4. Support managed references in regions and
   [coordinated materialization](#coordinated-deoptimization).
5. Add inline doubles to escaping managed objects.
6. Eliminate intermediate graphs through
   [producer-consumer fusion](#producer-consumer-fusion) where legal.

### Numeric representations across calls and storage

V8 stores small integers (Smis) directly in tagged values. Machine
Int32, Uint32 and Float64 values in registers or stack slots also need
no per-value heap allocation. Packed double arrays store their elements
inline in the backing store. Boxing can still occur at a tagged boundary
or in a managed object's Double field. Measure those costs separately.

**Plan.** Select the representation of each argument, return and field
independently. Use Float64 as the general unboxed Number representation
across linked calls, including recursive edges. Keep managed references
tagged and visible at safepoints.
Solve signatures together for mutually recursive functions. Check external
inputs and live targets after argument evaluation. Retain the ordinary JS
entry and use it when the private contract cannot be established.

Select Int32 or Uint32 from ranges and uses across the whole computation.
An integer counter in `[0, 1000]` can use Int32. An accumulator starting at zero
and adding `0.1` should start in Float64. An integral input alone says
little about the result of `x / 2`. Keep operations in Float64 if checking,
converting and maintaining two paths costs more than narrowing saves.

For a speculative integer addition, check exact representability of the
inputs and detect overflow. On overflow compute the Number result from
the original operands in Float64. Converting a wrapped sum would turn
`2147483647 + 1` into a negative number. Prefer a native continuation
where feasible. Preserve JS rounding at each operation, NaN, infinities
and signed zero, including `0 * -1`. Keep explicit JS bitwise truncation
separate. A non-number can require [generic addition](#type-assertions-and-recovery)
with observable coercion. Widening alone cannot handle that case.

Extend the equality solver with facts about possible JS values, numeric
ranges, allocation identities and nullability. Propagate these facts to
a fixed point across calls and SSA joins. Select storage separately. At a
Phi joining Int32 and Float64, convert the integer on its incoming edge.
A number and a string can join as tagged values. Materialize a private
reference before a tagged join unless all users support the private form.

Infer layouts per allocation site. For a rectangle containing a point,
the point can have its own layout and the rectangle can hold its offset.
Flatten the point into the rectangle only when ownership, mutation and
identity permit it. Preserve JS key order in reconstruction recipes even
when the physical layout groups fields by representation.

Keep the existing frameless leaf path. A general non-leaf entry needs stack
checks, precise frame maps, exception continuations and deopt translations.
If a callee can resume in Ignition, a suspended caller expecting Float64
must have a continuation accepting a tagged return or deoptimize with it.
Initially restrict private execution to closed computations with no such
exit, guarding before entry and retaining a safe fallback on resource limits.

For private aggregates store numeric fields directly as doubles. Separate
layout from placement and keep references compressed where possible.
For managed JS objects a Double descriptor currently denotes a mutable
HeapNumber. Inline bytes require a distinct validated layout, GC scanning
rules, load/store lowering, map migration, reflection, serialization and
deopt support. Never write raw doubles into scanned tagged fields. A generic
store of a string must preserve identity and may generalize the field without
requiring dictionary mode. Keep ordinary layouts at observable boundaries
until all consumers understand the new representation.

For the first managed implementation, investigate reserving an eight-byte
slot across a Double-to-Tagged transition. A generic store could then
reuse the slot without resizing the object. Prove that concurrent marking
and moving GC always agree with the active layout, including during map
migration. Invalidate dependent code and apply the new write barriers.
Test through aliases, reflection, Ignition and forced collections.

Use the trees fixture at depth 8 with delta 0.01 and 1 as controls. The
fractional baseline uses 30,648 young bytes for 511 nodes, versus 18,396
for integer inputs. Isolate argument and return boxing from field storage.
Check actual native calls and field accesses, total memory including private
storage, GC, stack limits, exceptional exits and steady throughput against
Node and Bun. Include unrelated shapes, recursion patterns, aliases and
failed predictions. Reduced young allocation alone does not establish speed.

Longer term, measure residual boxing in dynamic code including Function
and eval before considering a universal 64-bit NaN-boxed value. This could
eliminate primitive HeapNumbers in Ignition too, but widens compressed
generic slots and changes the runtime ABI, snapshots, GC and NaN handling.
Explicit Number wrapper objects must retain identity.

### Closed recursive calls on x64

**Implemented subset.** The compiler host binds a group of direct module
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
The [region](#reusable-regions) lives outside the JS stack. Managed objects still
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

### Reusable regions

The standalone Linux x64 runner reserves one 4 MiB anonymous writable
mapping per single-threaded isolate when loading an image. It publishes
its descriptor in isolate embedder slot 3 and clears the slot before
unmapping on exit, including exceptions. No process address is serialized.
A failed reservation, `TURBOLIGHT_NO_REGION=1`, or a host without a region
(such as the d8 test harness) selects the original graph for record groups.
Linux backs the mapping on demand. No growth helper, stack probing or
capacity retry is needed. This is not recoverable page-by-page commitment:
OS memory pressure after successful reservation can still kill the process.

Each private entry starts the register cursor at 8. The aligned record
size must fit the capacity, and the unsigned cursor must not exceed
capacity minus record size before each allocation. Recursive producers
and consumers share that cursor. The only exit unwinds all private frames;
the cursor dies on either outcome. No independent owner can enter during
that interval: the group cannot call JS, suspend or reach a safepoint.
Reentry would require separate marks and lifetime checks. Managed pointers
would require tracing and relocation, including partially built records.

The cap fits 262,143 16-byte nodes (depth 17). Depth 18 exhausts capacity
and would also exceed the independent call budget even with more space.
Fallback discards private work and runs the original graph once. This is
safe only under the closed group's existing no-publication proof.
After eight consecutive public calls using at most 512 KiB, the runner
asks Linux to discard pages above that threshold. The delay avoids
repeated faults when alternating large and small calls. See the
[depth sweep](benchmarks/optimization/RESULTS.md#reusable-private-regions)
for timings and memory measurements.

### Logical objects in the frontend

The version 2 `virtualObjects` table in `module.ir.json` describes source
sites. Each ID indexes a literal in one module. Ordered keys and prototype
identify a shared shape. Each initializer has a span and a type prediction.
The [source index](compiler/virtual-objects.ts) records immutable aliases,
loads, stores, returns, direct call arguments and possible escapes for
diagnostics and layout predictions. These records cannot authorize
elision, replay or reconstruction of an initializer.

The host follows the linked function's Ignition registers and accumulator.
Its literal boilerplates supply the property order and static values.
Each dynamic definition supplies a value at its own bytecode offset.
A private call can qualify even when the frontend has no literal hint,
for example when the keys are quoted. TurboFan owns the dynamic identities,
effect chain, frame states and final allocation elimination.

### Virtual arrays and tuples

**Plan.** Extend bytecode analysis of [object literals](#logical-objects-in-the-frontend)
to array allocations, including those in plain JavaScript. A tuple type
predicts positions and element kinds. Derive the actual length, present
indices, element values and nested allocation identities from the producer
and subsequent effects. Distinguish a hole from an own `undefined` element.

```ts
function read(x: number, y: any) {
    const t: [number, string, [{ hi: any }]] = [x, "hello", [{ hi: y }]];
    return t[0] + t[2][0].hi;
}
```

With only these uses, forward `x` and `y` to the original JS addition.
Neither array nor the object needs to be allocated on that path. The
unknown type of `y` affects addition independently. Retain any initializer
that can throw or cause effects, even for an unread element.

Start with dense literals, fixed in-bounds indices, stores and `length`.
For `const t: [number] = [0]` followed by `t.push(1)` and `return t.length`,
the result can be the constant `2`. First establish the original method,
ordinary extensible receiver, writable length, valid index and absence
of interfering inherited properties. Update the virtual length and element
values through all aliases. Bound the virtual state for growing arrays.

Use [deferred materialization](#deferred-materialization) when only one
branch passes `t` to unknown code. Reconstruct the array and reachable
children once, sharing identities with existing aliases. Subsequent reads
must observe callback mutations. Preserve the same state on exceptions
and deoptimization. Materialize before unsupported operations such as
untracked indexing, prototype-sensitive hole reads or a custom iterator,
or keep the original allocation if cheaper.

### Nested results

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

### Nested arguments and field demand

In the [distance example](benchmarks/paths/fixture.ts), `run` passes the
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

### Composition across calls

The [composition example](benchmarks/composition/fixture.ts) links a producer,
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

### Mutations and alias identity

In the [mutation example](benchmarks/mutation/fixture.ts), the helper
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

### Fixed layouts with mixed fields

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

### Heap-free deployment goal

The long-term goal is a smaller standalone executable for a proven
heap-free program. A loop with no surviving allocations is insufficient because
module initialization, runtime helpers, exceptions and deoptimization
can each require a managed heap. A future link profile must prove that
every reachable path is supported without those dependencies. Keep the
normal runtime and Ignition fallback until that proof is available.

### Escape, lifetime and placement

Returning a fresh object proves that it can outlive its creator. Its caller
may consume it locally. Make three decisions separately.

1. **Escape analysis** tracks who can observe each logical object. Compute
   summaries to a fixed point across recursive call groups. Distinguish a
   fresh result from an alias of an argument. Track field reads and writes,
   retention through arguments, closures or globals, identity observations,
   exceptions, callbacks and conditional publication. Several effects can
   apply to the same object. Assume unknown calls can retain their arguments.
2. **Lifetime analysis** follows aliases through those summaries to find
   the youngest activation that remains live for every use. Include exception
   paths, reentry and suspension. Each simultaneously live instance needs
   distinct storage, even when produced at the same site in a loop.
3. **Allocation placement** chooses the cheapest proven representation.
   Consider call frequency estimates, copying, register pressure, stack
   budgets, recursion depth and the cost of materialization. Report the
   choice and the limiting assumption at the allocation's source span.

Use the following preference order where legal and profitable.

| Representation | When to use it |
| --- | --- |
| Scalar replacement | Fields can stay in SSA values and identity can be reconstructed. |
| Register return | A small result can cross a specialized call as individual fields. |
| Local stack | A bounded aggregate needs addressable storage only in its creating frame. |
| Caller stack | The result outlives the creator and all uses fit in the caller's lifetime. |
| Ancestor stack | Intermediate callers can forward a destination owned by an older activation. |
| Region | A group has a proven common release point but variable or excessive stack requirements. |
| GC heap | Lifetime is unbounded, the proof fails, or earlier placement costs more. |

For example, suppose `main` calls `transform`, which calls `createPoint`.
The creator returns a fresh point, the transform mutates and returns that
same point, and `main` consumes its coordinates. With no other escape,
`main` can reserve one slot and pass its address through both calls using
a hidden result parameter (`sret`). The creator initializes the slot
directly. Neither call needs to be inlined. A callee returning an existing
object must preserve its identity instead of copying it into that slot.

Keep the ordinary JS entry alongside guarded specialized entries. Start
with a read-only helper taking scalar fields. For addressable aggregates,
use a private layout and calling convention. Never expose a raw stack
address as a tagged JS reference. Describe live managed fields in precise
GC maps at every safepoint, including partially initialized destinations.
Regions need equivalent tracing, a memory budget and cleanup on exceptional
exits. Move live state to durable storage before its owner unwinds or
suspends across `await`.

### Deferred materialization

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
loop. The [caller analysis](#function-specialization-across-calls) also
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

### Coordinated deoptimization

**Deoptimize all affected native frames together.** If `transform` fails
a guard while using `main`'s point, letting Ignition update a heap copy
while `main` resumes with stale stack fields would violate JS semantics.

**Current calling conventions.** A private arithmetic helper has no safepoints
or independent bailout. Its caller owns the guards, live values and recovery
graph. Inlined frames share V8's translation and materialization table.
Every ordinary JS call receives a GC-visible object before it can suspend.
This object provides the shared identity for all physical frames.

On an invalidating eager bailout or a candidate invocation-only exit,
the runtime inspects the reconstructed frames and suspended callers from
the same module. An object in a formal
argument slot conservatively indicates a possible borrow. The runtime
includes the caller and repeats the check for forwarding frames. It marks
the affected code and V8 patches the suspended return addresses together
before any JS resumes. The current frame enters Ignition immediately.
Suspended frames reconstruct at their lazy deopt continuations on return
or exception. None can execute stale native code. This can invalidate
unrelated code with object arguments. Scalar-only calls can stay native.
The loader resolves catch scopes from the bytecode constant pool.

**Before sharing raw stack storage**, extend this protocol as follows.

1. Record ownership, live aliases, field locations and interpreter
   continuations at guards and suspended call sites. Find the full set of
   dependent activations transitively, including owners, borrowers and
   intervening frames needed to rebuild the call chain.
2. Before any affected frame resumes, reconstruct the chain as one
   operation. Use one identity table across physical and inlined frames.
   Reuse existing heap objects. For virtual objects, allocate and root
   shells before filling fields so cycles and aliases survive GC.
3. Restore Ignition registers, pending returns and exception handlers at
   the correct bytecode continuations. Preserve completed effects exactly
   once. No affected activation may resume against its old representation.
   Unrelated native callers may remain native.

If a boundary cannot participate in coordinated reconstruction, materialize
before crossing it or decline the specialization. Apply the same rule to
unknown callbacks and asynchronous suspension.

### Built-in effects and collection

The [frontend summaries](compiler/builtins.ts) record conditional
effects and source spans in `module.ir.json`. These are inputs for future
escape analysis. A TypeScript library signature identifies a candidate.
The optimizer must independently prove or guard every precondition.
Freezing `Array.prototype.map` still leaves receiver overrides, proxies,
species constructors and callbacks to account for. The callback receives
the array and can retain it. For an ordinary writable array using the
original `push`, inserted objects become reachable through the receiver.
Both summaries remain diagnostic until those receiver checks exist.

Keep moving GC initially. Use stable identity hashes and identity comparison
for object Map keys, with JS SameValueZero semantics for all keys. An address
hash requires stability through promotion and compaction or a relocation
protocol. Evaluate pinning or non-moving spaces separately using Map-heavy
and allocation-heavy workloads, pause time, throughput, locality, fragmentation
and peak memory. Scalar replacement needs neither stable addresses nor a
different collector.

#### Eliminating unused built-in results

**Plan.** Extend [producer-consumer fusion](#producer-consumer-fusion)
to operations whose result is only partially observed. For example, trace
the result of `Object.keys(obj)` to uses of its length, including through
a local alias. Prove that no other use or live deoptimization state needs
the result array, or provide a valid reconstruction from the original
enumeration. Re-enumerating after a mutation can change the result.

Establish the actual intrinsic and preserve evaluation of the callee and
all arguments in order. A frozen global does not rule out a local binding
named `Object`. In `--compat` guard the captured target or keep the call.
Count only [enumerable own string keys](https://tc39.es/ecma262/multipage/abstract-operations.html#sec-enumerableownproperties).

1. Fold the count for a virtual object with proven keys and attributes.
2. For an eligible ordinary object, reuse the pinned V8 `ObjectKeys`
   builtin's checks for a valid enumeration count and empty indexed
   elements. Read the count before the builtin would allocate and copy
   the keys. A Map alone need not describe indexed properties.
3. Otherwise preserve the original operation, including nullish input
   errors, primitive conversion, proxy traps and their exceptions.

`Object.keys` skips ordinary property getters. `Object.values` and
`Object.entries` read values. Even when only length survives, getters can
throw or change the enumeration. Similarly, preserve
callback effects, holes and species construction in `map` and `filter`,
and iterator behavior in `Array.from(set)`. Removing a temporary result
requires proving which effects can be omitted or keeping them in order.

#### Numeric array pipelines

In the frozen profile, TurboFan can combine a chain of `filter` and
`map` calls, an optional reversal and a final `reduce` into one loop.
Pass `--explain` to see `collection-fusion` with the number of stages and
the traversal direction. A `frozen-call` message alone only identifies
the method.

When graph construction encounters a closure, the frozen profile can
run the fusion pass. The reducer checks the actual closure kind, arity
and available bytecode from eager module compilation. It follows locals
and the accumulator with the [shared scalar analysis](#shared-numeric-specialization).
Parameters and numeric constants are the only inputs. Comparisons can
terminate a predicate.
The initial accumulator must be a numeric constant. Reversing the traversal
also requires that preceding callbacks ignore their index. Unsupported
operations leave the original calls in place.

The loop requires ordinary array maps, valid array species and indexed
prototype protectors, and single-use intermediates with no surviving
deoptimization state that needs their identity. A packed double is already
a number. Tagged values must pass a number check before entering the
expression. An object can invoke arbitrary code through coercion, even
when TypeScript declares a number. On failure Ignition resumes from an
eager checkpoint before the first eliminated call. Earlier loop iterations
can safely repeat because they performed only numeric work.

`map` and `reverse` preserve holes, `filter` compacts values, and
`toReversed` and `toSorted` produce dense arrays. The loop skips holes
only when the original pipeline would skip them. A hole that would reach
`toReversed` as an explicit `undefined` causes fallback. Copying methods
outside the fused region retain their original semantics. A mutating
`reverse` can disappear only with its unobservable producer.

## Turboshaft optimization plan

**Partially implemented.** The V8 build host already specializes private
calls and tracks field demand. Further optimizations below build on that
analysis. Turboshaft remains the optimizing backend and V8 the code generator.
This plan adds no LLVM dependency. The deployed runtime needs no new compiler
or profiling pass.

The host can see several linked functions. Use that view to compute
summaries and select specializations before compiling individual functions.
TurboFan binds these decisions to actual JS operations, guards and frame
states. Turboshaft uses the resulting graph to optimize loops, memory
accesses and machine operations before instruction selection. Keep the
TypeScript frontend responsible for predictions and source locations.

### Function specialization across calls

The [source summary solver](compiler/summaries.ts) propagates advisory
reads, writes and possible escapes along declaration edges, including
cycles. The executable decision belongs to the compiler host. Before
lowering calls in a graph, `TurbolightObjectUses` follows Ignition module
loads, local copies, literal allocations and call results. It unions field
reads across uses of the same linked producer in that graph. Separate
modules with identical source extents have separate masks. A write,
escape or ambiguous use can disable pruning. A graph may contain calls
outside this analysis, so recovery always retains the full JS result.

For the [nine-field example](benchmarks/wide/fixture.ts), the private call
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
emissions can repeat binding and analysis of the same transitive callees.

**Proposed extensions**

1. Extend field and effect summaries with richer alias relationships,
   argument capture, exceptions, allocation and calls to unknown code. Propagate
   effects to a fixed point across recursive groups. Treat unknown effects
   conservatively. This follows the approach of LLVM's Attributor.
2. Use interprocedural sparse conditional constant propagation (IPSCCP) to
   find constant arguments and reachable branches. Include unknown callers
   of public exports. A constant at one call site applies only to that call
   unless all possible callers supply it.
3. Use function specialization when different callers need different code.
   Select private versions by constant arguments, guarded layouts, known
   call targets and required result fields. Reuse identical versions. Limit
   code growth per function and per image. Keep the ordinary entry available
   when a guard fails or the compiler reaches the limit.
4. Extend argument promotion beyond closed expressions. Remove
   a field only if neither JS code nor a deoptimization frame needs it.
   Preserve the evaluation order of initializers that can throw or cause
   side effects, even when the caller discards their values.

For example, specializing a helper for a constant `debug = false` can remove
a logging branch. Recompute the helper's escape summary after that change.
An object that escaped only through the log call can then stay virtual.

### Shared numeric specialization

**Implemented subset.** The compiler host shares the meaning of scalar
bytecodes, the facts needed to use them and the range and memory proofs
for typed loops. V8 still handles general JS operators and their ordinary
feedback, effects and frame states. The [broader analysis proposal](#shared-value-and-effect-analysis)
includes facts that these bounded analyses do not infer.

**From bytecode to values.** `VisitScalarBytecode` in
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

**Guards and recovery.** An arithmetic proof covers only the scalar
operation. The surrounding transformation owns the effects and chooses a
point from which execution can continue.

| Region | Required evidence | On failure |
| --- | --- | --- |
| [Private call](#scalar-calls-across-module-functions) | Check captured target, current field owners, maps, write aliases and the full numeric signature before pruning arguments or committing stores. | Use the captured JS call for eligible scalar misses. Otherwise resume at the call in Ignition and rebuild omitted fields from guarded values. |
| [Closed group](#closed-recursive-calls-on-x64) | Check transitive targets and numeric inputs at entry. Confine all writes to private records. | Use the original graph on entry misses or after unwinding exhausted private execution. |
| [Fused callbacks](#numeric-array-pipelines) | Validate maps, protectors, numeric inputs and a replayable effect chain. | An eager exit can repeat pure iterations from the first eliminated call. |
| [Typed loop](#loop-analysis-and-native-fallback) | Prove or guard the counter range and every participating view. Prove independence before grouping iterations. | Keep scalar execution on a guard miss. A poll resumes after completed managed stores. Only a validated private region can discard its writes and restart. |

**From scalar indices to packed loops.** The common arithmetic list
connects Ignition, simplified operators, Float64 machine operations,
private buffer eligibility and packed lowering. Its checked index subset
drives both walks in `turbolight-indices.h` and the Word64 endpoint and
Word32 loop operations in `turbolight-loops.h`. A predicted integer is
still speculative until the checks or range proof succeed.

`TurbolightLoopPlan` records each access in program order with its view,
pointers, element type, width, canonical index and read or write effect.
Initialization, dependency analysis, direct addressing and SIMD consume
those records. `TurbolightTrip` derives a common exclusive extent and
guards exact endpoints, overflow, direct bounds and signed zero. Managed
loops may hoist available checks. A private region can also prove a bound
from its checked allocation length. The dependency analysis supplies the
restart or resume policy to the packed emitter.

Constructing the scalar definitions and walking backward from result
roots take linear work and space in the definition count. Register lookup,
path interning, branch merges and recursive signature constraints belong
to the enclosing, separately bounded analyses. Fusion limits a callback
to 256 bytecode bytes. A loop admits at most 128 operations by V8's upper
bound and eight affine terms. Dependence analysis compares at most
`A × (A + 1) / 2` pairs for `A` accesses, including store self-pairs.
The shared facts live only during compilation. They add no serialized
records or extra loop versions. See the [build and runtime measurements](benchmarks/optimization/SHARED.md).

### Recursive groups in Turboshaft

**Plan.** Reuse the aggregate call descriptor machinery for private
signatures with register and stack arguments. Solve the signatures of a
recursive group before compiling any body. Give each member a private
entry and resolve internal call edges when linking the image. Keep the
public JS entries and live binding guards. Use field demand, aliasing and
register pressure to choose between scalar arguments and an addressable
record with an explicit owner.

Lower the existing closed subset first. Express branches, calls, checks
and memory effects in the graph so V8 schedules instructions and allocates
registers across calls. Compare the generated code, spills, image size and
throughput with the current x64 assembler path. Extend to JS calls and
managed allocation only once frame maps, exceptional exits and tagged
return continuations can recover every suspended caller.

### Producer-consumer fusion

**Later experiment.** Deforestation can remove a temporary object graph
when a consumer uses only the fields supplied by a known producer.
Derive the opportunity from call summaries, field demand and value flow.
For `sum(build(depth, delta))`, a fused recursive call could return each
subtree's sum directly. Preserve the original addition order and the
additions of zero for null children, which can affect negative zero.

Fusion interleaves consumption with construction. Prove that this change
preserves observable effects, exceptions and termination. Account for
shared subgraphs, identity observations, evaluation counts and deopt
state. Decline fusion when the proof fails. Keep a separate workload
that requires a live graph and a way to disable fusion so allocation and
traversal costs remain measurable.

### Loop analysis and native fallback

**Implemented: checked integer indices.** After inlining and before
TurboFan's loop variable optimizer and typer, the AOT host walks backward
from bounds-checked typed element loads and stores through speculative
numeric addition, subtraction and multiplication. A two-input loop phi
with an Int32 constant start and a direct increment, decrement or constant
integer step is a candidate. Updates with exception projections are skipped.
The forward walk specializes only arithmetic on paths from those counters
to the checked indices. `--explain` reports `typed-index counters=...`
and the number of derived arithmetic operations, not eliminated checks.

V8's speculative small-integer operators retain the effect and control
position of the update. Representation selection must prove the narrowing
or insert checks. Overflow and unexpected operands can therefore deoptimize
at the original computation, without replaying preceding stores. This can
retire the native entry even when a wider index calculation would succeed.
Loop limits need not be integers. This first pass retains the existing
typed-array guards. See the [measurements](benchmarks/optimization/RESULTS.md#checked-integer-indices).

**Implemented: native scalar loop versioning.** After graph construction,
before Turboshaft machine lowering and unrolling, the AOT host looks for
small two-block loops with a single backedge. The header tests `i < limit`
with a positive constant integer step or `limit <= i` with a negative one.
The comparison uses Float64, with a Word32 or Float64 induction variable.
Float64 counters support direct indexing; Word32 counters also support
affine indices. The start and limit must be loop invariant.
The buffer, base, external pointer and checked bounds must already be
loop-invariant SSA values. The pass neither reads new array metadata nor
assumes a TypeScript prediction is true. It declines calls, other exits,
unrecognized checks and operations outside a restricted set. Existing
map and buffer validity guards remain in place.

**Numeric views (6.3e).** A loop can mix signed and unsigned 8-, 16- and
32-bit integers, Uint8Clamped, Float32 and Float64. Check each index against
its view's length in elements, not the backing store's byte length. Keep
V8's element operations, conversions and memory order in both loop copies.
This preserves unsigned widening, integer wrapping, Float32 store rounding
and dependencies through overlapping views. The pass admits selects and
round-to-nearest-even for clamping; it does not narrow JS arithmetic or
admit Float16 or BigInt views. See [measurements](benchmarks/optimization/RESULTS.md#numeric-views).

At the loop entry, possibly **after** TurboFan has peeled an iteration,
require exact nonnegative Int32 start and limit with non-deoptimizing
round-trip checks for Float64 inputs. For ascending direct accesses require
`limit <= INT32_MAX - (step - 1)` and `limit <= bound`. For descending
accesses require `start < bound`. Each descending update starts at `i >= 0`,
so even the final overshoot fits Int32. A parallel integer phi drives the
fast Float64 loop's comparison and addressing. Keep the original phi for
data and frame states, including an initial negative zero. Convert the
integer update back to Float64; a nonzero integer step cannot produce
negative zero within this domain. No floating-point accumulator is narrowed.

**Affine indices.** Admit up to eight checked signed Word32 additions,
subtractions and multiplications without minus-zero checks. At most one
operand of a product may vary. Evaluate this expression graph in Word64
at the start and at `limit - 1` (ascending) or `limit` (descending). These
endpoints cover a superset of the visited indices for nonunit steps. Check
that each intermediate fits signed Int32 at both endpoints. By induction,
each operation then has Int32 inputs, fits Word64 and is affine throughout
the interval, so its extrema occur at endpoints. Check each derived index
against zero and its own exclusive bound at both ends, even when two
indices use the same view. No memory access moves ahead of a guard.

Turboshaft's `CloneSubGraph` builds two native paths with a common exit.
The fast copy uses an integer comparison and plain Word32 addition and
omits only the proven bounds deoptimizations. Both copies retain stack
checks, frame states and the original order of loads, stores and arithmetic,
including overlapping views. A failed guard enters the original loop at
its current counter and accumulator, not the beginning of the function.
That loop can still deoptimize on an actual out-of-bounds access.
`--explain` reports `typed-loop step=1 bounds=3` for `array-add`; it counts
distinct index/bound pairs, not dynamic executions. `affine` counts proven
arithmetic operations. See [results and code size](benchmarks/optimization/RESULTS.md#affine-indices-and-descending-loops).

**Nested guard placement.** Schedule two parts of the proof independently
before copying the graph. The trip guard checks the start, limit and final
update. The range guard adds the index and bounds checks. Walk enclosing
loops from inside out, stopping at a missing forward preheader or a value
whose definition does not dominate that preheader. Word32 constants can
be recreated there. The range guard depends on the trip guard as well as
the bounds and affine inputs, so it can move the same distance or less.
`trip-hoist` and `range-hoist` count crossed loop levels in `--explain`.
For example, `matrix-kernel` checks the dimension once before both outer
loops but checks the two row offsets at the inner entry.

Only non-trapping arithmetic on available SSA values moves. In particular,
do not speculate conversions of tagged values, buffer loads, map checks or
the peeled iteration. An enclosing loop can run zero times. Keep the actual
fast/slow branch at the inner entry and clone only the inner loop. A failed
check cannot restart completed rows. This is not general loop-invariant
code motion; runtime induction steps and nonlinear indices remain unsupported.

For independent translations `base + i`, the counter interval has exclusive
upper bound `extent = limit` ascending or `start + 1` descending. Add the
zero-extended Word32 base and extent in Word64. Require this exclusive end
to be at most `2^31` and at most each applicable view length. A nonempty
interval makes a negative base fail the unsigned test. All visited indices
then fit nonnegative Int32, even when the last index is `INT32_MAX`. This
conservative check can decline a valid negative offset. More complex affine
expressions keep the two-endpoint proof. See [measurements](benchmarks/optimization/RESULTS.md#nested-loop-guards).

**Private typed-array investigation (6.3f.1).** On the pinned AOT host,
`arrays`, `array-mirror`, `array-alloc`, `array-touch` and `matrix` all
use `LoadGlobalNoFeedback` followed by the generic `Construct` builtin
in both profiles. Looking only for `CreateTypedArray` would miss them.
To reproduce, use `compiler/compile.mjs --host` with a wrapper that runs
`tlcompile --trace-turbo --trace-turbo-filter=run --trace-turbo-path=DIR`
followed by the original arguments. Use a separate directory per build.
Inspect `V8.TFTurboshaftBuildGraph` and its Properties before loop versioning.

In `arrays` the global lookup result supplies both target and new target.
The construct call's `DidntThrow` result feeds frame states, map checks,
metadata loads and typed element operations. Both loops have a peeled first
iteration with its own element access and interrupt check. Both residual
loops qualify for scalar versioning. The empty and nonempty paths have
separate returns, and the latter boxes the sum after the loop.

**Allocation and first touch.** Both [`array-alloc`](benchmarks/array-alloc/fixture.ts)
and [`array-touch`](benchmarks/array-touch/fixture.ts) publish a fresh
2 MiB `Float64Array` in a module variable, so the buffer escapes.
`array-alloc` reads only the length and last element. `array-touch` also
writes one double every 4 KiB. In the [December measurements](PERFORMANCE.md#array-allocation-and-reuse),
Node.js 26.15.0 took 6 µs per call without those writes and 1,016 µs
with them. Turbolight took 396 µs and 995 µs respectively.

Node's median process-wide minor page fault count rose from 4,027 to
19,899. The difference of 15,872 matches 512 pages per array across
24 warm-up and seven measured calls. This is consistent with Linux
deferring the cost of providing writable pages until the first write.
The 6 µs measurement says little about the cost of filling the array.

When evaluating changes to the managed backing-store allocator, run
both tests and compare minor faults alongside timings. Check where each
allocator initializes memory before attributing the gap to eager zeroing.
Any deferred initialization must still let JavaScript read zeros from
every unwritten element, including through the published reference.

**Buffer use diagnostics (6.3f.2a).** With `--explain`, inspect generic
single-argument constructs whose target and new target are the same SSA
value. `buffer-candidate view=...` identifies the normal call result in
the input graph, not an allocation known to be fresh. `uses=local-Float64`
means the view has Float64 map checks and matching element operations,
including base and external pointer loads from that same view. Local SSA
aliases need no special treatment. Counts include peeled accesses and
frame-state input edges. Returns, stores, calls, unsupported metadata and
other unrecognized uses are rejected. Even an ordinary constructor can
produce a candidate: the diagnostic does not establish its identity,
numeric length, absence of effects, or safety of discarding frame states.
It does not change the graph.

**Restart diagnostics (6.3f.2b).** For local views, analyze the suffix from
an uncaught construct in the entry block through all returns, including
peeled iterations. This conservative boundary can reject work after the
last use. Require supported two-block loops, a poll in each backedge block,
numeric inputs available before construction, and no unrelated calls,
stores or memory accesses. Allow number boxing immediately before return
as an exit operation. `arrays` reports `region=restart-candidate loops=2
polls=4 exits=2`. A candidate still requires runtime guards, checked
accesses, interrupt handling and replacement of deoptimizing operations;
the original graph is not itself safe to replay. `array-mirror` currently
declines a checked Float64-to-Int32 conversion, and `matrix` needs other
buffers. These diagnostics do not enable private execution.

**Guarded private execution (6.3f.3a).** Private buffer lowering splits the
entry just before construction and clones the analyzed suffix in Turboshaft.
The original constructor and loops remain available. A native-context load
checks the evaluated target against the intrinsic, not a result map. Require
a nonnegative Smi length, numeric operands and sufficient region capacity.
Both paths share the evaluated lookup and arguments. Only the standalone
runner owns embedder slot 3; other supported hosts must leave it null.
This is the same host ABI as for recursive records, not an arbitrary
embedder interface.

The clone borrows one aligned span without a shared cursor. No other owner
can enter: no calls, safepoints or managed stores occur while the bytes are
live. Zero the entire span, check each raw index, and replace deoptimizing
checks with branches to the original construction. Poll V8's no-heap-write
interrupt request during zeroing and at the original loop checks. A pending
request discards private work and takes the same managed restart; it does
not clear the request. No private pointer is installed in a frame state or
JS object. Boxing the final number occurs after the last private access.
The trace counts successful buffers, restarts after acquisition, and bytes
in completed zeroing passes. A partially interrupted clear is not counted.

**Private scalar ranges (6.3f.3b).** Enabled by default in both profiles;
`--no-private-buffers` retains the managed path alone. Rebuild images and
the runner together: native feature bit 5 identifies the enlarged region
descriptor, including the private buffer counters. Older layouts are not
compatible. The slot is reserved by the standalone runner for its entire
image lifetime, and the shell uses a null slot.

For ascending Word32 loops starting at a nonnegative constant, require
that the limit converts the actual length operand and that even the largest
permitted length plus `step - 1` fits signed Int32. A visited counter is
then in `[0, length)` and the final update cannot overflow. Compare integers,
check each original bound against the guarded length at the forward edge
and remove direct-index checks only in the proven body. Peeled accesses,
independent limits and unsupported ranges retain checks. Strided writes
are safe under this proof but need not initialize the whole buffer.

**Definite initialization (6.3f.4).** Skip clearing a private span only
after proving full coverage before reads. The initial proof requires a
unit-step direct store in an unconditional two-block loop with no reads.
For ascending Word32 counters cover `[0, length)`; for descending Float64
counters cover `length - 1` through zero. These counters are exact under
the workspace bound. If peeling moves the first iteration out of the loop,
require the matching endpoint store on its forward edge. Checked Float64
index conversions use an integer round trip and restart on failure.

Walk the graph from construction, stopping paths at the certified loop
header. Reject any reachable read before that point. For positive lengths
the tests `0 < length` and `0 <= length - 1` are true; follow both edges
of other branches. At zero length no private memory access can succeed.
An interrupted or failed fill discards the workspace, never exposes it to
the managed path. `--keep-buffer-zeroing` disables this optimization without
disabling private storage. See [measurements](benchmarks/optimization/RESULTS.md#private-initialization-63f4).

**Numeric private views (6.3f.5a).** Derive the native-context constructor
slot, external array type and element width from the same fixed typed-array
map kind. Require all checks, lengths and accesses to agree. Use the scalar
loop representation set (signed and unsigned 8/16/32-bit, Uint8Clamped,
Float32 and Float64). Check capacity in elements before scaling to bytes;
clear exactly the requested span, including odd lengths. Use V8's ordinary
typed element operations on the private address, preserving signed loads,
narrowing and Float32 rounding. Keep the restartable operation whitelist:
integer stores from Word32 are supported, but general JS double-to-integer
truncation can call a stub and stays managed.

**Multiple private buffers (6.3f.5b).** A restartable entry may contain
up to eight uncaught constructions with the same SSA length. Require every
target to be available before the first construction and guard all targets
before borrowing storage. A second global lookup between constructions is
still a call and rejects the combined region. Do not hoist such lookups.
Restart the entire suffix at the first constructor using the original inputs.

Divide usable capacity by the sum of element widths before multiplying by
the common length. Pack independent spans widest first: each preceding
width is a multiple of the next, so even odd counts need no padding.
Dispatch metadata and element accesses by view identity. Prove coverage
separately, ignoring reads of disjoint spans but not reads of the view being
initialized. The trace counts completed buffers, not groups; each restart
counts once. This does not support shared backing stores or nested owners.

**Managed continuation after last use (6.3f.6a).** The private interval
can end before a call or store. Choose at most one loop-free suffix whose
entry dominates every block in it, with only forward jumps into the entry
and no successor outside the suffix. Check every incoming data edge,
including phi operands and frame-state inputs. Allow pre-construction
values, constants and untagged Word32, Float32 or Float64 results. Reject
frame states created inside private work, tagged views and raw pointers.
The view and pointer use checks still apply to the entire graph.

Leave this suffix out of the clone. Private completion and the original
managed path both jump to the same continuation. Count the private buffers
on that edge, before any effect, throw or deoptimization. V8 merges scalar
results and handles the original continuation's calls, exception paths and
frame states normally. No restart edge leaves the continuation.

This does not reconstruct a live view. A call followed by another use of
the view still needs managed storage. Mid-loop materialization would need
a deoptimizer-visible owner, alias-preserving reconstruction and proof of
which bytes to copy at each exit. Retain restart for closed loops until
measurements justify that separate mechanism.

**Loop memory dependencies (6.4a.1).** `--explain` reports `typed-memory`
for the private and managed versions separately. Collect the view, base,
external pointer, element width, index and read/write mode of each access
in the scalar loop plan. Compare each pair involving a write, including a
store with itself across iterations.
Read-only pairs impose no ordering here.

Distinct guarded private spans are disjoint. Different managed base or
external pointer inputs mean `may-alias`, even for different view objects:
their underlying bytes can overlap. For an identical address origin and
equal widths, compare element indices on the guarded integer domain. Reduce
checked constant affine terms to `scale * counter + offset`, declining
coefficient overflow or unsupported inputs. With equal scales, a nonzero
stride (`scale * step`) and identical offsets imply `same-iteration`;
preserve the original order within an iteration. Different residues modulo
the stride are `disjoint`. A possible collision between iterations is
`carried`, even when the actual trip count might be too short. A repeated
constant address also counts as carried. Different slopes, mixed widths
at the same origin and unproven forms remain `unknown`.

Descending integer loops use the same analysis with a negative step. The
scalar planner rejects fractional steps and loops with only constant addresses
before dependency analysis, so these loops produce no `typed-memory` entry.

These are address relationships, not permission to reorder operations.
They do not establish non-shared storage, handle effects or prove reduction
legality. Before SIMD, runtime range checks must establish disjointness for
uncertain origins or retain scalar execution.

**Grouping private iterations (6.4a.3).** The private reducer uses these
relationships to schedule two iterations together. It requires a
bounded unit-step loop with direct Float32 or Float64 accesses, at least one store
and no loop phi except the counter. Each store must use supported numeric
operations or loop invariants. A carried, unknown or potentially aliasing
pair blocks grouping. A store's self-pair proves that distinct iterations
write distinct elements. For a same-iteration pair of different accesses,
emit both lanes of the earlier operation before either lane of the later
one. This preserves store and load order within each iteration.

After the existing constructor, input, capacity and length guards, start
at the original loop's forward counter, which may already account for a
peeled iteration. Enter a group only if its second index is below the
guarded length. Poll once per group and restart in managed code on an
interrupt. Pass the first unprocessed counter to the original scalar loop
for zero or one remaining iteration. Reductions retain their scalar order.
`--explain` reports `private-loop lanes=2` for each emitted group loop.

**Packed Float64 groups (6.4b.1).** On a host with V8 SIMD128 support,
the group schedule lowers to two-lane Float64 operations. Broadcast constants
and loop-invariant numbers before the loop. For counter values, add the lane
offsets `[0, 1]` to the broadcast first index. Both indices are nonnegative
Int32 values and the addition is exact. Each add, subtract, multiply and
divide keeps its own rounding step. Keep reductions in scalar order.

A packed Float64 access transfers 16 bytes at `base + 8 * first`. Neither the peeled
prefix nor the preceding span needs to be a multiple of 16 bytes. Use the
target's unaligned access support. The second-index guard covers the whole
transfer. No SIMD value crosses into the scalar tail or a managed frame.
Hosts without SIMD128 retain the original scalar loop.

Look for `private-loop lanes=2 simd=f64x2` under `--explain`. To inspect
machine code, run the compiler host with `--print-opt-code` and
`--print-opt-code-filter=run` on `array-private-update`. Use a separate
ordinary build for execution because tracing flags can change the snapshot
compatibility check.

**Float32 storage (6.4b.2).** Use the same two logical lanes for mixed
Float32 and Float64 spans. A Float32 pair occupies only the low 64 bits.
Load exactly eight bytes at `base + 4 * first` and clear the upper half of
the register. Store only the low 64 bits. Reading a full 16 bytes could
cross into the next span or past the end of the region.

Follow the IR's conversions explicitly. Widen the two low Float32 lanes to
Float64 before double arithmetic and round back to Float32 at the original
narrowing operation. A guarded nonnegative counter and its sign- or
zero-extended index have the same numeric value, so either can supply an
exact pair of double indices.

**Guarded managed SIMD (6.4b.3).** The managed and private reducers
share the same operation schedule and packed emitter. The planner verifies
that each base and external pointer came from the corresponding view.
After the scalar trip and range guards, a nonempty managed loop requires
an off-heap base, a fixed, attached, unshared, mutable buffer and enough bytes in the
view for `extent * element_width`. The extent is the exclusive upper bound
on the accessed indices, either `limit` ascending or `start + 1` descending.
The byte count fits a 64-bit machine word.

For each potentially aliasing pair involving a write, compare the actual
data pointers, which already include view offsets. If the unsigned distance
from either start to the other is smaller than the first range's byte count,
use the scalar loop. This conservative comparison includes the prefix before
the initial counter. Different views on one buffer can pass if their ranges
are disjoint. Read-only pairs need no comparison. Preserve ArrayBuffer memory
effects and retain the views across the packed accesses.

A failed storage or overlap check enters the existing native scalar loop at
its original counter. A pending interrupt between groups enters it at the
first unprocessed element, preserving completed stores. Reserve at least
one scalar iteration for the original stack check and frame state. The
managed path never restarts the loop from the beginning after a packed store.
`--explain` reports `managed-loop lanes=2 simd=f64x2` and the view and
range-check counts under `managed-ranges`. These entries describe generated
code. Runtime guards can still choose scalar execution. The `operations=`
count describes the group schedule before dead-code elimination. For
example, a Float64 counter update used only on the scalar backedge can
appear in the schedule and disappear from the packed machine code.

**Descending groups and Float64 counters (6.4b.4).** The shared emitter
keeps lanes in increasing address order. For a descending loop with
`i >= limit`, use indices `[i - 1, i]` when `i > limit`, then subtract two.
Compare the next counter as signed because the last private pair can
leave it at −1. Managed loops reserve the last iteration by raising the
inclusive lower bound by one. The range guards still cover the original
trip count. Only independent, directly indexed unit-step accesses qualify.
Affine offsets and strides retain their scalar range and dependency checks.

A Float64 induction variable can supply both indices and values. Require
exact nonnegative Int32 endpoints and check the sign bit of the start
so a body observing `-0` runs scalar. Private loops check the highest index
against the span length and all original bounds. `domain=guarded` marks
dependencies proven under those checks. The unmodified scalar loop handles
failed private guards. In managed loops the scalar counter and its integer
index resume together at the first unprocessed iteration. Preserve the
original Float64 start when no group ran, including on an empty trip.

| Technique | Purpose in Turboshaft |
| --- | --- |
| ScalarEvolution | Describe induction variables, strides, ranges and trip counts. Prove bounds and overflow conditions before narrowing a JS number to an integer. |
| Loop Access Analysis | Derive byte ranges from backing stores, view offsets and strides. Check for dependencies between iterations. |
| Loop Versioning | Test uncertain conditions before the loop. Select a specialized native loop or the original scalar loop. |
| Loop-invariant code motion (LICM) | Move stable computations outside the loop when the move preserves effects and exceptions, including for zero iterations. |
| Loop Unswitching | Test an invariant condition once and select a loop body when the saved work justifies the extra code. |
| Loop Vectorizer | Process independent iterations with SIMD instructions. Use scalar code for the remaining elements. |

Two distinct views can share a buffer. If `out` starts one element after
`a`, a store can change the next iteration's input. A check of object
identity alone misses this dependency. Route unsafe overlap to the scalar
loop. A failed vectorization guard should keep execution in native code
when the scalar loop supports the input. If a later JS guard fails, resume
in Ignition at the correct iteration without repeating completed stores.

### SIMD and machine code

Superword-level parallelism (SLP) combines independent scalar operations
within a block. It can proceed alongside loop analysis once scalar
replacement exposes the fields. For example, four independent additions
of vector coordinates can use one SIMD instruction. Include the cost of
packing, unpacking and register spills. Consider SIMD arguments and results
only after measurements show a benefit across calls.

Preserve JavaScript rounding, signed zero, NaN behavior and exception order.
Keep the original order of floating-point reductions. Do not fuse a multiply
and an addition if that changes the result. The nine-field example depends
on the preceding iteration's total. It tests call specialization and cannot
demonstrate independent loop iterations.

V8 already performs value numbering, load elimination and machine
simplification. Extend these passes for specific missed opportunities in
global value numbering (GVN) and instruction combining (InstCombine).
Consider MemorySSA-style tracking for redundant loads and dead stores if
the current effect analysis cannot prove which writes reach a read.

### Validation and cost

Compare each change with the same AOT build with that optimization disabled.
Measure both inlined and separate calls. Compare identical inputs with
Ignition, warmed V8, Node.js and Bun. Report execution time, native code size
and build time separately. Inspect generated code for removed field transfers,
guards outside loops and actual SIMD instructions.

Test zero and short loops, vector tails, overlapping views, detached buffers,
NaN, infinities and signed zero. Compare final buffer contents and exceptions
as well as return values. Force guard failures after observable writes and
check that each write occurs once.

## Intrinsics profiles

**Frozen** is the default for new builds. A dedicated V8 snapshot generator
runs the [freezing script](runtime/freeze-intrinsics.js) once at build time.
The compiler host and standalone runner restore the resulting realm from
`snapshot_frozen.bin`. The script locks the listed standard
global bindings as non-writable and non-configurable. It recursively freezes
their constructors, prototypes, methods, getters, setters and symbol-keyed
properties. It also visits generator and iterator prototypes. The runner
has one realm. Dynamic `eval` and `Function` code share its restrictions.
Application globals and ordinary objects remain extensible.

This profile changes observable behavior. Strict writes to frozen properties
throw, including assignments shadowing inherited non-writable methods.
Objects may still define their own properties with `Object.defineProperty`.
Freezing property descriptors does not make internal slots immutable, remove
accessor side effects or provide a security sandbox. Only load trusted code.

**Compatibility** (`--compat`) uses the ordinary `snapshot_blob.bin` and
keeps mutable intrinsics. Use it for programs that replace built-ins. Both profiles use feedback-free operations for
generic property loads and stores where ordinary IC trampolines require a
feedback vector.

In frozen mode the graph builder recognizes actual global loads and known
data properties of `Math` and `Array`. A local parameter named `Math` gives
no such proof. Direct calls to `sqrt`, `abs`, `ceil`, `floor`, `round` and
`trunc` on the frozen Math object use a number guard and a TurboFan numeric
operator. Guard failure resumes at the call so Ignition performs ordinary
coercion after argument evaluation. `Array.isArray` uses V8's existing
reducer, preserving proxy behavior. The loader resolves any remaining
intrinsic references by stable table index in the destination realm.

## Image and control transfers

The target image contains a versioned engine/build and CPU contract, function
table, bytecode and constants, context and shape recipes, native instructions,
symbolic relocations, guards and dependencies, GC safepoints, exception
tables, source locations and deopt translations. Validate bounds, build
compatibility and references before installation. Resolve builtins, constants
and layout dependencies in the destination isolate. Reject corrupt or
incompatible images. With valid bytecode and an unavailable specialization,
keep the interpreter entry. Treat native artifacts as trusted executable input.

Native and interpreted functions can call each other. When a guard
failure requires deoptimization, reconstruct interpreter frames, registers,
virtual objects and the correct continuation without repeating effects.
An [identified input miss](#invocation-only-deoptimization) can leave the
entry installed. Invalidated entries remain in Ignition. No recompilation follows.
Dynamic eval, Function constructors and runtime-only imports use Ignition.
An import may resolve to an already compiled module. Preserve scope,
module initialization and exception semantics.

## Implementation checkpoints

1. **Current prototype.** [The frontend](compiler/frontend.ts)
   generates JS and a versioned source-level prediction table from one
   checked TS program. [The driver](compiler/compile.ts) can link
   a standalone module without evaluating its statements or instantiate a
   trusted factory to discover its closures. It emits each target cold.
2. **Bytecode binding in the prototype.** [The site mapper](compiler/sites.ts)
   matches exact TypeScript source-map segments to the emitted JS syntax tree.
   The end of a binary expression's left operand identifies its operator even
   when the operator has no map segment. The build driver writes a temporary
   table per module. The compiler host consumes it during emission and the
   driver deletes it. Application images have an independent format.

   **Site table contract.** All integers are little-endian u32 values.
   Strings have a u32 byte count followed by UTF-8 bytes. Positions count
   UTF-16 code units in the emitted JavaScript. The four-byte magic is
   `TLSC` when call hints are enabled and `TLS1` for operations alone.

   | Order | Fields |
   | --- | --- |
   | Header | Magic, exact module source string, operation count |
   | Each operation | Function end, JS position, operation string including any property and layout prediction |
   | TLSC only | Mode string (`inline`, `unboxed` or `tagged`), field pruning flag (0 or 1), declaration count |
   | Each declaration | Generated function end, parameter prediction string with one `D` for each predicted Number and `T` for each other parameter |

   The frontend supplies up to 4,096 exported function declarations with
   parameters and matching source positions, independently of native entry
   selection. This lets a call through a local alias use the same prediction
   as a direct call. Missing predictions keep the ordinary calling convention.

   The reader requires an exact source match, valid lengths and no trailing
   bytes. It rejects duplicate declaration ends, unknown prediction codes
   and retired formats TLS2 through TLSB that carried executable plans.
   A declaration with the wrong arity cannot specialize. Rebuild the
   frontend and host together when changing this contract.

   V8 compiles Ignition bytecode with source positions before any call to the
   target. It checks the module, function extent, opcode and keys, then binds
   predictions to the live SharedFunctionInfo and instruction offsets for one
   synchronous compilation. An immediate Star instruction links a literal to
   its receiver register for positionless field definitions. The reducer
   verifies the actual literal producer and ordered boilerplate. Reducers that
   only see feedback slots use a unique slot-to-offset mapping. Ambiguous
   slots or missing matches lose specialization. No sample values are read
   from the slots. Set `TURBOLIGHT_TRACE_HINTS=1` during compilation to inspect
   bindings and missed JS positions. The [text adapter](compiler/legacy/extract_hints.ts)
   remains available for the older in-process comparison tests.
3. **Standalone image.** Synchronous ESM graphs can share state across
   native functions. Each has independent deoptimization metadata. Direct
   module mode also compiles the initializer. Async entries can suspend,
   resume and deoptimize. Direct calls between linked exports can inline
   across modules and reconstruct multiple Ignition frames. Top-level await remains unsupported.
4. **Separate deployment.** The x64 build produces a compiler host and a
   separate runtime. Tests check the link map, dynamic JS, entry tier and
   feedback state across deoptimization.
5. **Extend escape analysis.** Read-only consumers and fresh results can
   cross one module function boundary. Follow the virtual object milestones
   above for nested objects, dead fields and composition. Before enabling shared
   stack storage, test coordinated deoptimization across separately compiled
   frames against Ignition. Cover alias identity, repeated publication,
   mutation, forced GC, exceptions, recursion and suspension.

Run `bash compiler/verify_native_artifact.sh` for the process boundary.
Use `compiler/legacy/verify_milestone1.sh` and `compiler/legacy/verify_outer_value.sh`
for focused code-generation checks. Compare identical inputs and observable
state against Ignition, warmed same-revision V8, Node and Bun. Report compiler
and load time separately from first-call and warmed throughput. Check emitted
loads, stores and allocations alongside timings. Record versions and use
multiple independent runs before drawing performance conclusions.

## Application images

The V8 [site binder](v8/src/compiler/turbolight-binding.cc) reads the
temporary site table and binds predictions to the entry and linked callees.
The [emitter](v8/src/compiler/turbolight-emit.cc) uses those bindings for
cold compilation, records dependencies and serializes the native section.
Neither translation unit is linked into `tlrun`.

The host and runner share the [native format](v8/src/compiler/turbolight-format.h),
header validation and symbolic reference definitions. The
[installer](v8/src/compiler/turbolight-install.cc) resolves references in
the destination isolate and installs code and dependencies. Its layout
cache spans all native sections of a module, or one standalone artifact.
The [binary reader](v8/src/compiler/turbolight-reader.h) only tracks bytes
and position; reading a site table or image envelope needs no isolate.

The deployable file is `app.tli`. The [writer](compiler/image.ts)
and [reader](v8/src/compiler/turbolight-aot.cc) use an eight-byte magic.
Single-module images start with
`TLIMG001`, `TLIMG002` or `TLIMG003` followed by six common sections.
Each section starts with a
little-endian unsigned 32-bit byte length.

| Section | Contents |
| --- | --- |
| Source | UTF-8 generated module text for source identity, stack traces and function reflection |
| Factory | UTF-8 export name |
| Entry | UTF-8 own data property holding the selected closure |
| Arguments | UTF-8 JSON array passed to the factory |
| Bytecode | V8 eager module code cache including nested functions and constants |
| Native | Existing TLAOT001 code, dependencies, relocations and deoptimization data |

Single-entry compatibility factory images retain v1. Version 2 adds a mode byte (0 for
factory, 1 for direct module), a length-prefixed initializer (empty in
factory mode), a little-endian uint32 helper count and up to 4095 pairs
of length-prefixed UTF-8 names and native bodies. Direct images use
`--module` and `[]` in the factory and arguments sections.

Version 3 has the v2 layout and requires frozen intrinsics. Versions 1 and
2 retain compatibility behavior. Every native section also carries the
profile in bit 3 of its feature flags. Validate the initializer, entry and
helpers against the envelope before application execution. The raw sidecar
loader accepts compatibility bodies only.

Version 4 (`TLIMG004`) stores a synchronous static module graph. The header
contains a profile byte (1 for frozen), the selected UTF-8 entry name and
a module count. Record zero is the entry. Each record contains the generated
filename, source, eager bytecode, a counted vector of target module indices
in V8 request order, the native initializer, and a counted list of local
export slot indices paired with native bodies. Counts and indices are
little-endian uint32. Strings and blobs use the same length prefix as v1.
The limit is 65,535 modules and 4,096 native function bodies per module.

The runner reads and validates the envelope once before isolate creation.
The image selects the snapshot. The loader checks the restored profile
before deserializing bytecode. A missing or mismatched snapshot is an error.
V8 checks its read-only snapshot checksum in the bytecode cache, so rebuild
frozen images produced before snapshot-time freezing. The compatibility
snapshot is unchanged.

The final 32 bytes are SHA-256 over all preceding bytes. The size limit is
256 MiB. This detects accidental damage. **Only load trusted images.** The
digest does not authenticate code. Source text and factory arguments are
readable in the image.

A separate build process creates the cache with deployment flags. The
[loader](v8/src/compiler/turbolight-module.h) deserializes it directly.
Incompatible caches fail without a source compilation retry. Each load
creates fresh instances. Graph module origins append the generated filename
to the image path. Single-module images use the image path itself.

* For a graph, the build host and runtime call V8's indexed
  `InstantiateModule` after checking every request against the module table.
  The compiler never evaluates the graph. The runner restores native
  initializers and hoisted functions by local export slot before calling
  `Evaluate` once on the root. V8 determines initialization order, including
  cycles and failures. Re-exports share their defining cells. Imported cells
  relocate through the importing module's regular imports. Namespace objects
  and their maps relocate through immutable module context slots.
  Graph compilation omits the single-module class optimization that
  requires build-time evaluation.

* In single-file direct mode the compiler links the module. V8 creates hoisted functions
  and suspends the initializer before the first application statement.
  The compiler emits that continuation and the selected functions.
  Class specialization can prepare prototypes at build time only when
  the final JavaScript contains exclusively function declarations and
  classes with no executable definition-time expressions. The check
  excludes inheritance, computed names, static members and decorators.
  The runner can defer installation of class-dependent bodies until
  after evaluation.
  TypeScript symbol identities connect direct calls to named declarations.
  The driver follows these edges from the entry and initializer and adds
  reachable exported functions. Private helpers can run in Ignition.
  Indirect calls and aliasing can leave additional functions interpreted.
* For both direct image formats, the runner reads the selected export
  after evaluation and again before each subsequent call. This preserves
  reassignment even when type erasure removes all runtime dependencies.
* Factory mode executes the module and factory both during emission and
  at load. Only use trusted repeatable initialization. The first property
  selects the entry. Additional properties name other closures to install.
* Relocations refer to closure slots, module cells, bytecode constants and
  destination-isolate maps. A captured function's dispatch handle is rebound
  using its slot and source extent. A failed helper guard can retire the
  helper while its caller stays native. Build-time protector assumptions
  are declined so async code can use V8's Promise builtins in the new isolate.

### Scalar calls across module functions

**Implemented on x64.** The frontend supplies declaration locations,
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
Number guard. The [JS call alternative](#native-fallback-for-private-calls)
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
The [measurements](benchmarks/optimization/BYTECODE.md) compare build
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

### Compact numeric calls on x64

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
[native alternative](#native-fallback-for-private-calls) where available or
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

### Returning fresh numeric pairs in registers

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

### Mixed arguments and results on x64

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

The compiler host builds a machine graph for each typed helper. TurboFan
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

### Comparing calling conventions

Run `python3 benchmarks/optimization/run.py` for the
[optimization suite](benchmarks/optimization/). Each workload pairs TypeScript
with Go. Compare the default compilers first. Use the two Turbolight modes
without inlining to isolate the effect of the private calling convention.
Go also runs with inlining disabled in the test package. Node and Bun run
the original JavaScript after TypeScript conversion.

The suite checks the emitted JavaScript, specialization diagnostics, inline
counts, native execution, feedback state and numeric results. It separates
first calls, warm-up calls and steady-state samples. Use `--rounds 1` for
a smoke test or `--json /tmp/turbolight.json` for individual measurements.

Run `bash benchmarks/milestone1/compare_native.sh` with these options.

| Option | AOT configuration |
| --- | --- |
| `--escape-control` | Ordinary object argument with inlining disabled |
| `--escape-tagged` | Tagged scalar arguments with inlining disabled |
| `--escape` | Unboxed scalar arguments with inlining disabled |
| `--escape-inline` | Scalar arguments with normal inlining |
| `--module-unboxed` | Direct numeric arguments with inlining disabled |
| `--returns-control` | Ordinary object return with inlining disabled |
| `--returns` | Two Float64 results with inlining disabled |
| `--returns-inline` | Object return with normal inlining |
| `--wide-control` | Ordinary nine-field return with inlining disabled |
| `--wide` | Two live doubles each way after field pruning |

The options use the corresponding fixture in `benchmarks/escape`,
`benchmarks/module`, `benchmarks/returns` or `benchmarks/wide`. Node, Bun and d8 use their
normal optimization policies in every run.

### Inlining linked module functions

The build host and installer index the linked modules in image order.
Script IDs support lookup within the current isolate. Each signed, one-based
module load belongs to its referring module. A positive index addresses
a local export and a negative index addresses an import. V8 has already
resolved aliases and re-exports by linking their cells. The host checks
that an imported cell belongs to the target function's defining module
and records its zero-based local export slot and source extent. Several
bindings can reach one declaration. The closure remains a separate runtime
value whose identity the caller must guard or prove.

For each cold compilation the host follows module loads transitively,
visiting each binding once and binding predictions once per declaration.
It reads the defining module's site table on first use, verifies its source
and matches sites against the function's bytecode. The `--explain` trace
shows the root module, binding, declaration, extent and bound prediction
count. For example, `binding=1:-1 declaration=2:0` means the first import
of module 1 resolves to the first local export of module 2.

The frontend collects plain-object layouts from executable modules before
resolving field predictions. Named interfaces and aliases use the TypeScript
declaration's source file ID and node index within this program. Structural
matching uses field names and representations when no declared producer
is available. A deferred literal materializes with tagged fields. The
frontend predicts both the ordinary and tagged layouts for readers of
escaped aliases. When an inferred literal reaches a parameter whose
summary includes publication, its layouts also contribute to the
parameter's declared type. This works even if a separate producer already
supplies a layout for the same declaration. A type-only import can supply
declaration identity without adding a module to the image. All layouts
remain speculative.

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
graph, including the initializer and nested functions. Each module store
rules out the named slot. Missing bytecode or direct eval rules out the
entire script. This proof says nothing about the purity of the body or
coercions in its arguments. The trace distinguishes `stable-call`,
`guard-call`, `ordinary-call` and actual `inline-root` records.

The native header retains the `TLAOT001` magic. Version 1 bodies have no
inlining metadata. Versions 2 and 3 store the distinct inlinee count and
the list of call positions with literal IDs after the literal array.
Repeated calls can refer to the same declaration.

Linked bodies with inlinees or foreign candidates use version 3.
A guard alone can require a foreign reference with zero inlinees. Each export reference stores
the defining image module index before the zero-based export slot and
source extent. This applies to symbolic function and shared metadata
references, closure cells, constant pools and protected deoptimization
literals, including nested bytecode. The loader checks the linked script,
module context, slot and extent before resolving an export. For inlinee
bytecode it also checks the hash, parameter count and frame size. Script
IDs stay local to each isolate. Version 2 references remain relative to
the installing function, including in older graph images. Standalone
bodies with inlinees still use version 2. For a foreign context, function scope,
module cell, namespace slot or map, or captured sibling, an ExportRelative
prefix selects the owning export before decoding the relative reference.
For calls to a private helper in a foreign inlinee, the emitter resolves
the dispatch handle in the defining module's context and encodes the
helper as a sibling of the owning export.
The loader accepts only these inner tags and creates cold closure feedback
arrays on demand.

The loader resolves BigInt literals, tagged template descriptions and
class, block and catch scopes by index in the defining function's bytecode
constant pool. For inlined code the reference also identifies the owning
export. The loader checks the index and expected constant kind, including
the scope type. It resolves context maps in the receiving isolate.

At final lowering, operations whose V8 entry points accept an optional
feedback vector receive `undefined` during AOT compilation. These include
object spread, computed literal properties, RegExp literals and tagged
templates. V8 still creates the RegExp on each evaluation and caches
template objects by site. The generic `instanceof` builtin performs the
runtime lookup of `Symbol.hasInstance`, avoiding dependencies on the
compiler isolate's constructor maps.

A failed guard inside an inlined body retires the optimized caller. Its
standalone helpers can stay native. Ignition receives a frame for each
active call and an undefined feedback slot wherever no vector exists.
The nested deoptimization test forces GC before a guard failure and checks
that an earlier counter increment occurs exactly once.

#### AOT coverage and performance limits

The serializer can resolve an inlined constant only when it can identify
the owning bytecode. Cross-function references use a linked module export.
If the owner cannot be resolved, emission fails.

An entry can stay native while calling generic V8 builtins or runtime
helpers. Object spread, computed keys, RegExp literals and tagged templates
can pay this cost on every evaluation. The generic `instanceof` path also
forgoes constructor specialization. In a local test of 100,000 iterations
of `{ ...source, [key]: i }` with `source = { x: 2, y: 1 }`, `key = "x"`
and both fields summed, Turbolight took 7.49 ms, Node 26.15.0 took 1.34 ms
and Bun 1.4.5 took 1.60 ms. These are medians across five processes, each
using the median of 15 calls after five warmups. This measures the combined
loop and does not isolate the cost of each operation.

Two examples show how an AOT entry can fall back to Ignition on its first
call. Both return `1` for `x = { a: 3 }` in the frozen profile.

* In `const xs: any[] = []; xs.push(x); return xs.length`, the empty array
  starts with `PACKED_SMI_ELEMENTS`. The optimized push checks that `x` is a
  tagged small integer. An object or `1.5` fails that check before the write.
  Ignition resumes at the method lookup and performs the push once. Passing
  `1` to a fresh entry keeps it native.
* In `return Object.values(x).length`, the builtin completes and returns
  an array with `HOLEY_ELEMENTS`, even though the single element is present.
  The `ArrayAny` length specialization accepts only packed maps. Ignition
  resumes at the length read with the existing array.

The deployed runtime does not reoptimize a retired entry. Later calls on
the same instance continue in Ignition.

Use the same patched engine and runtime flags that produced the cache.
Enabling other flags such as `--expose-gc` can change V8's cache identity.
The image test generates a separate cache for that case. Top-level await
is currently rejected. No external JS, TS, source map,
native sidecar or temporary extraction directory is required to run an image.

## Deployment build

[build_runtime.py](scripts/build_runtime.py) generates a second Ninja graph
from the pinned Linux x64 release build. It reuses V8's generated headers,
link inputs and compile options to preserve object layout and external
reference indices. It recompiles the sources that need different behavior
into a private build directory. The [build driver](#incremental-builds) updates d8 before
querying the GN graph for runtime compile and link commands.

* The normal `mksnapshot` produces the compatibility snapshot and the
  embedded builtins shared by both profiles. The Ignition handlers omit
  embedded feedback writes.
* `mksnapshot-frozen` installs V8's feature-dependent built-ins and
  `Error.stackTraceLimit` before the freezing script runs. This pins their
  configuration to the generator's settings. Restored frozen contexts skip
  those late installations because the prototypes are already locked.
  Compatibility contexts retain V8's usual initialization order.
  Changes to the freezing script regenerate only the frozen blob and its
  deployment copy.
* `tlcompile` is a d8-based host with the optimizer, emitter and hint reader.
  The driver selects the frozen snapshot with `TURBOLIGHT_FROZEN=1` for
  both bytecode caching and native emission. It unsets that variable in
  compatibility mode. Using the regular d8 snapshot or different
  flags can invalidate an image. Recompile images from earlier milestones.
* [tlrun](runtime/main.cc) is a standalone V8 embedder. Its link omits the
  shell, TurboFan/Turboshaft compiler objects, Maglev, Sparkplug, the native
  regexp backend, Liftoff, the optimizer dispatcher and the tiering manager.
  [Compatibility functions](runtime/disabled.cc) retain the V8 interfaces
  required by shared engine objects. Interrupts continue to service GC and
  termination without scheduling optimization. Regular expressions run in
  the interpreter. WebAssembly is unavailable.
* The runner keeps closure cells and suppresses normal feedback-vector
  allocation on initialization and tiering ticks. It supports dynamic eval
  and Function through Ignition. Some ABI structures, IC handlers, compiler
  interface stubs and V8 diagnostic code remain. The tests observe feedback
  on the selected entry. They do not prove that every internal builtin or
  exceptional path is free of feedback-related state.

Deploy only `v8/out/x64.release/runtime/dist/` and the application image.
Keep `tlrun`, `snapshot_frozen.bin`, `snapshot_blob.bin` and `icudtl.dat`
together to support both profiles. Only the selected blob is loaded.
The executable
does not accept arbitrary V8 flags. The distribution currently targets
Linux x64 with the same system library and CPU requirements as the build.
The runner drains V8 microtasks for Promise results before printing the
fulfilled value or reporting rejection. A still-pending Promise is an error.
There is no host event loop, timer service or module resolver.

### Isolate startup

The deployment build omits the V8 file logger's sampling ticker and C++
profiler. Constructing even an idle ticker calls Abseil's
`NominalCPUFrequency()` before signal sampling can begin. On Linux x64
without a kernel-provided TSC frequency, calibration can sleep for several
milliseconds. The host retains the sampler's protection against repeated
signal interruptions during calibration. The runner's own `--trace`
measurements use a separate monotonic clock.

Abseil can also request the frequency on first lock contention. The
[deployment patch](patches/abseil-spinlock.patch) measures the existing
spin probes directly with `CLOCK_MONOTONIC`. It keeps the fastest positive
duration across four readings, the 500–12,000 iteration bounds and the
minimum fallback on clock failure or no progress.

The [mutex patch](patches/abseil-mutex.patch) uses the same clock for
the one-second thread priority cache. Otherwise the first queued waiter
can trigger frequency calibration during garbage collection. The existing
per-thread deadline field holds monotonic nanoseconds in the runner.
If the clock fails, the waiter queries its priority and retries the clock
on the next enqueue. Scheduling policy and cycle-based wait counters
are unchanged.

### Startup code layout

LLD uses [runtime/tlrun.order](runtime/tlrun.order) to place functions
sampled during initialization near each other in the Linux x64 runner.
The aim is to touch fewer executable pages before the first result.
The order file is a Ninja input to the `tlrun` link only. The compiler host,
snapshot generators and application images keep their existing layouts.
Normal builds need neither profiling access nor additional deployment files.

To check the profile after a V8 or toolchain update, build the deployment
and an unordered control from the same objects, then run the symbol check.

```sh
python3 scripts/build.py tlcompile tlrun tlrun-plain
python3 scripts/profile_runtime.py
```

LLD tolerates missing names so a local source change can still build.
The check uses `nm` to flag stale or duplicate entries and counts the
4 KiB pages that contain sampled function addresses in each executable.
This count measures layout. Use the [benchmark runner](benchmarks/optimization/README.md#comparing-runtime-layouts)
to measure actual resident memory and steady-state performance.

To replace the profile, run `python3 scripts/profile_runtime.py --refresh`
after building the control. This requires Linux `perf` access to minor faults
and user CPU cycles. The script runs one iteration of the numeric fixture in
fresh processes under both profiles. It records symbols in first-seen order
from minor faults, then appends additional symbols from cycle samples.
Only text symbols in the unordered executable qualify. Sampling varies
between runs. Review the generated change, rebuild the deployment, repeat
the check and benchmark, and run differential tests before adopting it.

## Checking the compiler frontend

The frontend uses the Go-based TypeScript compiler through the
`typescript/sync` and `typescript/ast` APIs. We pin TypeScript 7.1.1-rc
because the native API is still changing. Bun installs the platform
binary as an optional dependency. Keep optional dependencies enabled.

Node strips types when loading the compiler itself. To check the
[frontend](compiler/frontend.ts) and its [IR types](compiler/ir.ts),
run these commands from the repository root.

```sh
(
  cd compiler
  ../tools/bun-linux-x64/bun install --frozen-lockfile
  ../tools/bun-linux-x64/bun run typecheck
)
```

The [compiler configuration](compiler/tsconfig.json) applies to the
frontend. Direct mode uses `compileProgram` and factory mode uses `compileUnit`.
Both create a fresh TypeScript program with strict checks and library
diagnostics enabled. Direct mode follows only static requests that survive
JavaScript emission. It uses TypeScript bundler resolution with JavaScript
enabled, including extensionless paths, directory indices and TypeScript
sources referenced by JavaScript extensions. Only relative requests resolving
to executable .ts, .mts, .js or .mjs sources are supported. A resolution
to a declaration alone cannot provide runtime code. Both modes reject
dynamic `import()` in emitted code, including inside nested functions.
Type-only queries are erased before this check.

Canonical real paths assign graph indices before traversal. Distinct files
with identical contents keep separate state. The frontend rewrites emitted
requests to explicit relative .mjs filenames and adjusts generated source
map columns before binding optimization sites. Node, Bun and Turbolight
therefore execute the same emitted files. All type and symbol queries use
the same TypeScript program. The frontend resolves
declaration handles while the session is live and closes it even on errors.

[Native queries](compiler/typescript.ts) cross a process boundary.
The frontend batches identifier and operand queries and caches results
only for the current module. It checks library provenance from the
declaration's file metadata, avoiding a transfer of the entire library
syntax tree. Generated JavaScript is parsed separately for
[site binding](compiler/sites.ts). Source positions remain UTF-16 offsets.

## Running the current compiler

From the repository root with the V8 checkout configured, TypeScript installed
under `compiler` and the local Node toolchain available, choose a new
output directory and run the following.

```sh
python3 scripts/build.py
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/compile.mjs benchmarks/milestone1/fixture.ts \
  makeMilestoneFixture run '[1.25]' build-m1
scripts/run_image.sh build-m1/app.tli '[1000,0.01]'
```

Each JSON array specifies one call on the same instance. With no array,
the runner calls the entry once without arguments. `--trace` writes timing,
native tier, feedback-vector presence and a byte-for-byte comparison of the
entry bytecode to stderr. Results go to stdout. A deoptimization emits
a separate line inside the call timer. `input=-1` means the runtime could
not verify a direct argument miss. `recovery=invocation` keeps the entry
at the point of resume, `coordinated` also deoptimizes affected callers,
and `v8` follows the usual V8 decision. The entry can still be invalidated
before the call returns. See [invocation-only deoptimization](#invocation-only-deoptimization).

```sh
scripts/run_image.sh --trace build-m1/app.tli '[1000,0.01]' '["5",0.01]' '[10,0.25]'
```

Use `--explain` for profile selection, candidate source spans and the
frozen calls recognized during graph construction. In the runtime trace,
`freeze_us=0` records that no freezing pass runs at startup. The
`isolate_context_us` timer covers isolate and context creation. The
`load_us` timer combines reading and validating the image with installing
and initializing it. Use process wall time to include platform startup,
snapshot file I/O and shutdown. Compare the profiles on the same input.

```sh
"$node_bin" compiler/compile.mjs --explain benchmarks/intrinsics/fixture.ts \
  --module run '[]' build-intrinsics
scripts/run_image.sh --trace build-intrinsics/app.tli '[1000000,0.01]'
bash benchmarks/milestone1/compare_native.sh --intrinsics
bash benchmarks/milestone1/compare_native.sh --intrinsics --compat
```

For native module initialization, specify a hoisted function export. This
example also compiles `step` through the direct call in `run`.

```sh
"$node_bin" compiler/compile.mjs benchmarks/module/fixture.ts --module run '[]' build-module
scripts/run_image.sh --trace build-module/app.tli '[1000000,0.01]'
bash benchmarks/milestone1/compare_native.sh --module
```

The trace reports `initializer_native` after evaluation, `inlinees` for the
distinct functions inlined into the entry at load, and the entry tier after
each call, including after Promise settlement. Pass comma-separated names
such as `run,twice` to select additional exports or own factory properties.
The compiler rejects unsupported native references. Single-file automatic
selection follows direct calls between named declarations. Graph images
include all linked local hoisted function exports.

* `module.mjs` is the ES module emitted by TypeScript. `load.mjs` makes its
  exports available to d8 as `app`. Keep harness objects out of the module.
  Even a helper descriptor such as `{ value: true }` can change the allocation
  history for the fixture's `{ value: 0.5 }` and defeat Double specialization.
* `module.ir.json` and `module.mjs.map` are build diagnostics. The map embeds
  the original source. IR v2 records declarations, parameter and operation
  predictions, allocation sites and source summaries. `generatedSites`
  relates spans to emitted positions. `callHints` contains policy and
  declaration predictions when enabled. The runtime reads neither file.
* Graph builds also write numbered module files and a `graph.json` table
  of request targets and native export slots, indexed from zero.
* Single-module builds retain `entry.aot` for native serializer tests and
  inspection. The application image embeds a copy.

Run `"$node_bin" --test compiler/*.test.mjs` to test prediction
collection, binding, image loading and deoptimization.

### Differential testing

Build the runtime and install Bun in `tools/bun-linux-x64/`. From the
repository root, use the same Node executable as the compiler.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/check-differential.mjs
"$node_bin" compiler/check-differential.mjs --list
"$node_bin" compiler/check-differential.mjs --case arithmetic-3 --seed 42
```

The [runner](compiler/differential/runner.mjs) builds each program with
the frozen and compatible profiles, verifies that their emitted JavaScript
matches and executes it in Node and Bun. A disagreement between the reference
engines fails the check separately from a Turbolight mismatch. Seeds select
arithmetic expressions and array inputs. The default seed is 73041.
`compiler/check-collections.mjs` runs just the collection pipelines.

Each batch starts a fresh module instance in every engine. Use singleton
batches for independent inputs that might deoptimize. Use a sequence to
test state retained across calls. For example, `transitions` changes the
array element representation and reads it again after fallback. The runner
checks that the entry starts native and records whether its native code
remains installed after each call. A call can resume in Ignition and
leave that entry installed. Each batch specifies how many initial calls
must preserve the entry with
`nativePrefix`. A program can require a compiler diagnostic with `marker`.

Add synchronous fixtures to [programs.mjs](compiler/differential/programs.mjs).
Each `run` returns `observe(...values)`. Select primitive results and
observable effects explicitly, such as a getter log, alias comparison or
array index presence. The observer distinguishes signed zero, nonfinite
numbers and primitive types. Catch expected throws in the fixture and
record the exception name or thrown primitive. An uncaught exception,
compile failure, timeout or unexpected trace fails the program.

On failure the runner prints a replay command and leaves the source,
available builds and `failure.json` in a temporary directory. The report
records the seed, versions, failing phase and available inputs, outputs
and traces. The remaining programs still run and the command exits nonzero.

#### Differential testing roadmap

Extend the seeded generator from arithmetic expressions to structured
TypeScript programs that combine branches, loops, calls and shared objects.
Use [Fuzzilli](https://github.com/googleprojectzero/fuzzilli) as a reference
for representing programs. Generate inputs that both satisfy and violate
TypeScript predictions so the same program exercises native and fallback paths.

For each optimization, document its semantic preconditions and test them
individually and in combination. Use compiler diagnostics to confirm which
optimizations ran. Add metamorphic tests that compare equivalent program
variants with optimizations enabled and disabled, including observable
effects such as exception order and alias identity.

Run these checks continuously. When a comparison fails, automatically
reduce the program and call sequence to a small standalone regression test
that preserves the mismatch and the relevant optimization.

### Native performance comparison

The consolidated timing and child-process peak-RSS report is in
[`PERFORMANCE.md`](PERFORMANCE.md). Historical milestone tables remain in
[`benchmarks/optimization/RESULTS.md`](benchmarks/optimization/RESULTS.md).

Run `bash benchmarks/milestone1/compare_native.sh`
to compare the same emitted module in three fresh processes per engine.
First-call timing covers one million loop iterations after loading. Each
process then reports the median of seven ten-million-iteration calls. The
script checks results and a final state-dependent call across engines and verifies the native
tier after each AOT call. Execution timings exclude startup, build and load.
The benchmark separately reports build wall time and image load time including
initialization, relocation and native installation.


## Engine checkout and patches

The root repository tracks [the engine patch](patches/v8.patch) against the
revision in [v8-pin.json](v8-pin.json). The local V8 checkout, dependencies,
toolchains and build outputs are excluded. On a clean checkout of that V8
revision, apply the patch once with `git -C v8 apply ../patches/v8.patch`.
After syncing dependencies, configure a new Linux x64 build directory
using [the GN settings](scripts/args.gn). Run these commands once from the
repository root.

```sh
mkdir -p v8/out/x64.release
cp scripts/args.gn v8/out/x64.release/args.gn
(cd v8 && buildtools/linux64/gn gen out/x64.release)
```

Use the [incremental build driver](#incremental-builds) for all builds.
The deployment build requires GNU `patch`. Abseil is a separate dependency
pinned by V8's DEPS. The runtime build patches private copies of
`spinlock.cc` and `mutex.cc` under `v8/out/x64.release/runtime/`. On a pin
update, check both patches, verify that only the patched mutex code uses
the priority deadline after initialization and rerun contention and startup
tests.

After engine edits, run `bash scripts/export_v8_patch.sh` and review the patch
before committing. The export uses a temporary index and includes tracked
changes to BUILD.gn and src plus new turbolight compiler sources.

### Incremental builds

Run the driver from the repository root with Python 3.10 or later.
It uses two jobs by default. Override with `-j N` if memory allows.

```sh
python3 scripts/build.py                     # d8, compiler host and deployment
python3 scripts/build.py d8                  # V8 graph only
python3 scripts/build.py tlcompile           # host, snapshots and ICU data
python3 scripts/build.py tlrun               # runtime/dist including data files
python3 scripts/build.py --dry-run --explain # preview work and its causes
```

Each invocation checks the V8 graph first. If the V8 build is current,
the runtime graph can reuse its objects. Otherwise the driver waits for
d8 to finish before reading GN's updated commands. A dry run defers the
runtime preview when V8 has pending work. Ninja may create empty output
directories during a preview. Use `--explain` alone to rebuild
with diagnostics or `-v` to print commands. A second unchanged build
should report `no work to do` for each selected graph. The older
`scripts/build_d8.sh` and `scripts/build_runtime.py` entry points use
the same driver. Explicit `runtime/...` Ninja targets remain available.

**Protecting incremental state.** V8's DEPS pins
`v8/third_party/ninja/ninja` at 1.12.1. The driver checks this executable
and the headers of `.ninja_log` and `.ninja_deps` in the output directory
and, for runtime builds, its `runtime/` subdirectory. Avoid invoking system
Ninja in either directory. Even `ninja -n` can delete an incompatible log.
For example, 1.13.2 uses log v7 while this checkout writes v6. Command
hashes in these logs and header dependencies in the companion databases
are both needed to decide which objects are current.

**Manual Ninja commands.** With [direnv](https://direnv.net/) installed
and its shell hook enabled, review `.envrc` and `scripts/bin/ninja`, then
run `direnv allow .` once at the repository root. In Bash, enable the hook
with `eval "$(direnv hook bash)"` at the end of `~/.bashrc`. At each prompt
inside this checkout, bare `ninja` resolves to the launcher. It checks both
release build logs and runs V8's Ninja with the original arguments and
working directory. The checks cover only `v8/out/x64.release` and its
`runtime/` subdirectory. Leave the checkout before targeting another
project with `-C`. The previous PATH returns at the next prompt.
For scripts and noninteractive shells, use `python3 scripts/build.py` or
`direnv exec . ninja --version`. Absolute paths bypass PATH selection.

If a check fails, verify the pinned checkout and sync its dependencies.
Restore a matching output directory if available. If only the runtime log
is incompatible, move just `v8/out/x64.release/runtime` aside and rerun
the driver. For a V8 log mismatch, move the whole output directory aside,
repeat the GN setup above and run the driver once for a fresh baseline. A missing log can also cause a full rebuild. Keep the
tool version and log format checks in `scripts/build.py` in sync when
updating V8. Run `python3 scripts/test_build.py` to test the driver with
the bundled Ninja and a small C++ graph in a temporary directory.
