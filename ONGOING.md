# Ongoing work

**Engineering scalability.** [Incremental verification](docs/verification.md#incremental-verification)
now shares compiler suite and differential results between full and
release runs. [Patch export](DEVELOPMENT.md#exporting-v8-changes) checks
the candidate before publishing it. The [layout pass](compiler/layouts.ts)
consumes escape summaries and the [diagnostic contract](docs/diagnostics.md)
covers the host, frontend and measurement readers. `build-checkpoints/before-workflow`
preserves the clean `aa5f7bf` build. The V8 checkout and exported patch
are unchanged at pin `085d36ab1dac`.

## Verification

The full run passed the startup check for all 1,330 symbols, pinned
patch check, type check, 363 compiler tests, native artifact check and
1,622 differential cases across 133 programs in eight shards. Both
profiles matched Node 26.15.0 and Bun 1.4.5 at seed 73041. Adding
one test reran only the three layout tests, bringing the total to 364.
The release smoke run passed all 57 Python tests and exercised runtime,
scaling and standalone builds against the saved checkpoint or the
comparison tools. The host and runner SHA-256 prefixes remain
`1e48b7662384` and `3e26ae8d0a22`.

See `build-workflow/{full,selective,resume,release-smoke,release-resume,final}.log`.
The full run took 498.5 s, the selective run 24.3 s and unchanged
full verification resumed in 14.1 s. Two release smoke resumes took
16.7 s and 25.2 s. Machine load varied. For correctness alone, use
`./tl verify full --resume --output build-workflow/verification`.

The original smoke reports recorded `aa5f7bf` before the workflow changes
were committed. All three benchmark drivers rejected those reports at
`16a7857` with `changed versions`. Keep them for reference. For a new
smoke run in this checkout, [reuse the correctness results](docs/verification.md#resuming-after-a-commit)
and give the measurements a fresh directory. The `previous` alias moved
to `before-recurrent`, so name the original control explicitly.

```sh
out="build-workflow/verification-$(git rev-parse --short HEAD)"
mkdir -p "$out"
if [ ! -e "$out/correctness.json" ]; then
  cp build-workflow/verification/correctness.json "$out/"
fi
./tl verify release --against before-workflow --smoke --output "$out" --resume
```

At `16a7857` this reused all 20 compiler suites and eight differential
shards. After an interruption, the command resumed all three smoke
reports with unchanged JSON checksums. See `build-docs/smoke.log` and
`build-docs/smoke-resume.log`.

The [five-engine report](PERFORMANCE.md) covers all 16 workloads at
`16a7857` with five rounds and updated reference engines. Local samples
are in `build-docs/runtime.json`. The separate seven-round tree run in
`build-docs/tree-recheck.json` reversed the first-call ordering of
Turbolight and scriptc. Keep these results separate from comparisons
with `before-recurrent`, which should use fixed reference versions.

The [previous engineering comparison](benchmarks/optimization/ENGINEERING.md)
used fixed engine versions. The workflow changes focused on
[layout predictions](benchmarks/optimization/ENGINEERING.md#layout-predictions),
[runner residency](benchmarks/optimization/RESIDENCY.md) and
[strict checking](benchmarks/optimization/CHECKER.md).

## Next experiment

[Recurrent misses](ROADMAP.md#recurrent-misses) remain the next runtime
objective. The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
now exercise alternating failing formals and unused arguments after a burst.
Seven rounds on the saved build gave median numeric multiply hits of
110 ns frozen and 170 ns compatible. Sustained misses cost 2,124 and
1,453 ns respectively. See `build-workflow/recovery.json` for raw
samples and the adjacent Markdown for ranges.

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

- **Large callers.** The [native checker study](benchmarks/optimization/CHECKER.md)
  identified a cubic reachability walk. Both the pin and 7.1.2 report
  TS2563 at 2,000 compound assignments to one parameter followed by a
  return. Keep strict checking and the current pin. In an isolated
  checker the shortcut reduced the median from 2,485 to 177 ms at 1,999
  updates and accepted 16,384. Upstream checker and compiler suites
  passed with 1,721 unsupported configurations skipped. Turbolight's
  1,622 differential cases also passed with this checker. Compare
  ordinary projects and mixed targets without counters before adoption.
  Expanded writes still give quadratic assignment visits. See
  `build-workflow/checker/{times-0,times-1,long}.json`, `span.log`,
  `upstream-tests.jsonl` and `api-probe/diff-*.log`.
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
