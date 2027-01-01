# Ongoing work

**The code review fixes are implemented.** The revised compiler shares
[bytecode facts](docs/frontend.md#linked-bindings) across direct and
linked module emissions. The runner checks only the selected source
ranges and preserves all bytes in output and exceptions. The tracked
patch matches V8 `085d36ab1dac`. Avoid applying it again.

## Verification

- Release build, unchanged rebuild, type check, eight build tests, four
  benchmark tests, native artifact check and 349 compiler tests passed.
  The revised startup order matches all 1,330 symbols. The host and runner
  SHA-256 prefixes are `177413bf72d0` and `3e26ae8d0a22`.
- At seed 73041, 1,622 differential cases in 133 programs agreed across
  Node 26.15.0, Bun 1.4.5 and both profiles. The inventory ledger checks
  effects on conversion failure and rejection with inlining on and off.
  Raw byte tests cover NULs and write failures outside the JSON observer.
- See [review measurements](benchmarks/optimization/SCALING.md).
  Saved `624931b` binaries, original frontend, snapshots, exported patch and
  probes are under `build-polish/baseline/`. Use `build-polish/` for the
  new JSON and logs. The initial higher runner RSS led to a comparison
  of six startup layouts and a second verification run on the chosen one.

## Next experiment

[Recurrent misses](ROADMAP.md#recurrent-misses) remain the next runtime
objective. The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
now exercise alternating failing formals and unused arguments after a burst.

1. Compare a selective guard for the verified failing argument on a fresh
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

- **Large callers.** The [paired sweep](benchmarks/optimization/SCALING.md#marginal-work)
  reduced the 1,024-helper load from 178.22 to 7.43 ms. The last 512
  additional native bodies cost 0.22 ms each to compile with fixed source
  versus 1.65 ms with a growing caller. Repeated calls to one helper
  reproduced the increase. Most of the extra time was outside the two
  V8 processes. [Measure checker and query costs](ROADMAP.md#compilation-and-image-loading)
  independently before revisiting the host.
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
