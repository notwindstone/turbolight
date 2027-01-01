# Optimization benchmarks

Each test has a TypeScript module and a Go program. Both calculate the same
result. The programs use the data structures of each language. For example,
the array test uses a `Float64Array` in TypeScript and a `[]float64` slice in Go.

The [current report](../../PERFORMANCE.md) covers the default workloads.
For earlier compilers see the [experiment index](#experiment-reports).

[Run](#run-the-suite) · [Resume and compare](#resume-and-compare) · [Build times](#application-build-times) · [Workloads](#workloads) · [Configurations](#configurations) · [Timing](#timing) · [Diagnostics](#performance-diagnostics)

## Run the suite

1. [Build the compiler and runtime](../../DEVELOPMENT.md).
2. Install Go 1.22 or later, Python 3.10 or later and a C compiler (`cc`).
3. Install scriptc. The runtime and build time drivers look for `scriptc`
   on `PATH`, then in `tools/scriptc/node_modules/.bin/`. To match the
   [engineering comparison](ENGINEERING.md), install 0.6.0 with the
   bundled npm from the repository root. For the latest published
   comparison, use the [report's setup](../../PERFORMANCE.md#reproduction)
   with scriptc 0.6.1 and separate Node.js and Bun installations.

```sh
PATH="$PWD/tools/node-v26.15.0-linux-x64/bin:$PATH" npm install --prefix tools/scriptc scriptc@0.6.0
```

Run the tree example once before recording measurements on a new
installation. The first build can write `runtime-pack.verified.json`
inside scriptc's package directory. Doing this during a recorded run
triggers the driver's input change check. The following command runs
without a checkpoint. It compiles the TypeScript
with Turbolight and scriptc, runs the emitted JavaScript in Node.js and Bun,
and builds the equivalent Go program. All five must agree on every result.

```sh
python3 benchmarks/optimization/run.py trees --rounds 1
```

To run the full suite or select several workloads, use either command below.

```sh
python3 benchmarks/optimization/run.py --json /tmp/turbolight.json
python3 benchmarks/optimization/run.py wide nested paths --rounds 1
```

The first command runs all 16 default workloads and saves results after
each complete test. The second checks the three stages of dead-field
elimination in one round.
By default the runner uses the Node.js and Bun executables in `tools/`.
It builds each program under one temporary directory. If `/tmp` is
small, point `TMPDIR` at a writable filesystem with space for all builds.

The runner records the scriptc version in the JSON file. If scriptc reports
`SC1090` (unsupported operation), the runner prints the diagnostic and
records it under `skipped.scriptc` for that workload. A missing compiler,
other build failures and mismatched results stop the run.

### Linked layouts

```sh
python3 benchmarks/optimization/run.py chain-single chain-direct chain-barrel --linked --json /tmp/linked.json
```

The three numeric chains use their checked-in source files. `--linked`
adds eight more workloads in three layouts. The runner moves the helper
definitions preceding `export function run(` into a separate module for
direct imports and inserts one star re-export for the barrel variant.
The generated layouts share one Go implementation per workload. The
runner compares JavaScript files across configurations, checks installed
inlinee counts and validates results against each engine. Pass
`--previous-host /path/to/tlcompile` to include a compatible earlier host.
The previous host's inlinee count is recorded independently.

## Resume and compare

The runtime, build, scaling, recovery, checker and phase profiling drivers accept
`--resume --json PATH`. A missing file starts a new run. Repeat the
same command after an interruption.

```sh
python3 benchmarks/optimization/run.py trees inventory --rounds 3 \
  --resume --json build-results/runtime.json
python3 benchmarks/optimization/build_times.py --rounds 3 \
  --resume --json build-results/builds.json
python3 benchmarks/optimization/scaling.py --cases single chain --rounds 3 \
  --resume --json build-results/scaling.json
```

The drivers create the output directory and replace the JSON atomically.
They save only complete, validated measurements.

- `run.py` saves each workload or tree depth after all engines, rounds,
  allocation probes and any requested perf runs.
- `build_times.py` saves each compiler's cold and warm tree builds together
  and all tools for one helper count together.
- `scaling.py` saves a size in one round after both cold and warm builds,
  all loads and all requested versions. A partial comparison reruns in
  the original order.
- `recovery_suite.py` saves a probe after both execution profiles pass.
- [`checker.py`](CHECKER.md) saves each strict checker outcome, including TS2563.
- `profile_build.py` saves one complete build after checking the diagnostics,
  native execution and both JavaScript engines.

Resume checks the JSON checksum, options, workload order, tool versions,
CPU affinity and hashes of the inputs used by the driver. These include
benchmark and fixture sources, the frontend, installed dependencies,
binaries and runtime data where applicable.
It also compares environment settings that affect generated code,
caching or execution, including `NODE_COMPILE_CACHE`, `GOAMD64`,
`CGO_ENABLED` and `GOGC`. The JSON stores a digest of these settings.
A mismatch or unreadable checkpoint leaves the existing results intact.
Use a fresh path to change the experiment. Omitting `--resume` starts over.

Runtime, build, scaling, recovery and phase profile results also record
the parent Git revision. A commit can therefore cause `changed versions`
even when all executable hashes match. Choose a new `--json` path to
preserve the old measurements. For example, use
`--json "build-results/$(git rev-parse --short HEAD)/runtime.json"`.
For a combined release run, see [resuming after a commit](../../docs/verification.md#resuming-after-a-commit).
The standalone [checker probe](CHECKER.md) tracks the checker, libraries,
probe code and settings independently of the parent revision.

Choose a separate output name for each experiment. For example,
`build-results/check.json` also uses `check.md` and, for scaling,
`check.svg`. The drivers protect measured inputs, unrelated files and
edited reports. An older report without a generated marker needs a new
output name. A fresh run removes the prior generated reports when it
saves the first result. Completing the run writes the reports again.
Repeating a completed command with `--resume` regenerates missing reports.

With a [checkpoint](../../docs/checkpoints.md), run
`./tl benchmark runtime trees inventory --against previous --resume` or
`./tl benchmark scaling --against previous --resume`. The dispatcher
resolves the saved files and writes reports under `build-measurements/`
by default. Supply explicit paths to `run.py` or `scaling.py` for a
manually saved release.

```sh
python3 benchmarks/optimization/run.py trees inventory --rounds 5 \
  --previous-driver /path/to/saved/compiler/compile.mjs \
  --previous-host /path/to/saved/tlcompile \
  --previous-runner /path/to/saved/dist/tlrun \
  --resume --json build-results/comparison.json
```

For compatible releases, `run.py` includes the saved frontend, host and
runner together (`saved`), the saved host alone (`previous`) and the saved
runner alone (`old-runner`). The report compares each control with
`default`. `scaling.py` compares the two complete configurations directly.
Use the latter for repeated build timings. Runtime rounds reuse each
image, so build time, compiler peak RSS and image bytes are single
observations in the runtime summary.

Both drivers compare the executable, two snapshots and ICU data by
SHA-256. If all four match, they run both builds' images on the current
runner path. This controls for [different resident pages in identical
copies](RESIDENCY.md). The JSON records the paths and selection in
`versions.runners`. Pass `--separate-runners` with a saved build to test
the two copies explicitly. Different runtime files always use their own
paths. The `old-runner` control always runs the current image on the saved
path. If the files match, a signal on that control is labeled **Copy**.

The report shows medians, observed ranges and percentage changes.
Throughput in calls per second uses the reciprocal of each process's
steady call time. **Review** identifies a worsening of at least 5% with
disjoint observed ranges and at least three rounds and samples per side.
Treat it as a reason to repeat the experiment on an idle machine.
**Larger** identifies an image size increase when every new image is
larger than every matching baseline image. Neither signal fails the run.

### Repeating flagged comparisons

Add `--recheck` to a runtime or scaling comparison with at least three
rounds and a JSON output. You can also add it when resuming a completed
run. Keep the original measurement options and checkpoint.

```sh
./tl benchmark scaling --against baseline --cases chain star --rounds 3 \
  --json build-results/graphs.json --resume --recheck
./tl benchmark runtime numeric trees --against baseline --rounds 3 \
  --json build-results/runtime.json --resume --recheck
```

Only workloads with **Review** signals receive seven fresh rounds. A
single flagged size or tree depth repeats independently, keeping fixed
source sizes intact. The drivers rebuild and validate the same controls.
The first run retains its own samples, plot and any perf output. The JSON
stores additional observations under `recheck` and the Markdown report
shows which original signals recurred. A later `--resume` continues any
saved recheck. A repeated signal can still reflect systematic bias such
as a runner path difference.

The scaling comparison reports cold and warm compiler CPU time alongside
wall time. The runtime JSON records CPU time and involuntary context
switches for the timed batch and one-call process. Both drivers report
runner minor faults. These Linux `wait4` counters help diagnose variation
and never trigger a recheck themselves. CPU time includes user and kernel
work across threads and waited-for children, so it can exceed wall time.

## Application build times

With the same tools installed, run the [compilation benchmark](build_times.py)
separately from the runtime suite.

```sh
python3 benchmarks/optimization/build_times.py --rounds 7 --json /tmp/turbolight-builds.json
```

Each round builds the tree application twice per compiler, first with
fresh user caches and then with the same caches and the output removed.
Both build drivers give each cold and warm pair a fresh home directory
and cache paths. If Node's compile cache is enabled, each pair uses its
own directory for that cache too.

The [scaling experiment](COMPARISON.md#how-build-time-changes-with-module-size)
builds generated modules with 1, 32, 128 and 512 helpers. Turbolight and
scriptc share the TypeScript source. Go uses equivalent functions. Each
build starts with fresh user caches. Add `--scaling-only` to skip the tree
builds. For a short check, use `--scaling-only --helpers 1,4 --rounds 1`.

The script validates every artifact outside the timed interval. The JSON
groups individual timings in milliseconds by compiler under `trees_ms`
and `scaling_ms`. For example, `scaling_ms["Go"]["128"]` contains all
Go build times for 128 helpers.

### Binding and image loading

[scaling.py](scaling.py) measures cold and warm builds, then reads
`load_us` from fresh runner processes. Run it on an idle machine.
To compare two complete versions, retain the baseline frontend directory
with its dependencies and the matching host and deployment files.

```sh
python3 benchmarks/optimization/scaling.py \
  --previous-driver /path/to/saved/compiler/compile.mjs \
  --previous-host /path/to/saved/tlcompile \
  --previous-runner /path/to/saved/dist/tlrun \
  --rounds 3 --loads 3 --helpers 0,32,128,512,1024 \
  --modules 16,64,128 --padding 0,16,64 --fixed-helpers 256 \
  --json /tmp/scaling.json
```

Omit all three previous paths to measure the current build alone. Omit
only `--previous-driver` to compare hosts with the same frontend.
The script checks the emitted JavaScript across builds, runs it in Node
and Bun, and checks each image result. A separate `--diagnostics` pass
counts binding events for both compilers. Saved builds without structured
diagnostics use `--explain` for compatibility. Their local binding counts
are unavailable because the host prints binding lines only for linked
graphs. All runs disable inlining so the set of
direct edges is known. The timed builds allow parallel emission. Diagnostics
measure a single isolate's binding work. They exclude duplicate parsing,
linking and binding in worker isolates.

| Case | Variable | Held constant |
| --- | --- | --- |
| `single` | Helpers and calls in one growing entry | Work per helper |
| `updates` (opt-in) | Compound updates to a parameter, set with `--helpers` | One native entry, one initializer |
| `callbacks` | Wrappers calling a shared exported callback | One export index per linked script with callback hints |
| `layouts` (opt-in) | Readers of one field | Two possible field offsets, one declared type |
| `exports` | Number of native helpers selected | Source with the largest requested helper count and a constant entry |
| `chain`, `star` | Number of modules | One export per module and one edge per additional module |
| `padding` | Trailing comment length in KiB | Native selection and function bodies |

Use `--cases chain star` to select a subset. Use `--cases layouts` with
`--helpers` to vary the number of readers. The driver checks both field
orders on every reader in the current frontend IR. The JSON includes individual
observations, peaks, medians, ranges, cost per unit and marginal costs.
The adjacent SVG plots the times. See the [review measurements](SCALING.md)
for timing boundaries and interpretation.

### Compiler phase profile

[Read the results](ENGINEERING.md) or use [profile_build.py](profile_build.py) to reproduce the
[growing caller experiment](SCALING.md#marginal-work) using structured
compiler diagnostics. Run `./tl profile --resume` separately from the
timing benchmarks, or set the output path and call counts explicitly.

```sh
python3 benchmarks/optimization/profile_build.py --helpers 128,512,1024 \
  --rounds 3 --resume --json build-results/caller.json
```

The largest call count fixes the number of helper declarations and native
exports throughout the sweep. At each size the entry either calls one
helper repeatedly or uses a different target on each line. Equal-width
function names keep source size constant across the two variants.
Each fresh build requests every helper with inlining disabled. The driver
checks the selected exports, native body count, initializer and entry
execution, and matching results in Turbolight, Node and Bun.

The JSON retains each build's phase timings, checker query counts, server
timings, image size and JavaScript digest. The Markdown summary reports
medians and observed ranges. Query calls can process many items in one
batch. The TypeScript request count also includes other API operations.
Timings nest within larger phases. For example, checking and batched
queries contribute to frontend time. Total wall time includes process
startup and diagnostic output, so use [scaling.py](scaling.py) for
uninstrumented build comparisons.

## Workloads

| TypeScript | Go | What the test measures |
| --- | --- | --- |
| [chain-single](../chain-single/fixture.ts) | [Go](../chain-single/fixture.go) | Square two numbers and add the results using helpers in the entry module. |
| [chain-direct](../chain-direct/fixture.ts) | [Go](../chain-single/fixture.go) | Run the same chain across three modules with direct imports. |
| [chain-barrel](../chain-barrel/fixture.ts) | [Go](../chain-single/fixture.go) | Add an aliased re-export to the direct import chain. |
| [numeric](../numeric/fixture.ts) | [Go](../numeric/fixture.go) | A loop updates one number. This test provides a baseline for object tests. |
| [escape](../escape/fixture.ts) | [Go](../escape/fixture.go) | A helper reads both fields of an object. |
| [returns](../returns/fixture.ts) | [Go](../returns/fixture.go) | A helper returns two numbers in one object. |
| [wide](../wide/fixture.ts) | [Go](../wide/fixture.go) | The caller reads two of nine result fields. |
| [nested](../nested/fixture.ts) | [Go](../nested/fixture.go) | The caller reads two fields of a nested result. |
| [paths](../paths/fixture.ts) | [Go](../paths/fixture.go) | A separate helper reads two fields of a nested result. |
| [composition](../composition/fixture.ts) | [Go](../composition/fixture.go) | Three functions create, change and read a nested value. |
| [mutation](../mutation/fixture.ts) | [Go](../mutation/fixture.go) | A helper changes a nested field. The caller reads the field through an alias. |
| [publication](../publication/fixture.ts) | [Go](../publication/fixture.go) | Two calls can save the same object. Most iterations skip both calls. |
| [arrays](../arrays/fixture.ts) | [Go](../arrays/fixture.go) | The program fills an array and calculates a weighted sum. |
| [trees](../trees/fixture.ts) | [Go](../trees/fixture.go) | The program builds a binary tree and sums its values. |
| [maps](../maps/fixture.ts) | [Go](../maps/fixture.go) | The program inserts integer keys and reads them in reverse order. Go reserves space for the keys. |
| [matrix](../matrix/fixture.ts) | [Go](../matrix/fixture.go) | The program multiplies two square matrices and sums the result. |

### Inventory

Run `python3 benchmarks/optimization/run.py inventory --rounds 5` for an
additional mixed workload. The [entry](../inventory/fixture.ts) dispatches
orders for 1,024 items through [order handling](../inventory/orders.ts)
and [pricing](../inventory/pricing.ts). A deterministic sequence mixes
sales, refunds, restocking, insufficient stock and rare damage reports.
Net revenue in cents plus a weighted sum of final stock checks both billing
and inventory updates. [Go](../inventory/fixture.go) uses the same stream.
The first call processes 32,768 requests, steady calls process 262,144,
and the allocation probe uses 1,024. The default suite remains at 16 workloads.

## Configurations

| Label | Configuration |
| --- | --- |
| ordinary | Turbolight with `--no-inline --no-scalar-calls` |
| private | Turbolight with `--no-inline`. Helpers can receive separate field values. |
| default | Turbolight with its usual optimizations, including inlining |
| plain | `--compare-layout` runs the default image with the unordered deployment executable. |
| old-runner | `--previous-runner PATH` runs the same default image with a saved compatible `tlrun`. |
| previous | `--previous-host PATH` adds a saved `tlcompile` with default options. |
| saved | `--previous-driver PATH` with the previous host and runner adds a full saved release. |
| managed-buffers | Added by `--private-buffers`: compile with `--no-private-buffers` to compare with the enabled default in the same run. |
| zeroed-buffers | Also added by `--private-buffers`: use `--keep-buffer-zeroing` to isolate the benefit of omitting initialization. |
| Go | Standard `go build` |
| Go-noinline | `go build -gcflags=-l` disables inlining in the test package. |
| scriptc | Builds [driver.ts](driver.ts) and the original TypeScript fixture as a native executable with default release settings. |
| Node, Bun | Both engines execute the JavaScript from the ordinary build. |

For a host-only comparison, save the previous `tlcompile` alongside its
`icudtl.dat`, `snapshot_blob.bin` and `snapshot_frozen.bin` before rebuilding.
Pass the saved executable to `--previous-host`. Both versions use the current
frontend and runtime, so use compatible builds. The JSON records SHA-256
digests for both executables. For a known host and workload, the runner
checks the prior build against the independent `SAVED_INLINE_COUNTS`
table in [run.py](run.py). Each sample records `inlinees` and
`expected_inlinees`. A null expectation means the count was observed
without an independent baseline.

The publication test also measures [Go-explicit](../publication/explicit/fixture.go).
This version creates a point only when a call can save it.
Use this control to measure the effect of an explicit change to the algorithm.

Each Turbolight build must preserve the original JavaScript functions.
The compiler can add private functions. The runner checks private call
diagnostics, inlinee counts, initializer and entry attachment, unchanged
entry bytecode and the absence of an entry feedback vector. It rejects
any reported deoptimization during a throughput sample. An entry or
helper can resume in Ignition while the entry still reports `native=1`.

### Recovery probes

Use `./tl benchmark recovery --rounds 7 --resume` to run the
[recovery probes](recovery.mjs) with the pinned Node executable. The
[driver](recovery_suite.py) saves completed profile pairs and writes
a Markdown summary. To collect all probes in a single Node invocation,
use the command below.
The driver needs a C compiler for the process measurement helper.

```sh
tools/node-v26.15.0-linux-x64/bin/node benchmarks/optimization/recovery.mjs \
  --rounds 7 --json /tmp/recovery.json
```

Each profile builds a multiplication, a 1,000-iteration loop and a call to
a separate multiplication helper. Node and Bun check the emitted JavaScript.
For each input sequence the driver checks the entry tier, attachment and
ordered helper exits on a fresh instance with `--trace`. It then runs the same
image and inputs with `--timing` on a fresh instance per round. Deoptimization
logging would otherwise inflate the measured cost of each miss. The driver
reads stderr from a temporary file after exit because [draining a pipe
affected short calls](OBSERVABILITY.md#returning-to-numeric-inputs).

The sequences cover numeric hits, a hit and an isolated string miss followed
by 1,024 hits, alternating inputs, sustained misses and 64 consecutive misses
followed by 1,024 hits. Multiplication also alternates the failing formal
on every call. The loop repeats the string argument after a burst but
uses zero iterations, so it never consumes that argument. The trace checks
which input failed and requires native execution when the operand is unused.
Steady times exclude the first 64 calls. The driver
also reports the first hit after the burst separately. Times are in
nanoseconds except for image loading (µs) and a separate one-call process
(ms). The JSON includes each round, entry and helper exit counts from
the trace, image bytes, peak RSS and hashes of the host and runner.

### Comparing runtime revisions

Before changing the runtime, copy the entire `runtime/dist` directory
to a fresh location. Build the new runtime and pass the saved executable
to the runner. Both versions must accept the same application image.
Only `--previous-runner` can use legacy traces without dispatch summaries.
Those samples still require native attachment and no reported exits. They
cannot independently establish the starting tier. The JSON records binary
hashes and each timed process's
`isolate_context_us`. This interval covers creation of the isolate and
context. The separate `startup_ms` includes the whole one-call process.

```sh
saved=$(mktemp -d)
cp -r v8/out/x64.release/runtime/dist "$saved/"
# Apply the runtime changes and rebuild.
python3 scripts/build.py
python3 benchmarks/optimization/run.py trees arrays maps matrix numeric \
  --previous-runner "$saved/dist/tlrun" --rounds 7 --json /tmp/runtime.json
```

### Comparing runtime layouts

Build both executables from the same checkout before comparing them.
The [startup order](../../docs/runtime.md#startup-code-layout) applies only
to the default runner. Both processes load the same `default/app.tli`.
The JSON includes the SHA-256 digest of each executable, the peak RSS
of the separate one-call process (`startup_peak_kib`) and the peak RSS
of the timed batch (`peak_kib`). Compare runs on the same filesystem with
both executables warmed. File caching can affect how many pages become resident.

```sh
python3 scripts/build.py tlcompile tlrun tlrun-plain
python3 benchmarks/optimization/run.py trees arrays maps matrix array-copy numeric \
  --compare-layout --rounds 7 --json /tmp/layout.json
```

## Timing

Each round starts a new process for each configuration. The runner changes
the order between rounds. Only one test process runs at a time.

| Test | Unit | First call | Later calls | Extra warm-up calls | Allocation probe |
| --- | --- | ---: | ---: | ---: | ---: |
| Additional linked layouts | Iterations | 100,000 | 1,000,000 | 24 | 1,000 |
| Numeric chains, numeric and object tests | Iterations | 1,000,000 | 10,000,000 | 2 | 1,000 |
| arrays | Elements | 32,768 | 262,144 | 24 | 1,000 |
| trees | Depth | 10 | 14 | 24 | 8 |
| maps | Entries | 4,096 | 32,768 | 24 | 256 |
| matrix | Side length | 24 | 64 | 24 | 8 |

Each process measures the first call separately. It then uses the larger
input for the warm-up calls and seven more calls. Only the last seven
times contribute to the median. The suite reports the median of these
medians across three processes by default. The runner does not check the JIT tier.

Each process also checks three small inputs with different values of
`delta`. All configurations must return identical numeric results for
each input, including the warm-up calls. The JSON file includes the
individual times and results.

## Performance diagnostics

For the default workloads followed by the diagnostic comparisons, run
these commands **sequentially**.

```sh
python3 benchmarks/optimization/run.py --rounds 7 --json /tmp/baseline.json
python3 benchmarks/optimization/run.py arrays matrix --diagnostics --d8 --rounds 7 --json /tmp/kernels.json
```

`--diagnostics` adds the kernels and depth sweep to any **explicitly named**
fixtures. With no names it runs just the diagnostics. Each name also works
on its own. The same selection rule applies to `--linked`.
`--d8` includes the shell built from the V8 checkout, running the same
emitted module and call sequence as Node and Bun. This is a warmed JIT
control, not a guarantee of any particular tier or identical build flags.
The JSON records checkout revisions (not binary provenance), engine versions,
CPU, OS, and the interquartile range of process medians for multiple rounds.

| Workload | What changes relative to the end-to-end tests |
| --- | --- |
| `array-alloc` | Publish a fresh zeroed array and read its length and last element. No bulk writes. |
| `array-touch` | Also write one double every 4 KiB to include first-write costs. |
| `array-reuse` | Run both `arrays` loops on the same preallocated buffer. |
| `array-reuse-zero` | Explicitly zero the active prefix of the reused buffer before overwriting it. |
| `array-mirror` | Fill a fresh array, then multiply opposite ends in an ordered reduction. |
| `array-private-reverse` | Fill every element from the last to the first, then sum in ascending order. |
| `array-private-partial` | Write even indices only, then read all elements, including the initially zero gaps. |
| `array-private-f32` | Round products through a fresh Float32 view before summing in double precision. |
| `array-private-i16` | Narrow indices to signed 16-bit integers and widen for a scaled sum. |
| `array-private-pair` | Resolve both constructors first, then fill and reduce distinct Float32 and Float64 buffers. |
| `array-private-publish` | Publish the scalar reduction to a module binding after the temporary view dies. |
| `array-private-update` | Fill a private Float64 buffer, evaluate a quadratic in place and sum in order. |
| `array-fill`, `array-copy`, `array-scale`, `array-add` | Write one output stream from the index, one input, one scaled input, or two inputs. |
| `array-f32`, `array-mixed`, `array-clamp` | Scale Float32 into Float32, Int16 into Uint32, or Uint16 into Uint8Clamped, respectively. |
| `array-sum`, `array-dot` | Ordered reduction of one input or the products of two inputs. |
| `array-stride` | Sum every eighth element over the same span, **one eighth** as many loads. |
| `array-interleave` | Sum adjacent pairs from a double-length input into one output stream. |
| `array-backward` | Fill the output from `n - 1` to zero using a runtime start. |
| `array-rows` | Fill 16,384 short rows at a runtime width to measure repeated inner-loop setup. |
| `matrix-kernel` | Accumulate into an existing matrix using flat indexing in both languages. |
| `trees-depth` | Separate processes at depths 8, 10, 11, 14, 15, 16, 17 and 18. |

Array and matrix sizes match `arrays` and `matrix` except for `array-rows`,
whose widths are 4 (first), 16 (steady) and 8 (probe). Module initialization
allocates the reusable buffers and fills input streams outside the call
timer. The first call can still fault in output pages. Store-only loops
return an element, then a separate `run(0, 0)` after the measured calls
checks the full output sum across engines. It is not part of the median.
The matrix kernel uses integral inputs and retains the accumulated output
across calls, including the first smaller multiply. Unlike `matrix`, Go
does not reslice rows here. Several kernels ignore `delta` by design.

Use the fresh and reused two-loop workloads together. `array-alloc` alone
does not include first writes. Subtracting medians cannot isolate allocator
time: page faults, GC, cache state and generated code also change. JITs can
specialize module constants after initialization, unlike AOT compilation.
These are not measurements of kernels accepting arbitrary views as arguments.

The depth sweep uses the selected depth for first call, warm-up, measured
calls and allocation probe. It adds `no-unboxed` (`--no-unboxed-calls`)
to compare with default while keeping inlining enabled. An attached native
entry does not prove a private call succeeded. The JSON `regions` list
records trace reports in order for calls that entered private record groups
or lacked a mapping. `region_reserved` is virtual capacity, `peak_bytes`
excludes the null prefix, and `resident_bytes` samples pages after trimming
with `mincore` (-1 if unavailable). These are not managed allocations or
an OS commitment guarantee. `success`, `full`, `budget`, `stack` and
`invalid` count outcomes per public call. The timer includes trimming and excludes sampling.

### Inspecting code and hardware counters

```sh
tools/node-v26.15.0-linux-x64/bin/node compiler/compile.mjs \
  --host "$PWD/benchmarks/optimization/print-code.sh" \
  benchmarks/matrix/fixture.ts --module run '[]' /tmp/matrix-code > /tmp/matrix.asm
python3 benchmarks/optimization/run.py arrays array-reuse matrix matrix-kernel \
  --rounds 1 --perf /tmp/kernel-counters
```

Use fresh output directories. The wrapper enables the disassembler only
for native emission, not for the runtime-compatible bytecode cache.
`--perf` requires Linux perf access. It replays the timed batch separately
for default and Go and saves CSV counters. These include startup, warm-up,
validation, tracing, GC and shutdown. They are **not** per-loop counts.

## Other measurements

- **Startup** includes process creation, program load, `run(1, 0.25)`,
  output and process exit. This measurement uses a separate process.
- **Peak RSS** measures the maximum resident memory of the process that
  runs the timed calls. It includes the runtime and warm-up calls.
- **Minor faults** are whole-process `ru_minflt`. Each JSON sample also
  records `startup_minor_faults` from its separate one-call process. Neither
  is an allocation count or a direct measurement of external bytes.
- **Build time** measures one compiler invocation per configuration.
  The Go build can use its existing cache. The test excludes the cost
  to build Turbolight itself.
- **Package size** includes the Turbolight runtime directory and image,
  the Go or scriptc executable, or the JavaScript engine, module and driver.
  It excludes shared system libraries.
- **Allocations** use a separate process and one call. Go reports the
  changes in `Mallocs` and `TotalAlloc`. Turbolight reports bytes in the
  young generation. A collection or allocation area change can make this
  value unknown. The counter excludes external storage such as array buffers.
  Do not compare it directly with the Go byte count. `young_samples` records
  the same counter for every timed-process call, with `null` for unknown.
- **ArrayBuffer accounting** is separate from the young-generation probe.
  `array_buffer_samples` contains one `[before, after]` pair in bytes per
  timed-process call when the runner supports it. `tlrun --trace` samples
  V8's ArrayBuffer sweeper outside the timer. The difference measures net change.
  Reclamation can offset growth and unreachable buffers can remain in the
  count until swept. Use other metrics for total allocation or residency.

## Experiment reports

Each report records measurements on its own compiler, inputs and controls.
Compare variants within a report. A historical reference to “M2” in linked
module work means cross-module optimization. In recovery experiments it
means private-call alternatives.

| Report | What changed or was measured |
| --- | --- |
| [Cold builds and native memory](COLD_BUILDS.md) | End-to-end latency, scaling, runner RSS and execution speed against `11ccbe7` |
| [Strict TypeScript checking](CHECKER.md) | Compound assignment costs and the TS2563 boundary |
| [Runner residency and repeated comparisons](RESIDENCY.md) | File-backed pages, anonymous memory and the effect of sharing a runner path |
| [Strict checker implementation](CHECKER_FLOW.md) | The optional assignment summary, compatibility checks and TS2563 boundary |
| [Native host scaling](NATIVE_BUILD.md) | Repeated export scans and batch-scoped frozen references |
| [Compiler scaling and development workflow](ENGINEERING.md) | TypeScript queries, strict checking, callback lookup and repeated build comparisons |
| [Binding and image loading](SCALING.md) | Shared bytecode facts, source checks and runner startup layout |
| [Recovery tracing and timing](OBSERVABILITY.md) | Entry and helper exits, numeric recovery after a burst, timing interference and runtime controls |
| [Invocation-only deoptimization](INVOCATION.md) | Guard provenance, isolated and sustained misses, re-entry and image overhead |
| [Private call alternatives](REGIONS.md) | Captured targets, closed groups, guard sharing and the expansion budget |
| [Local recovery](RECOVERY.md) | Addition and comparison misses, build scaling to 1,024 helpers |
| [Focused probes](PROBES.md) | Assertions, literal unions, tuple allocation, key counts and first-touch costs |
| [Shared numeric analysis](SHARED.md) | Common scalar transfer, callbacks, private calls and loop proofs |
| [Private calls from bytecode](BYTECODE.md) | Moving executable decisions out of the frontend |
| [Linked calls and earlier experiments](RESULTS.md) | Module layouts, runtime startup, SIMD, private storage, range checks and recursive capacity |
| [December 16–17 comparison](COMPARISON.md) | Earlier 13-workload comparison including scriptc, 34 diagnostics and frontend builds |
| [December 15 baseline](BASELINE.md) | Initial array and matrix diagnostics, capacity sweep and instruction counts |
