# Verification

After [setting up the checkout](../DEVELOPMENT.md), run `./tl verify` from
the repository root. The driver prints each command and stops at the first
failure. Use `--dry-run` to inspect the plan without a build or a checkpoint.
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

If the patch check reports intentional V8 edits, follow the
[export and review steps](../DEVELOPMENT.md#exporting-v8-changes) and
rerun verification. Verification never rewrites the patch or startup order.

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
Use a new output directory to preserve previous measurements. `--resume`
reruns all correctness checks and reuses only complete measurements whose
[inputs still match](../benchmarks/optimization/README.md#resume-and-compare).

`--smoke` keeps the full correctness suite. It runs one round of the
numeric runtime workload, single-file scaling and generated application
builds with one and four helpers. It writes under `smoke/` inside the
chosen output directory. Use this mode to check the workflow. Use repeated
measurements on an idle machine to assess performance.
