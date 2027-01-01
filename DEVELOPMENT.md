# Developing Turbolight

[Quick start](README.md#try-the-example) · [Architecture](ARCHITECTURE.md) · [Build](#incremental-builds) · [Trace](#reading-a-trace) · [Test](#verification) · [Export V8 changes](#exporting-v8-changes)

Run commands in Bash from the repository root on Linux x64. If the
checkout is already configured, start with `./tl build`.
A new checkout needs the tools, frontend dependencies and V8 setup below.
The parent repository ignores `tools/`, `v8/` and `build-*/`.

## Development workflow

`./tl` runs the existing tools with the checkout's pinned executables.
Use `./tl --help` for the command list. Before a compiler change, save a
[checkpoint](docs/checkpoints.md) so you can compare the same frontend,
host, runner and snapshots later.

```sh
./tl build
./tl checkpoint baseline
# Edit the frontend, V8 or runtime.
./tl diff baseline
./tl verify
```

For V8 changes, [export and review the patch](#exporting-v8-changes)
with `./tl patch` before running `./tl verify full`. The [verification guide](docs/verification.md)
explains how to select suites, reuse verified results, replay individual cases
and run the complete release workflow. Run measurements separately on an idle machine.

```sh
./tl profile --resume
./tl benchmark runtime trees --against baseline --resume
./tl benchmark scaling --against baseline --resume
```

The [phase profile](docs/diagnostics.md) isolates compilation work. The
[benchmark drivers](benchmarks/optimization/README.md#resume-and-compare)
save JSON, Markdown and a scaling plot under `build-measurements/` by
default. Use a different `--json PATH` per experiment. `--resume` starts
a missing report or validates existing measurements before reusing them.
Omitting it starts fresh and can replace the named report. After a
commit, choose new paths for runtime, scaling and profile results.
`--against previous` selects the most recent checkpoint.

## Tools and frontend

Use Git, Python 3.10 or later, GNU `patch`, a C/C++ build environment
suitable for V8, and the Linux x64 tool distributions below. The benchmark
suite also uses [Go and scriptc](benchmarks/optimization/README.md#run-the-suite).
The test and benchmark drivers resolve these paths relative to the repository.

| Tool | Install under the root | Check |
| --- | --- | --- |
| [Node.js 26.15.0](https://nodejs.org/dist/v26.15.0/) | Extract `node-v26.15.0-linux-x64.tar.xz` into `tools/`. | `tools/node-v26.15.0-linux-x64/bin/node -v` |
| [Bun 1.4.5](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) | Extract `bun-linux-x64.zip` into `tools/`. | `tools/bun-linux-x64/bun --version` |
| Chromium depot_tools | Clone once as shown below or use an existing installation on `PATH`. | `command -v gclient` |

The [frontend](docs/frontend.md) pins TypeScript 7.1.1-rc. Keep optional
dependencies enabled so Bun installs the native compiler for your platform.
Type checking of the compiler itself is separate from building it.

```sh
(
  cd compiler
  ../tools/bun-linux-x64/bun install --frozen-lockfile
  ../tools/bun-linux-x64/bun run typecheck
)
```

When the packages and pinned Bun are installed, `./tl build tlcompile`
also packages the Node driver in `compiler/driver.mjs`. Run
`tools/bun-linux-x64/bun compiler/bundle.mjs` to rebuild just that file.
The CLI checks the bundle and its inputs by content. If it is missing
or stale, Node runs the TypeScript sources directly. Both paths read
and check application sources and emit fresh native code on every build.
[Checkpoints](docs/checkpoints.md) include the bundle when present.

### Optional native checker

For long functions with many writes, the
[flow optimization](benchmarks/optimization/CHECKER_FLOW.md) removes
repeated walks over consecutive assignments. To build the pinned
checker on Linux x64, install compiler dependencies and Go 1.27.
Use the archive for the exact commit below.

```sh
mkdir -p build-checker
rev=75280642094620aaa7fa01077be1f456d0178655
curl -fL "https://codeload.github.com/microsoft/TypeScript/tar.gz/$rev" -o build-checker/ts.tgz
python3 scripts/build_checker.py build-checker/ts.tgz --allow-downloads
```

The script verifies the archive digest and compares diagnostics with
the pinned package. Keep the installed packages on the same filesystem
as the checkout for atomic installation. Omit `--allow-downloads` to use an installed
toolchain and local Go modules offline. Pass `--go /path/to/go` to
choose the executable. The driver selects `tl-tsc` beside the installed
package's `tsc` when present. Rebuild it after changing
`patches/typescript.patch` or reinstalling dependencies. To restore the
package checker, move `tl-tsc` outside the package. The default Bun
layout puts both under `compiler/node_modules/@typescript/typescript-linux-x64/lib/`.
Checkpoints preserve both binaries. This changes how a fresh program
is checked and creates no application build state.

## Engine checkout and patches

The tracked [.gclient](.gclient) names the V8 solution. Sync its dependencies
at the [pin](v8-pin.json) before applying [Turbolight's patch](patches/v8.patch).
The following commands assume a fresh checkout. Skip the clone if you
already have depot_tools. Avoid applying the patch twice or syncing over
local engine edits.

```sh
mkdir -p tools
git clone https://chromium.googlesource.com/chromium/tools/depot_tools.git tools/depot_tools
export PATH="$PWD/tools/depot_tools:$PATH"
pin=$(python3 -c 'import json; print(json.load(open("v8-pin.json"))["commit"])')
gclient sync --revision "v8@$pin"
test "$(git -C v8 rev-parse HEAD)" = "$pin"
git -C v8 apply --check ../patches/v8.patch
git -C v8 apply ../patches/v8.patch
```

Generate the release graph once with the tracked [GN flags](scripts/args.gn).

```sh
mkdir -p v8/out/x64.release
cp scripts/args.gn v8/out/x64.release/args.gn
(cd v8 && buildtools/linux64/gn gen out/x64.release)
```

## Incremental builds

Run the driver from the repository root with Python 3.10 or later.
It uses two jobs by default. Override with `-j N` if memory allows.

```sh
python3 scripts/build.py                     # d8, compiler host and deployment
python3 scripts/build.py d8                  # V8 graph only
python3 scripts/build.py tlcompile           # host, snapshots and ICU data
python3 scripts/build.py tlrun               # runtime/dist including data files
python3 scripts/build.py --dry-run --explain # preview work and its causes
```

The driver holds one lock across both graphs. A concurrent build or
checkpoint waits until the outputs are available. Each invocation checks
the V8 graph first. If the V8 build is current,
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
repeat the [GN setup](#engine-checkout-and-patches) and run the driver once for a fresh
baseline. A missing log can also cause a full rebuild. Keep the
tool version and log format checks in `scripts/build.py` in sync when
updating V8. Run `python3 scripts/test_build.py` to test the driver with
the bundled Ninja and a small C++ graph in a temporary directory.

## Compile an application

Use a **new output directory** on each invocation. The compiler creates
that directory itself. For the common case of a hoisted export, use
`--module` and the literal empty argument list `[]` at build time.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/compile.mjs --explain benchmarks/module/fixture.ts \
  --module run '[]' build-module
scripts/run_image.sh --trace build-module/app.tli '[1000000,0.01]'
```

Pass `--compat` to the compiler for [mutable intrinsics](docs/runtime.md#intrinsics-profiles).
The runner reads the profile from the image. Each argument array after
the image path is a separate call on the same instance. With no array
the runner makes one call without arguments. Results go to stdout.

For a **trusted, repeatable factory**, replace `--module` with its
export name. The JSON array now supplies factory arguments. Both the
build host and the runner execute the module and factory.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/compile.mjs benchmarks/milestone1/fixture.ts \
  makeMilestoneFixture run '[1.25]' build-m1
scripts/run_image.sh build-m1/app.tli '[1000,0.01]'
```

Pass comma-separated names such as `run,twice` to select additional exports or own factory properties.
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
* Pass [`--diagnostics`](docs/diagnostics.md) to write `diagnostics.json`
  with compiler phase durations, TypeScript request counts and V8 events.
  Use `--explain` for human-readable optimization decisions.
* Graph builds also write numbered module files and a `graph.json` table
  of request targets and native export slots, indexed from zero.
* Single-module builds retain `entry.aot` for native serializer tests and
  inspection. The application image embeds a copy.

For deployment copy `app.tli` and the [runtime distribution](docs/runtime.md).
Only load trusted images. The file contains native code and readable source.

## Reading a trace

This example forces an argument prediction to fail on the second call.
It uses a fresh directory so you can run it repeatedly.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
work=$(mktemp -d)
printf '%s\n' 'export function run(x: number, y: number) { return x * y; }' > "$work/mul.ts"
"$node_bin" compiler/compile.mjs "$work/mul.ts" --module run '[]' "$work/image"
scripts/run_image.sh --trace "$work/image/app.tli" '[2,3]' '[2,"4"]' '[3,4]'
```

Expect `6`, `8` and `12` on stdout. All three calls start in TurboFan.
On stderr the middle call reports `input=1`, `resume=ignition`,
`recovery=invocation` and `call=2 owner=entry`. Its summary reads
`call=2 dispatch=turbofan deopts=1`. All three calls report `native=1`
because the entry remains attached **after** each call.
See [how the image tests check the running tier](docs/recovery.md#observing-an-invocation).

The runtime numbers calls from 1 and includes Promise settlement. It
compares each exiting function with a GC-tracked handle to the actual
target. Recursive calls to that function report `owner=entry`. Other
functions report `owner=helper` even if they share its name. Exits during
initialization and result conversion report `call=0 owner=outside`.

Deoptimization logging runs inside the timer. Verify the execution path
with `--trace`, then repeat the same image and arguments with `--timing`
to measure latency without logging exits. This keeps the timing, attachment
and memory counters and omits the dispatch summary.

| Observation | Meaning |
| --- | --- |
| `--explain` during compilation | Candidate spans and decisions such as `inline-root`, `field-demand` and `typed-loop`. Runtime guards can still fail. |
| `initializer_native` and `inlinees` | Initializer attachment after evaluation and distinct functions inlined into the entry at load. |
| `call`, `dispatch` and `deopts` | Call number, tier sampled just before dispatch (`other` for an unrecognized tier) and total entry and helper exits during the call. |
| `call_ns`, `feedback` and `unchanged` | Call time including Promise settlement, feedback-vector presence and byte comparison with the initial entry bytecode. |
| `deopt` | A separate exit record. `input=-1` means no verified direct argument miss. `coordinated` includes affected callers, `invocation` keeps the entry at resume, and `v8` uses V8's usual decision. Later effects can still invalidate code. |
| `young_bytes` and ArrayBuffer samples | Change in one young allocation area and separate net backing-store accounting. A refill or collection can give `unknown`. |
| `isolate_context_us`, `freeze_us` and `load_us` | Isolate and context creation, startup freezing (zero with snapshots), and image reading, validation, installation and initialization. Process wall time also includes startup and shutdown. |

To diagnose missing predictions, set `TURBOLIGHT_TRACE_HINTS=1` during
compilation. For disassembly use the [host wrapper](benchmarks/optimization/README.md#inspecting-code-and-hardware-counters).
For graph dumps, use `--host` with a wrapper that adds `--trace-turbo`,
`--trace-turbo-filter=run` and `--trace-turbo-path=DIR` to native emission.
Use a fresh trace directory per build. Tracing flags can change cache
compatibility. Use an ordinary build for execution.

## Verification

All levels build first. See the [verification guide](docs/verification.md)
for coverage and release prerequisites. Use `--dry-run` to preview the full
plan before any reuse decisions.

```sh
./tl verify
./tl verify --test invocation --case inventory-ledger
./tl verify full
./tl verify full --resume
./tl verify release --against baseline --resume
```

Full verification checks the startup order, exported patch, Python tools,
TypeScript types, compiler tests, native artifacts and both execution
profiles against Node and Bun. Full and release runs save successful
compiler suites and differential shards. Add `--resume` to [reuse results
whose inputs match](docs/verification.md#incremental-verification). Release
adds performance comparisons tied to the Git revision. See
[resuming after a commit](docs/verification.md#resuming-after-a-commit)
to keep both the earlier measurements and any reusable checks.
The artifact test crosses the host and runtime process boundary.
`compiler/legacy/verify_milestone1.sh` and `compiler/legacy/verify_outer_value.sh`
provide focused code-generation checks. Check engine changes against the [exported patch](#exporting-v8-changes).

## Differential testing

Use the same pinned Node executable for full runs, listing and replay.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/check-differential.mjs
"$node_bin" compiler/check-differential.mjs --list
"$node_bin" compiler/check-differential.mjs --case arithmetic-3 --seed 42
"$node_bin" compiler/check-differential.mjs --shard 2/4
```

The [runner](compiler/differential/runner.mjs) builds each program with
the frozen and compatible profiles, verifies that their emitted JavaScript
matches and executes it in Node and Bun. A disagreement between the reference
engines fails the check separately from a Turbolight mismatch. Seeds select
arithmetic expressions and array inputs. The default seed is 73041.
`compiler/check-collections.mjs` runs just the collection pipelines.

Use `--shard I/N` for a repeatable subset, numbered from 1 through N.
The runner partitions whole programs after generation, preserving the seed,
batches and both profiles. Combine with `--list` to inspect membership.
Replay a single failure with `--case` and the same seed, omitting `--shard`.

Each batch starts a fresh module instance in every engine. Use singleton
batches for independent inputs that might deoptimize. Use a sequence to
test state retained across calls. For example, `transitions` changes the
array element representation and reads it again after fallback. The runner
checks that the entry starts native and records whether its native code
remains installed after each call. The three counts for each profile
give post-call attachments, entry exits and helper exits in that order.
A program can require a frozen-profile compiler diagnostic with `marker`.

The [recovery checks](compiler/recovery.mjs) accept `nativePrefix` for
the number of initial calls that must retain the entry or `attached`
for exact per-call booleans. Add `execution` to check the entry path
and `helpers` for ordered helper exits on each call. The multiplication
batch checks all three observations.

```js
{
  calls: ["[2,3]", '[2,"4"]', "[3,4]"],
  nativePrefix: 3,
  execution: ["native", invocation(1), "native"],
  helpers: [[], [], []],
}
```

`"native"` requires TurboFan dispatch with no entry exit. As a single
value it applies to the whole batch. `"ignition"` requires Ignition
dispatch with no entry exit. An event object requires TurboFan dispatch
and one entry exit matching every specified field. `invocation(1)` checks
the second formal even if a later effect retires the entry. Helper events
use the same field matching. The reserved `"generic"` assertion requires
explicit `dispatch=generic` evidence and no entry exit. Repeated Ignition
resumes with a retained entry cannot satisfy it.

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

## Performance checks

Use the [benchmark guide](benchmarks/optimization/README.md) for workload
selection, previous-host and previous-runner controls, measurement units
and comparison rules. Run performance tests separately from verification.
Save the previous build with [`./tl checkpoint`](docs/checkpoints.md) before editing.
The [recovery probes](benchmarks/optimization/README.md#recovery-probes)
use the pinned Node and Bun. The throughput and build comparisons also
require Go and [scriptc](benchmarks/optimization/README.md#run-the-suite).
The runtime suite uses `cc` to build its measurement helper.

```sh
tools/node-v26.15.0-linux-x64/bin/node benchmarks/optimization/recovery.mjs --rounds 7 --json /tmp/recovery.json
python3 benchmarks/optimization/run.py trees numeric arrays --rounds 1
python3 benchmarks/optimization/build_times.py --rounds 7 --json /tmp/turbolight-builds.json
python3 benchmarks/optimization/scaling.py --json /tmp/turbolight-scaling.json
```

For compiler changes, compare fresh and reused user caches over increasing source, function and
module counts. Plot medians and ranges, inspect costs per additional unit
and separate compilation from image loading. A warm build still starts a
new process. For runtime changes compare first calls, steady throughput,
image size, resident memory and allocations independently.

### Comparing calling conventions

Run `bash benchmarks/milestone1/compare_native.sh`
to compare the same emitted module in three fresh processes per engine.
First-call timing covers one million loop iterations after loading. Each
process then reports the median of seven ten-million-iteration calls. The
script checks results and a final state-dependent call across engines and verifies the native
attachment after each AOT call. Execution timings exclude startup, build and load.
The benchmark separately reports build wall time and image load time including
initialization, relocation and native installation.

Run `bash benchmarks/milestone1/compare_native.sh` with one of these options.

| Option | AOT configuration |
| --- | --- |
| `--escape-control` | Ordinary object argument with inlining disabled |
| `--escape-tagged` | Tagged scalar arguments with inlining disabled |
| `--escape` | Unboxed scalar arguments with inlining disabled |
| `--escape-inline` | Scalar arguments with normal inlining |
| `--module-unboxed` | Direct numeric arguments with inlining disabled |
| `--returns-control` | Disable unboxed returns and inlining |
| `--returns` | Two Float64 results with inlining disabled |
| `--returns-inline` | Object return with normal inlining |
| `--wide-control` | Disable unboxed calls and inlining for the wide return |
| `--wide` | Two live doubles each way after field pruning |

The options use the corresponding fixture in `benchmarks/escape`,
`benchmarks/module`, `benchmarks/returns` or `benchmarks/wide`. Node, Bun and d8 use their
normal optimization policies in every run.

### Startup code layout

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

To replace the full profile after building the control, run
`python3 scripts/profile_runtime.py --refresh --extend-qemu`. This requires
`qemu-x86_64` on PATH and Linux `perf` access to minor faults
and user CPU cycles. The script runs one iteration of the numeric fixture in
fresh processes under both profiles. It records symbols in first-seen order
from minor faults, then appends additional symbols from cycle samples.
It then traces translated blocks for both numeric profiles and frozen
inventory. Only text symbols in the unordered executable qualify.
Use `--refresh` alone for a sampling-only profile or `--extend-qemu`
alone to append missing symbols to a valid order. Sampling varies
between runs. Review the generated change, rebuild the deployment, repeat
the check and benchmark, and run differential tests before adopting it.

## Exporting V8 changes

The parent Git index excludes the entire `v8/` checkout. A parent commit
or stash cannot preserve that directory. Inspect `git -C v8 status --short`
separately. After engine edits export and review the patch, then verify
it against the pinned tree without changing the engine's working files
or real index.

```sh
./tl patch
git diff -- patches/v8.patch
```

`./tl patch` shows the source changes since the last export. It generates
a candidate in the parent checkout, applies it to a temporary index at the
pin and checks that the result matches the V8 files captured for export.
Only then does it replace `patches/v8.patch`. An unchanged export leaves
the file untouched. `./tl patch --check` runs the read-only check used by
full verification. Use `bash scripts/export_v8_patch.sh` for a first export
or after changing the pin if the old patch no longer applies. It also
checks the candidate before publishing it.

`./tl diff` compares the working engine against the patch at the parent
repository's HEAD. It keeps working after export. Pass a checkpoint name
to compare with its captured engine instead.

The exporter includes tracked changes to `BUILD.gn` and `src` and new
`src/compiler/turbolight-*.cc` and `.h` files. Export and verification
reject unsupported changes throughout the V8 repository, including new
non-ignored files. Nested dependency checkouts
have separate Git histories.

V8 pins Abseil separately in DEPS. The runtime build patches private copies of
`spinlock.cc` and `mutex.cc` under `v8/out/x64.release/runtime/`. On a pin
update, check both patches, verify that only the patched mutex code uses
the priority deadline after initialization and rerun contention and startup
tests.
