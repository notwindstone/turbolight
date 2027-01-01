# Ongoing work

**Cold compilation, scaling and deployed memory.** At `5cec2ec`, complete
cold builds improved 1.52–2.61× across the helper, callback and graph
sweeps and 6.49× on 1,999 compound writes. Four functions with 1,999 increments
each reached 15.71×. The 10× goal remains open for general workloads.
The 16-workload repeat measured 29.4% lower
one-call runner peak RSS and 26.6% lower batch peak by geometric mean.
The large changes came from file-backed executable pages. Steady-state
timing ranges overlapped on every workload. See
[cold builds and native memory](benchmarks/optimization/COLD_BUILDS.md).

## Build and verification

- `build-checkpoints/speed-base` preserves the starting build at
  `11ccbe7`. `speed-six` preserves `46154f9` before browser declarations
  became conditional. Use the explicit names. The `previous` alias
  moves when a checkpoint is created.
- V8 remains pinned at `085d36ab1dac`. The current host and runner
  SHA-256 prefixes are `79d31c7642cc` and `87a76ec8949d`. The host
  includes [indexed serialization and frozen roots](benchmarks/optimization/NATIVE_BUILD.md),
  profiler startup changes and [parallel emission](docs/frontend.md#parallel-native-emission).
  The [new runner order](benchmarks/optimization/RESIDENCY.md#startup-block-coverage)
  covers 2,820 symbols.
- This checkout has the [optional checker](DEVELOPMENT.md#optional-native-checker)
  `32e7ad0396f9` installed beside the stock executable. Keep it installed
  to reproduce the assignment scaling results. The verified source archive
  is `build-workflow/checker/ts.tgz`. Rebuild the driver with
  `tools/bun-linux-x64/bun compiler/bundle.mjs` after frontend edits or
  use `./tl build tlcompile`. An outdated bundle falls back to the TypeScript
  sources and can obscure improvements.
- `./tl verify full -j 3 --output build-speed/library-verify --resume`
  passed the patch, startup layout, native artifact and type checks,
  58 Python tests, 377 compiler tests and eight differential shards.
  All 1,622 cases across 133 programs agreed with Node 26.15.0 and Bun
  1.4.5 in both profiles at seed 73041. See `build-speed/library-full.log`.
  The [checker tests](benchmarks/optimization/CHECKER_FLOW.md) include
  upstream coverage and the original TS2563 boundary.
- Measurements in `build-speed/` include `runtime.json` at `46154f9`
  and `final-runtime/paired.json`, `final-scaling.json`,
  `final-updates.json` and `final-builds.json` at `5cec2ec`. Use fresh
  paths [after a commit](docs/verification.md#resuming-after-a-commit).
  The multi-function probe spans `build-speed/dense/sweep.json` and
  `build-speed/dense/sweep-reversed.json`. See `build-speed/controls.json`
  for the library comparison and `build-speed/final-runtime/*-pinned.json`
  for longer runtime checks.
  These use fixed comparison engines. The [published comparison](PERFORMANCE.md)
  at `16a7857` uses different reference versions.

## Next experiment

Start with [checker communication](ROADMAP.md#compilation-and-image-loading).
A single-CPU diagnostic probe of four functions with 1,999 updates each
transferred 11.5 MB from the TypeScript API to the driver. Of 1,243 ms
inside the driver, 892 ms were in the frontend. Symbol and type queries
together accounted for 387 ms, versus 161 ms for native optimization.
This is one observation with tracing enabled. See
`build-speed/dense/probe/diagnostics.json`.

An instrumented copy of the query adapter found 16 distinct results
for 16,029 symbol locations on this input. The response alone was
7,506,025 bytes. On 1,024 arithmetic helpers it was 3,113,513 bytes
for 6,149 locations and 2,052 distinct results. A 128-module chain
had 511 distinct results in 766 locations. See `build-speed/transport.log`
and `build-speed/transport.mjs`. These counts are per batch and use
the API's object identities. They do not measure achievable savings.

1. Start with the symbols in `getSymbolsAtLocations`. Quantify time
   in handle creation, server serialization, transport and decoding
   separately. Keep the stock API available as a control.
2. Test a compact response with one descriptor per distinct identity.
   Preserve file and snapshot ownership, alias behavior, query order and
   all location-sensitive checker results. Verify both installed and stock
   checker paths and compare emitted code and diagnostics.
3. Compare against a fresh checkpoint of this release. Include small
   projects that require browser declarations, ordinary user programs and
   the generated sweeps. Use uninstrumented builds for timing. The next
   runtime memory target is temporary install data on large module graphs.

## Recurrent misses

[Recurrent misses](ROADMAP.md#recurrent-misses) remain the next throughput
objective. The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
exercise alternating failing formals and unused arguments after a burst.
Seven rounds on the earlier build gave median numeric multiply hits of
110 ns frozen and 170 ns compatible. Sustained misses cost 2,124 and
1,453 ns respectively. See `build-workflow/recovery.json` for raw samples.

1. Compare a selective guard for the verified failing argument on a fresh
   multiply invocation against `before-recurrent`. Sustained misses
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

**Open reviews.** Gemini approved the invocation-only implementation and
its interaction with private calls. Separate reviews of the final local
recovery test and measurement updates and the private-call revisions
remain pending after HTTP 403 (`insufficient_user_quota`). Include those
changes when requesting follow-up review.

## Unresolved findings

- **Browser retry.** A type alias using `keyof typeof globalThis` forced
  the full library and raised the tree build median from 242 to 286 ms
  relative to `46154f9`. Both beat the original 528 ms. The reduced
  program also added about 4.5 MiB to compiler peak RSS on plain trees.
  Measure memory used by the browser name index and test whether the
  second program can be avoided.
- **Checker locality.** The [assignment summary](benchmarks/optimization/CHECKER_FLOW.md)
  covers one recent run. Nested and property queries can still revisit
  long prefixes. Avoid inferring a general linear bound. Both checkers
  reject 2,000 consecutive compound writes on the original probe.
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
  and [layout predictions](compiler/layouts.ts) for decisions that need
  bytecode evidence. Compare aliases, writes and cross-module publication
  under erased syntax with equivalent type information. Exercise both
  profiles, inlining on and off, and a mispredicted argument.
