# Ongoing work

**Recovery milestone 3.5 is verified.** The next objective is
[recurrent misses](ROADMAP.md#recurrent-misses). The working tree includes
the restored work from `bc636d8` on top of `c1ce8ea`, the global lookup fix
and the [verification results](benchmarks/optimization/OBSERVABILITY.md).
The exported V8 patch matches the built checkout at `085d36ab1dac`.
Avoid applying it again.

## Verification

- The [frozen profile](docs/runtime.md#intrinsics-profiles) now folds
  only public global roots. The `iterator-prototype-lookup` differential
  regression failed on the saved compiler. Both profiles now match Node
  and Bun on the unbound name, local shadow and iterator results.
- A release rebuild and unchanged rebuild, type check, eight build tests,
  benchmark parser test, native artifact check and all 340 compiler tests
  passed. The [multiplication probe](DEVELOPMENT.md#reading-a-trace) and
  independent frame observer agree in both profiles. Call two resumes in
  Ignition and the entry stays attached across all three calls.
- All 1,610 differential cases in 131 programs agreed with Node 26.15.0 and
  Bun 1.4.5 under both profiles at seed 73041. The four shard lists partition
  the programs. Replaying shard 1/4 reproduced all 342 cases and exit counts.
- The [benchmark controls](benchmarks/optimization/OBSERVABILITY.md#runtime-controls)
  passed against the saved milestone 3 host and runner. Local logs, JSON,
  comparisons and the pre-rebuild binaries are under `build-recovery/verify35/`.
  Use `build-recovery/m3/` for the milestone 3 baseline.

## Next experiment

1. Use the [recovery probes](benchmarks/optimization/README.md#recovery-probes)
   as the baseline. In both profiles all 1,024 sustained misses exited, yet
   the first hit after 64 misses ran natively. Keep that immediate recovery.
2. Measure a selective entry guard on a small multiply before extending to
   loops or helpers. Route only a fresh invocation to generic execution.
   Include a loop with zero iterations where the argument is never consumed.
   Track which formal failed and test alternating arguments and separate loads.
3. Require explicit dispatch evidence. Check that invalidation still wins,
   preserve effects on the first miss and bound both state and code growth.
   Compare the hit cost and image size with this build before generalizing.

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
