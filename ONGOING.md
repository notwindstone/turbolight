# Ongoing work

**Engineering scalability.** The [development workflow](DEVELOPMENT.md#development-workflow)
now covers checkpoints, V8 diffs, compiler diagnostics, resumable
comparisons and release verification. `build-checkpoints/engineering-base`
preserves the clean `2f7818e` frontend, dependencies,
host, runtime, snapshots and engine patch. The new patch is already applied
at V8 `085d36ab1dac`.

## Verification

The release passed the startup check for all 1,330 symbols, pinned patch
check, 42 Python tests, type check, 360 compiler tests, native artifact
verification and 1,622 differential
cases across 133 programs. The latter covered both profiles against
Node 26.15.0 and Bun 1.4.5 at seed 73041. The host and
runner SHA-256 prefixes are `1e48b7662384` and `3e26ae8d0a22`.
The [phase profile](docs/diagnostics.md) resumed from one saved observation
and verified all 18 samples. An earlier interrupted run correctly rejected
changed compiler inputs. See `build-engineering/final/verified.log` for
the completed release and the adjacent JSON for the raw measurements.

The [engineering results](benchmarks/optimization/ENGINEERING.md) cover
16 runtime workloads, 18 scaling points, the growing callers through
1,024 bodies plus their entries, seven rounds of standalone builds and
follow-up comparisons. The 1,024-update phase probe reduced TypeScript
requests from 1,041 to 21. Indexing callback slots reduced median binding
time from 112.80 to 32.39 ms with 1,024 wrappers. All release image sizes
matched the reference. Build timings varied substantially. Seven-round
graph and callback repeats had overlapping ranges. The steady call time
change across the runtime workloads had a median of +1.02%.

## Next experiment

[Recurrent misses](ROADMAP.md#recurrent-misses) remain the next runtime
objective. The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
now exercise alternating failing formals and unused arguments after a burst.

1. Save this release with `./tl checkpoint before-recurrent` before editing.
   Compare a selective guard for the verified failing argument on a fresh
   multiply invocation against the unmodified release. Sustained misses
   exited 1,024 times. Switching the failing input gave 512 exits per formal
   in each profile. Keep the first numeric hit after 64 misses native.
2. Require explicit evidence of generic dispatch, preserve all effects
   before the first exit, test separate loads and confirm invalidation wins.
   The zero-iteration loop skipped the bad operand on all 1,024 post-burst
   calls. Track false positives and hit cost before generalizing.
3. Bound state and code growth. Compare the resulting throughput, first
   call, memory and image size with this build.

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

- **Large callers.** The [independent checker experiment](benchmarks/optimization/ENGINEERING.md#strict-checking-in-isolation)
  reproduced rising marginal costs and TS2563 at 2,048 updates with
  TypeScript 7.1.1-rc. Compare flow analysis in the next checker build
  against `build-engineering/final/strict-check.json`. Keep strict
  diagnostics and check accepted and rejected programs before upgrading.
- **Runner peak RSS.** The [crossed comparison](benchmarks/optimization/ENGINEERING.md#runner-memory)
  moved peak RSS by about 500 KiB between identical runner copies.
  Switching only the image moved the medians by at most 32 KiB. Use the
  same runner path to isolate changes in compatible images. Compare
  file-backed page residency and minor faults before attributing an RSS
  difference to a change in allocations.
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
