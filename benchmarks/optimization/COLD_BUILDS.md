# Cold builds and native memory

[Benchmark guide](README.md) · [Native host](NATIVE_BUILD.md) · [Checker](CHECKER_FLOW.md) · [Runner residency](RESIDENCY.md)

Cold builds were **1.52–2.61× faster** on growing helper sets, callbacks
and import graphs. A single function with 1,999 compound writes built
**6.49× faster**. Four functions with 1,999 increments each reached
**15.71×**. The 10× target remains open for ordinary programs. No
application cache or incremental compilation was used.

One-call peak RSS fell **29.4%** across 16 workloads. We found no
consistent steady-state slowdown. The generated applications retain the
existing optimizations, deoptimization paths and strict checking.

## What changed

- The CLI runs a [packaged Node driver](../../DEVELOPMENT.md#tools-and-frontend).
  Each launch verifies its inputs and falls back to the TypeScript sources
  if needed. Every application starts a new compiler and a new checker.
- The [frontend](../../docs/frontend.md#program-identity) checks project code
  strictly. It validates the pinned library files, checks that modules
  cannot augment them and loads browser declarations on demand. It batches
  queries across modules and reuses the decoded JS tree for site binding.
- The optional [checker patch](CHECKER_FLOW.md) summarizes consecutive
  identifier assignments within a flow graph. It preserves the TS2563
  limit. The stock executable remains the default on a fresh installation.
- The host skips unused profiler calibration, reuses verified bindings
  for serialization and holds frozen intrinsic references per batch.
  [Parallel emission](../../docs/frontend.md#parallel-native-emission)
  splits large unevaluated programs across at most four V8 isolates.
  Each isolate still parses and links the input. The scheduler trades
  extra CPU and memory for wall time. Use `--jobs 1` for serial emission.
- A [new function order](RESIDENCY.md#startup-block-coverage) places
  short startup routines together. The runner loads fewer executable
  pages. It uses the same snapshots and GC.

## Cold and warm builds

The control is `11ccbe7`. The revised build is `5cec2ec` with the packaged
driver and optional checker. We used the same Linux x64 guest with four CPUs
on a Ryzen 9 5950X, V8 `085d36ab1dac`, Node 26.15.0 and Bun 1.4.5.
Times are medians in milliseconds [minimum–maximum] over three rounds.
Each pair uses a fresh home directory and user caches for the cold build,
then a new process and output directory for the warm build. OS file
caches can be warm in either case. The build timer includes launching
Node, checking, emitting JS, both V8 processes and packaging the image.

[Scaling](scaling.py) disables inlining to control the native body count.
It rotates process order, checks emitted JS and results against Node and
Bun, and times two fresh runner processes per build. The separate
diagnostic build runs serially. Its work counters cannot quantify work
duplicated by the parallel isolates.

| Case | Count | Cold before | Cold after | Speedup | Warm before | Warm after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| single | 32 | 552 [488–590] | 212 [190–227] | 2.61× | 512 [488–589] | 224 [196–236] |
| single | 256 | 670 [639–806] | 361 [357–430] | 1.85× | 681 [627–806] | 367 [339–449] |
| single | 1,024 | 1,662 [1,577–1,723] | 857 [842–987] | 1.94× | 1,797 [1,589–2,060] | 854 [846–954] |
| callbacks | 32 | 492 [481–627] | 202 [200–234] | 2.44× | 504 [456–531] | 230 [204–246] |
| callbacks | 256 | 731 [651–732] | 394 [358–411] | 1.86× | 780 [704–788] | 374 [360–428] |
| callbacks | 1,024 | 1,296 [1,263–1,473] | 850 [754–892] | 1.52× | 1,243 [1,203–1,562] | 733 [695–793] |
| chain | 16 | 524 [509–553] | 240 [230–247] | 2.18× | 494 [488–521] | 238 [217–241] |
| chain | 64 | 715 [660–722] | 391 [382–400] | 1.83× | 715 [669–817] | 364 [351–420] |
| chain | 256 | 1,375 [1,373–1,550] | 762 [730–855] | 1.80× | 1,366 [1,336–1,510] | 772 [771–862] |
| star | 16 | 549 [530–550] | 222 [215–254] | 2.47× | 532 [519–557] | 228 [217–242] |
| star | 64 | 758 [735–823] | 378 [368–387] | 2.01× | 743 [730–907] | 387 [349–495] |
| star | 256 | 1,404 [1,197–1,614] | 796 [787–848] | 1.76× | 1,275 [1,245–1,472] | 836 [712–860] |
| updates | 128 | 456 [441–520] | 188 [171–217] | 2.43× | 483 [449–673] | 191 [169–253] |
| updates | 1,024 | 953 [790–992] | 334 [266–368] | 2.85× | 876 [788–1,085] | 327 [284–367] |
| updates | 1,999 | 2,589 [2,469–2,646] | 399 [374–494] | 6.49× | 2,628 [2,558–2,678] | 402 [399–520] |

![Cold and warm builds and loading for arithmetic helpers, callbacks, chains and stars](../../docs/cold-scaling.svg)

![One entry with increasing numbers of compound assignments](../../docs/update-scaling.svg)

The two intervals for arithmetic helpers cost 0.53 then 1.29 ms per
additional helper on the baseline, and 0.67 then 0.65 ms on the new
compiler. The first interval got steeper. The cost of the last 768
helpers halved. Warm marginal costs went from 0.75 then 1.45 to 0.64
then 0.64 ms. The table shows the cold slopes and the total cold time
divided by the largest count. The latter includes startup.

| Workload | Earlier interval before → after | Later interval before → after | At largest size before → after |
| --- | ---: | ---: | ---: |
| Arithmetic, ms/helper | 0.53 → 0.67 | 1.29 → 0.65 | 1.62 → 0.84 |
| Callbacks, ms/wrapper | 1.07 → 0.86 | 0.74 → 0.59 | 1.27 → 0.83 |
| Chain, ms/module | 3.98 → 3.14 | 3.43 → 1.93 | 5.37 → 2.98 |
| Star, ms/module | 4.36 → 3.24 | 3.36 → 2.18 | 5.48 → 3.11 |
| Compound writes, ms/write | 0.55 → 0.16 | 1.68 → 0.07 | 1.30 → 0.20 |

These are slopes between measured medians. Three points do not establish
an asymptotic bound. Parallel emission starts between points on some
curves. The update case always emits two bodies including the initializer.
At 1,999 updates the optional checker matters most. Both checkers still
reject 2,000 with TS2563.

Compiler and runner peaks are separate Linux `wait4` readings. The
compiler peak is the largest per-process high-water mark. Simultaneous
processes can use more memory in total. On 1,024 arithmetic helpers the
compiler peak fell from 155,954 to 135,032 KiB. The runner went from
16,586 to 13,180 KiB. Median load time fell
from 11.30 to 9.30 ms on that image but rose from 4.90 to 5.84 ms on
the 256-module star. Both pairs had overlapping load ranges. Every
scaling point kept its median image size.

### Stressing the checker across functions

We varied the form of a numeric update to see how the speedup depends
on the operation. Each module defines four exported helpers, each
just below the checker's original diagnostic boundary for compound
writes. All five exports, including the entry, were selected. These
cold builds used the default optimizer over six rounds. We reversed the
compiler order for each pair in the second set of three rounds. Every
image and both JS engines returned 7,998 for `[2,1]` with matching JS
between compilers. The three forms agree on these numeric inputs.

| Repeated statement | Before, ms | After, ms | Speedup |
| --- | ---: | ---: | ---: |
| `x = x + y` | 1,510 [1,473–1,641] | 963 [850–1,158] | 1.57× |
| `x += y` | 8,764 [8,585–9,849] | 985 [844–1,233] | 8.90× |
| `x++` | 7,894 [7,385–10,022] | 502 [478–656] | 15.71× |

The speedup over 10× depends on a pathological control-flow cost in
the old checker. The ordinary assignment avoids that cost even on
the original build. Increments also need fewer operand queries.

We rebuilt the increment fixture on CPU 1 using the generator below.
Both versions produced identical JS, maps and IR and 158,567-byte
images. Alternating 21 pairs of fresh processes, with a first call,
24 warmups and 128 measured calls in each, yielded median steady times
of 5.76 [5.63–6.52] µs before and 5.75 [5.66–6.58] µs after.

To regenerate each input, substitute one statement with its trailing
semicolon for `step` and run `./tl compile fixture.ts --module run '[]' build-test`
with a fresh output path.

```python
from pathlib import Path

step = "x++;"
helpers = "".join(
    f"export function f{i}(x: number, y: number) {{\n"
    + (f"  {step}\n" * 1999) + "  return x;\n}\n"
    for i in range(4))
calls = "".join(f"  x = f{i}(x,y);\n" for i in range(4))
Path("fixture.ts").write_text(helpers + "export function run(x: number, y: number) {\n"
                              + calls + "  return x;\n}\n")
```

## Standalone builds

[build_times.py](build_times.py) uses the default optimizer. The Go
1.26.8 builds start with an empty `GOCACHE`, including the standard
library. That large fixed cost makes the warm tree comparison useful.
scriptc 0.6.0 has a preinstalled runtime pack. Go and scriptc produce
executables. Turbolight produces an image for the installed runner.

| Build | Turbolight, ms | Go, ms | scriptc, ms |
| --- | ---: | ---: | ---: |
| Trees cold | 194 [164–214] | 5,287 [4,625–5,414] | 261 [238–304] |
| Trees warm | 172 [165–184] | 202 [133–263] | 73 [64–79] |
| 1 helper cold | 176 [172–206] | 4,838 [4,765–5,280] | 244 [215–246] |
| 128 helpers cold | 327 [264–354] | 4,685 [4,684–5,238] | 309 [280–447] |
| 512 helpers cold | 530 [526–548] | 4,847 [4,755–5,026] | 645 [636–722] |

Go's cold curve was almost flat at this scale. Turbolight's last 384
helpers cost 0.53 ms each, compared with 0.88 ms for scriptc. We have
not matched Go's scaling. Its build and link workload differs substantially.

### Cost of retrying with browser types

A separate nine-round cold comparison rotated all three compilers.
`46154f9` already skipped repeated semantic checks of isolated standard
libraries. It still parsed all the browser declarations. We also added
`type Browser = keyof typeof globalThis;` to the tree fixture to force
the full environment. This type alias disappears from the generated JS.

| Trees | Original | `46154f9` | `5cec2ec` |
| --- | ---: | ---: | ---: |
| Unmodified, ms | 580 [532–641] | 246 [205–280] | 214 [188–259] |
| Browser types, ms | 528 [481–674] | 242 [234–308] | 286 [250–315] |

The smaller program saved 32 ms on the unmodified case but the retry
cost 43 ms on the browser case relative to the intermediate build.
Compiler peak RSS also rose from 68,080 to 72,612 KiB for the unmodified
fixture and 68,196 to 75,360 KiB on retry. Both stayed below the original
96,800 and 96,900 KiB. Avoiding that retry is a [follow-up](../../ROADMAP.md#compilation-and-image-loading).

## Execution and memory

We ran the [full runtime suite](run.py) for five rounds at `46154f9`
with both compiler configurations, Node, Bun, Go and scriptc. A second
comparison ran just the two default Turbolight builds for seven rounds
at `5cec2ec`. We compared the final JavaScript, IR and maps with the
intermediate compiler and checked results against the first run.
All 16 workloads agreed. The application images had the same byte
counts across the baseline and final builds. The separate allocation
probes reported identical young-generation bytes on every workload.

Each process makes one timed first call, warms up, then reports the median
of seven calls. The table shows the median and range of those process
medians, with a separate one-call peak RSS in KiB. The runner must report
native dispatch without deoptimization for every timed call.

| Workload | Steady ms before | Steady ms after | Peak KiB before | Peak KiB after |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 12.966 [12.693–14.164] | 12.879 [12.664–13.386] | 13,656 | 9,524 |
| chain-direct | 13.190 [12.514–14.458] | 13.276 [12.351–14.290] | 13,736 | 9,236 |
| chain-barrel | 12.937 [12.419–13.228] | 12.564 [12.213–13.097] | 13,820 | 9,484 |
| numeric | 14.874 [14.617–15.104] | 14.995 [14.704–15.202] | 13,808 | 9,268 |
| arrays | 0.280 [0.267–0.304] | 0.281 [0.264–0.320] | 13,684 | 9,380 |
| trees | 0.489 [0.404–0.551] | 0.408 [0.379–0.540] | 13,680 | 9,740 |
| maps | 2.355 [1.849–2.461] | 1.995 [1.769–3.023] | 13,920 | 9,492 |
| matrix | 0.318 [0.234–0.460] | 0.293 [0.256–0.379] | 13,752 | 9,476 |
| publication | 41.760 [37.133–43.047] | 40.795 [37.594–43.424] | 13,692 | 9,944 |
| mutation | 15.139 [14.960–16.136] | 14.991 [14.662–15.161] | 13,788 | 10,052 |
| composition | 15.650 [14.999–15.771] | 15.425 [15.238–15.592] | 13,448 | 9,912 |
| paths | 73.625 [72.963–75.556] | 73.696 [73.477–76.107] | 13,588 | 9,988 |
| nested | 15.311 [14.682–17.091] | 15.471 [14.636–15.742] | 13,548 | 9,788 |
| wide | 15.264 [14.631–15.476] | 15.367 [14.555–15.770] | 13,516 | 9,728 |
| escape | 15.429 [14.772–16.561] | 15.145 [14.855–15.386] | 13,632 | 9,780 |
| returns | 15.207 [14.686–15.702] | 15.153 [14.565–15.377] | 13,628 | 9,724 |

Across workloads, the geometric mean of final over original median
times was 0.969 for steady calls, 0.969 for first calls, 1.021 for image
loading and 0.984 for the separate one-call process including launch.
All steady ranges overlap. The initial five-round comparison gave
1.006 for steady calls. Short allocation-heavy workloads moved the most.
These samples do not establish a throughput gain or rule out small losses.

For matrix, trees and maps we also alternated 32 process pairs on
CPU 1. Each process made a first call and 24 warmups. We then timed
512 calls for matrix and trees and 128 for maps. The table reports
the median [interquartile range] of new / old time per pair. The mean
includes collection pauses. A ratio above one indicates slower execution.

| Workload | Ratio of median times | Ratio of mean times |
| --- | ---: | ---: |
| Matrix | 0.993 [0.935–1.079] | 0.977 [0.912–1.067] |
| Trees | 0.994 [0.973–1.016] | 0.990 [0.953–1.024] |
| Maps | 0.997 [0.971–1.041] | 1.007 [0.965–1.040] |

Matrix varied especially widely. In a shorter 20-pair run with all
CPUs available and 128 measured calls its median paired ratio of
mean times was 1.088 [0.840–1.277]. Maps gave 1.021 [0.933–1.110]
over 33 measured calls. The pinned repeats did not reproduce a
consistent change.

Peak RSS fell 29.4% in the one-call processes and 26.6% in timed batches
by geometric mean. Batch savings varied from 8.3% on maps to 31.8% on
numeric. [Mapping snapshots](RESIDENCY.md#startup-block-coverage) on
numeric put the change in the runner's file-backed pages, from 6,184
to 2,214 KiB, with anonymous memory at 2,964 KiB on both. These pages
can be shared across processes. There is no evidence here for a smaller
managed heap. The standalone executable stayed at 23,254,312 bytes.

## Which work was worth removing?

Checking isolated library declarations again, looking up bindings by
rescanning exports, decoding unchanged emitted JS twice and calibrating
a disabled profiler bought no execution speed. In one large caller,
[entry serialization](NATIVE_BUILD.md) alone fell from 57.6 to 7.5 ms.
These are costs of the implementation. We did not identify an expensive
runtime optimization with negligible value across the suite.

In particular, the five-round controls at `46154f9` showed why simply
dropping optimization is costly. With both inlining and scalar calls
disabled, mutation took 2,525 [2,033–2,837] ms per steady call. Enabling
private calls with inlining still off brought that to 25.3 [23.4–29.5]
ms. The default took 15.2 [15.1–16.1] ms. On the single-file chain,
the same three configurations took 184 [178–190], 112 [103–189] and
13.1 [12.9–15.9] ms. We kept both optimizations enabled.

## Reproduction

Save a [checkpoint](../../docs/checkpoints.md) named `speed-base` on
the original build, then build the revised host, runner and driver and
[install the checker](../../DEVELOPMENT.md#optional-native-checker).
Use the benchmark guide's fixed comparison versions.

```sh
./tl benchmark scaling --against speed-base --cases single callbacks chain star \
  --helpers 32,256,1024 --modules 16,64,256 --rounds 3 --loads 2 \
  --json build-results/cold.json
./tl benchmark scaling --against speed-base --cases updates \
  --helpers 128,1024,1999 --rounds 3 --loads 2 --json build-results/updates.json
python3 benchmarks/optimization/build_times.py --rounds 3 \
  --helpers 1,128,512 --json build-results/standalone.json
./tl benchmark runtime --against speed-base --rounds 7 --json build-results/runtime.json
```

The last command includes the cross-engine and compiler controls as
well as the default pair, so the process rotation differs from the
two-build repeat.
