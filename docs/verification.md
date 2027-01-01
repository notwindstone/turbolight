# Verification

After [setting up the checkout](../DEVELOPMENT.md), run `./tl verify` from
the repository root. The driver prints each command and stops at the first
failure. Use `--dry-run` to inspect the complete plan without a build, a
checkpoint or a lookup of cached results.
Builds and Node tests each use up to two workers by default. Adjust both
with `-j N`.

| Command | Coverage |
| --- | --- |
| `./tl verify quick` | Incremental build, compiler CLI, diagnostics, recovery traces, runtime, source identity, and two inventory ledger comparisons |
| `./tl verify full` | Complete correctness checks, including every quick case |
| `./tl verify release` | Full checks followed by runtime, scaling and application build measurements |

## Focus a check

Quick is the default. Supplying either selector replaces the default quick
checks with the selected suites and programs. The build still runs first.
Supply a suite by name or by its path under `compiler/`. Use
[the differential program list](../DEVELOPMENT.md#differential-testing)
to find case names.

```sh
./tl verify --test invocation --test private-calls
./tl verify --test runtime --case inventory-ledger
./tl verify --case inventory-ledger --case inventory-ledger-no-inline
```

The ledger runs six requests against shared stock, including a numeric
misprediction and a throwing conversion. Both profiles must match Node
and Bun on every observation. The inlined case exercises recovery in
the entry and then in a helper. With separate calls, both misses occur
in `units` and the entry executes natively on all six requests.

## Full checks

The build includes the plain runner for the [startup order check](../scripts/profile_runtime.py).
The driver checks the exported V8 patch against the pinned source and the
working checkout, then runs Python tests under `scripts/` and
`benchmarks/optimization/`, TypeScript type checking, every compiler test
suite, native artifact verification and the complete differential suite.
Full and release runs reject focus selectors to keep their coverage consistent.

If the patch check reports intentional V8 edits, use [`./tl patch`](../DEVELOPMENT.md#exporting-v8-changes)
to review, export and verify them. Verification never rewrites the patch
or startup order.

## Incremental verification

```sh
./tl verify full --resume
./tl verify release --against baseline --resume
```

Both commands share `build-verification/correctness.json` by default.
Use the same `--output DIR` to share a different directory. A missing
file starts a fresh run. Omit `--resume` to force fresh checks and record
their results. Quick and focused runs always execute their selections
and leave the full verification state alone.

The build, startup order, V8 patch, Python tests, type check and native
artifact check always run. The driver lists each reused result. It runs
the remaining compiler test files together under Node's process isolation
and saves their results only if the whole command succeeds. It runs the
differential suite in eight [shards](../DEVELOPMENT.md#differential-testing)
and saves each successful shard independently. A shard always includes
both profiles and both reference engines. An interruption during a shard
requires repeating that shard.

| Changed input | Work repeated in addition to the checks above |
| --- | --- |
| A compiler test file | That suite |
| Shared test helper, d8, its data or link records | Compiler suites |
| Differential programs, runner, observer or Bun | Differential unit tests and all differential shards |
| Compiler implementation, installed packages, Node, V8 patch, host, deployment, snapshots or fixture sources | All compiler suites and differential shards |
| Documentation or benchmark driver | No extra compiler suites or shards |

The [input list](../scripts/verification_state.py) tracks file contents
including new and ignored inputs, the command and relevant environment
settings. Update it when a test starts reading a new dependency. External
host overrides and code injection options such as `NODE_OPTIONS` disable
reuse and recording. The driver checks for edits while tests run, locks
the directory and writes checksummed results atomically. Keep this state
local to a trusted checkout. Move a damaged file aside to start fresh.

## Release measurements

Save a comparison checkpoint before making changes. Check the
[benchmark prerequisites](../benchmarks/optimization/README.md#run-the-suite)
before running the release workflow. The default checkpoint is `previous`.
The driver resolves it once so runtime and scaling use the same saved build.
Application build measurements compare Turbolight, Go and scriptc.

```sh
./tl verify release --dry-run
./tl verify release --against baseline --smoke
./tl verify release --against baseline --output build-review
./tl verify release --against baseline --output build-review --resume
```

Replace `baseline` with a saved checkpoint name. By default, the drivers
write `runtime.json`, `scaling.json` and `builds.json` under
`build-verification/`, with adjacent Markdown reports and an SVG scaling plot.
`--smoke` keeps the full correctness suite. It runs one round of the
numeric runtime workload, single-file scaling and generated application
builds with one and four helpers. It writes benchmark reports under
`smoke/` and shares correctness results in the chosen output directory.
Use this mode to check the workflow. Use repeated measurements on an
idle machine to assess performance.

### Resuming after a commit

The compiler suites and differential shards can still be reused when
their inputs match. The three release benchmarks also record the Git
revision. Even a documentation-only commit changes it. In that case,
`--resume` can reuse the correctness checks and then stop at the first
benchmark with `changed versions`. The saved measurements remain intact.

Choose a new output directory for the new revision. To reuse checks
from the same trusted checkout, copy only `correctness.json` into the
new directory. The verifier checks each result against the current
inputs. Skip the copy to start with fresh checks.

```sh
out="build-review-$(git rev-parse --short HEAD)"
mkdir -p "$out"
if [ -f build-review/correctness.json ] && [ ! -e "$out/correctness.json" ]; then
  cp build-review/correctness.json "$out/"
fi
./tl verify release --against baseline --output "$out" --resume
```

Repeat the command with the same checkpoint, options and output directory
to continue an interrupted run. If [measurement inputs](../benchmarks/optimization/README.md#resume-and-compare)
change again within the same revision, choose another output directory.
