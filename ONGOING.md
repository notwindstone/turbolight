# Ongoing work

**Paused at recovery milestone 3.5.** The current compiler supports
[invocation-only deoptimization](docs/recovery.md#invocation-only-deoptimization)
(`a69b64a`). Address the [frozen lookup bug](#frozen-global-lookup)
before extending recovery. Then verify the execution path of each call
before [adapting to recurrent misses](ROADMAP.md#recurrent-misses).
The implementation in progress was staged against `462ded3` and stashed
for the documentation reorganization.

## Frozen global lookup

The frozen compiler at `462ded3` returns `"value"` on both calls to this
module. Node.js, Bun and `--compat` return `"ReferenceError"` on the
same emitted JS. The ambient declaration disappears during emit.

```ts
declare const ArrayIteratorPrototype: object;
export function run() {
  try {
    return ArrayIteratorPrototype === undefined ? "undefined" : "value";
  } catch (err) {
    return err instanceof ReferenceError ? "ReferenceError" : "other";
  }
}
```

In the same frozen realm, `Object.hasOwn(globalThis, "ArrayIteratorPrototype")`
is false and an indirect eval of the same expression throws `ReferenceError`.
In the [engine patch](patches/v8.patch), `VisitLdaGlobal` matches all
`kIntrinsics` entries with a negative parent. That includes this internal
prototype, which `ResolveIntrinsic` retrieves from the native context.
Add a differential regression and distinguish public globals from internal
roots while preserving serialized indices. Check iterator calls and local
shadowing in both profiles.

## Resume recovery verification

1. Locate the stash named `Recovery 3.5 in progress before documentation
   reorganization`. Its `ARCHITECTURE.md` and `ONGOING.md` refer to the
   previous document layout. Restore the code and tests separately, then
   port the trace, differential testing and patch instructions to
   [DEVELOPMENT.md](DEVELOPMENT.md) and [recovery](docs/recovery.md).
   The ignored `v8/` checkout matched the stashed patch at handoff.
   Compare it again before building. Avoid applying a second copy.
2. Run the [multiplication probe](DEVELOPMENT.md#reading-a-trace) in both
   profiles. The release image must retain its entry on all three calls.
   A claim that all three ran uninterrupted in TurboFan must fail on call
   two. Cross-check with the independent `Turbolight.callerTier` fixture.
3. Check entry and helper exits separately, including same-name functions,
   recursion, Promise settlement and effects outside the call. Reject
   missing, misplaced and malformed events. Keep attachment-only assertions
   for tests that only require retention. Require positive dispatch evidence
   before accepting a generic path.
4. Verify repeatable differential subsets, timing without deopt logging
   and exported patch coverage. Run the [full checks](DEVELOPMENT.md#verification)
   and [benchmark controls](benchmarks/optimization/README.md) against the
   saved recovery 3 runner. Request Gemini 4 Neon review before extending
   recovery. These checks are outstanding for the stashed revision.

## Why this comes first

`native=1` describes attachment after return. It can coexist with an
Ignition resume on every call. In the [recovery measurements](benchmarks/optimization/INVOCATION.md#miss-cost-and-recovery)
retention brought later numeric loop calls down from 11.20 to 0.95 µs,
while sustained string misses in multiplication cost 1.14 µs per call
against 0.11 µs after retirement. The next policy must address both cases.

Use `3c630fc` as the original recovery baseline, `23a4f08` for
[local recovery](benchmarks/optimization/RECOVERY.md), `e379cec` for
[private call alternatives](benchmarks/optimization/REGIONS.md#review-measurements)
and `a69b64a` for [invocation-only recovery](benchmarks/optimization/INVOCATION.md).
The [performance report](PERFORMANCE.md) identifies the measured binaries.

**Open reviews.** Gemini approved the invocation-only implementation and
its interaction with private calls. Separate reviews of the final local
recovery test and measurement updates and the private-call revisions
remain pending after HTTP 403 (`insufficient_user_quota`). Include those
changes when requesting follow-up review.

## Unresolved findings

- **Compilation and loading.** A chain of 128 modules produced 8,128
  binding records. In a separate single-file sweep, doubling helpers from
  512 to 1,024 raised median load time from about 48 to 257 ms.
  [Isolate these costs](ROADMAP.md#compilation-and-image-loading) before
  attributing them to a particular pass.
- **Recovery eligibility.** Test a mutually recursive cycle that excludes
  the owner and a wrapper that compares a bound before an inlined loop.
  Check for extra boxing and lost hoists. The four-operation budget still
  costs [one extra box at five calls](benchmarks/optimization/REGIONS.md#allocation-at-the-budget-boundary).
- **Field demand.** In `TurbolightObjectUses` an assignment before an
  early return can block pruning on the surviving path. A two-loop probe
  gave mask `10` despite a read of the second field on the next iteration.
  Reconstruction preserved results. Track reachable fallthrough and live
  backedge aliases, then compare recomputation with returning that field.
- **Publication on a target miss (hypothesis).** Measure whether
  `BytecodeGraphBuilder::BuildCall` allocates a discarded object. If so,
  test target membership before `AllocateAggregate`. Preserve one identity
  on all matching branches and resume after argument evaluation. AOT emission
  disables `bailout_on_uninitialized`. Verify the eager checkpoint with
  `dcheck_always_on` before changing this path.
- **Frontend predictions.** Audit [escape summaries](compiler/escape.ts)
  and [layout predictions](compiler/frontend.ts) for decisions that need
  bytecode evidence. Compare aliases, writes and cross-module publication
  under erased syntax with equivalent type information. Exercise both
  profiles, inlining on and off, and a mispredicted argument.
