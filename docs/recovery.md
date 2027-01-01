# Speculation and recovery

[Architecture](../ARCHITECTURE.md) · [Development](../DEVELOPMENT.md) · [V8 patch](../patches/v8.patch)

A failed prediction can cost one ordinary JS operation, one interpreted
invocation or all future native calls to an entry. The distinction matters
because `tlrun` has no optimizing tier. A fallback must know which effects
have already happened and how to represent every live value.

## Type assertions and recovery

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
   [Loop versioning](loops.md#scalar-loop-versioning) is one precedent.
3. **Deoptimization.** When a native continuation is too costly or cannot
   represent the live state, reconstruct it in Ignition. Resume before
   the first pending operation, preserving completed effects exactly once.

For example, if a getter produced `x`, a failed check must use that value.
If coercion has already run, resuming at the original addition could run
it again. Place the check before coercion or provide a later continuation.

## Choosing a continuation

An arithmetic proof covers only the scalar
operation. The surrounding transformation owns the effects and chooses a
point from which execution can continue.

| Region | Required evidence | On failure |
| --- | --- | --- |
| [Private call](calls.md#private-leaves) | Check captured target, current field owners, maps, write aliases and the full numeric signature before pruning arguments or committing stores. | Use the captured JS call for eligible scalar misses. Otherwise resume at the call in Ignition and rebuild omitted fields from guarded values. |
| [Closed group](calls.md#closed-recursive-calls-on-x64) | Check transitive targets and numeric inputs at entry. Confine all writes to private records. | Use the original graph on entry misses or after unwinding exhausted private execution. |
| [Fused callbacks](loops.md#numeric-array-pipelines) | Validate maps, protectors, numeric inputs and a replayable effect chain. | An eager exit can repeat pure iterations from the first eliminated call. |
| [Typed loop](loops.md#scalar-loop-versioning) | Prove or guard the counter range and every participating view. Prove independence before grouping iterations. | Keep scalar execution on a guard miss. A poll resumes after completed managed stores. Only a validated private region can discard its writes and restart. |

## Local fallback for binary operations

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

## Native fallback for private calls

On x64 the graph builder can keep a [private scalar call](calls.md#private-leaves)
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
`region-fallback=entry` for a [closed group](calls.md#closed-recursive-calls-on-x64).
Each `region-guard=Number` line gives the bytecode offset and zero-based
input index checked by that site. These are compile-time diagnostics.
There is no per-invocation miss counter or persistent record of the
input that failed at runtime.
The [measurements](../benchmarks/optimization/REGIONS.md) cover both profiles.

## Invocation-only deoptimization

When a direct numeric argument fails a guard in an installed function,
V8 can reconstruct the current invocation in Ignition and leave the
same TurboFan code installed for the next call. The four-site limit
above bounds duplicated code. It places no limit on the number of
eligible exits or how often they can fire. There is no counter on hits
or misses. [Repeated misses](../benchmarks/optimization/INVOCATION.md)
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
continuation. [Coordinated deoptimization](recovery.md#coordinated-deoptimization)
takes precedence for suspended borrowers. A dependency invalidation,
including one triggered by the resumed bytecode, can still retire the
entry. The runtime never reinstalls code.

## Observing an invocation

The [trace example](../DEVELOPMENT.md#reading-a-trace) calls a function
that returns `x * y` with `[2,3]`, `[2,"4"]` and `[3,4]` on a single instance.

The results are `6`, `8` and `12`. The middle call reports
`input=1 reason="not a Number or Oddball" resume=ignition offset=2 recovery=invocation call=2 owner=entry`.
All three calls report `native=1`, which describes the entry after return.
All three start in TurboFan. Only the middle call has an entry exit.
The [invocation tests](../compiler/invocation.test.mjs) check this distinction with
an independent observer. They load the same image in the host and pass
`Turbolight.callerTier` to sample both sides of the multiplication. The running
frames are `turbofan/turbofan`, `turbofan/ignition`, then
`turbofan/turbofan` on the same instance.

## Coordinated deoptimization

**Deoptimize all affected native frames together.** If `transform` fails
a guard while using `main`'s point, letting Ignition update a heap copy
while `main` resumes with stale stack fields would violate JS semantics.

A private arithmetic helper has no safepoints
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

For a deoptimization inside an inlined body the optimized code belongs
to the caller. Ignition receives a frame for each active call and an
undefined feedback slot wherever no vector exists. A separately installed
helper can remain native. A bailout in an inlined frame cannot qualify for
the single-frame invocation rule.

## Where the resume point matters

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
