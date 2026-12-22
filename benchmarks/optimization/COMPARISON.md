# December 16–17 comparison

Historical measurements from 2026. See the [current report](../../PERFORMANCE.md)
for the newer compiler and [other experiments](README.md#experiment-reports)
for controlled comparisons.

We measured steady-state time and peak memory across **13 standard
workloads** and **34 diagnostics** on an AMD Ryzen 9 5950X in December
2026. For short-lived programs, see the separate launch and first-call
measurements. For the cost of building an application, see the tree
comparison and the module size experiment.

[Steady state and memory](#standard-workloads) · [Startup and first call](#startup-and-first-call) · [Compilation](#compilation-time) · [Diagnostics](#diagnostic-workloads) · [Method](#historical-commands)

The runtime measurements predate [profile-guided runtime layout](RESULTS.md#profile-guided-runtime-layout).
We measured compilation separately on 17 December. For the later
[descending SIMD measurements](RESULTS.md#descending-simd-and-float64-counters-64b4),
see the comparison of first calls, steady-state times and retired instructions
for `array-backward` and `array-private-reverse`.

## Standard workloads

**Read across each row.** The darkest cell marks the lowest displayed
value, including ties. Other colors group results by their ratio to
that value. For example, 2× means twice the time or memory. Small gaps can reflect run-to-run
variation. Expand the tables for copyable numbers.

### Time per call

The [workloads](README.md#workloads) vary in how
much work they do. On `publication`, most iterations skip both calls that
could save an object. Turbolight took **36.252 ms** and Go took **192.061 ms**.
On `maps`, which inserts keys and reads them in reverse, scriptc took
**0.300 ms** and Turbolight took **1.595 ms**.

![Steady-state milliseconds for 13 workloads. Turbolight has the lowest time on arrays, publication, mutation, paths and nested.](../../docs/standard-time.svg)

<details>
<summary>Steady-state time (ms)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| numeric | 14.000 | 13.953 | 14.029 | 14.097 | **13.706** |
| arrays | **0.292** | 0.564 | 1.424 | 0.544 | 0.332 |
| trees | 0.373 | 0.809 | 0.645 | 0.415 | **0.176** |
| maps | 1.595 | 1.225 | 1.872 | 1.515 | **0.300** |
| matrix | 0.230 | 0.205 | 0.422 | 0.716 | **0.059** |
| publication | **36.252** | 192.061 | 73.684 | 63.361 | 41.801 |
| mutation | **13.852** | 13.979 | 59.093 | 13.984 | 464.725 |
| composition | 14.259 | 14.014 | 108.334 | **13.927** | 82.679 |
| paths | **68.220** | 152.706 | 110.522 | 70.222 | 133.069 |
| nested | **14.035** | 91.985 | 59.682 | 14.039 | 76.816 |
| wide | 13.929 | 96.491 | 13.925 | 13.935 | **13.778** |
| escape | 13.991 | 13.908 | 13.935 | 13.997 | **13.810** |
| returns | 13.955 | 14.169 | 13.980 | 13.973 | **13.856** |

</details>

### Peak memory

![Median peak process memory. scriptc has the lowest peak RSS in all 13 rows.](../../docs/standard-rss.svg)

<details>
<summary>Peak RSS (MiB)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| numeric | 15.1 | 2.0 | 59.2 | 33.4 | **1.7** |
| arrays | 17.3 | 10.8 | 122.7 | 55.0 | **5.9** |
| trees | 15.7 | 7.2 | 93.1 | 52.9 | **2.9** |
| maps | 29.8 | 6.9 | 85.1 | 65.3 | **2.5** |
| matrix | 18.4 | 5.0 | 64.0 | 38.7 | **2.0** |
| publication | 15.1 | 8.9 | 61.2 | 44.1 | **1.7** |
| mutation | 15.2 | 2.0 | 61.1 | 44.1 | **1.7** |
| composition | 15.1 | 2.1 | 61.4 | 44.7 | **1.7** |
| paths | 15.1 | 2.0 | 61.2 | 44.2 | **1.7** |
| nested | 15.1 | 2.0 | 61.2 | 43.6 | **1.7** |
| wide | 15.1 | 2.0 | 60.7 | 43.7 | **1.7** |
| escape | 15.0 | 2.0 | 60.1 | 41.7 | **1.7** |
| returns | 15.2 | 2.0 | 60.6 | 40.7 | **1.7** |

</details>

Turbolight's peak resident memory ranged from **15.0 to 29.8 MiB**.
Go and scriptc used less on every standard workload. Node.js and Bun
used more. These peaks include runtime initialization and warm-up.

## Tree example

On the tree benchmark, Turbolight had the shortest first call. After
warm-up, scriptc was fastest. **Compare engines within each panel.**
The steady-state test builds a tree about 16 times as large.

![Tree timings in milliseconds. Turbolight took 0.046 ms on the first call and 0.373 ms after warm-up.](../../docs/trees.svg)

<details>
<summary>Exact timings and measurement conditions</summary>

| Engine | First call, 2,047 nodes | Steady state, 32,767 nodes |
| --- | ---: | ---: |
| **Turbolight** | **0.046 ms** | 0.373 ms |
| scriptc 0.6.0 | 0.056 ms | **0.176 ms** |
| Bun 1.4.5 | 0.802 ms | 0.415 ms |
| Node.js 26.15.0 | 4.658 ms | 0.645 ms |
| [Go 1.26.8](../trees/fixture.go) | 0.115 ms | 0.809 ms |

Each process made one call at depth 10, then 24 warm-up calls and seven
measured calls at depth 14. We report medians across seven processes,
using each process's median for steady state. Times exclude compilation,
startup and image loading. We measured scriptc one day after the other
engines on the same AMD Ryzen 9 5950X.

</details>

Why does tree size matter? Turbolight passes numbers in registers across
recursive calls and stores each node in 16 bytes in a
[reusable region](../../docs/runtime.md#reusable-regions). A depth-17 tree fits
in the 4 MiB region. At depth 18 the runtime falls back, and the
[earlier comparison](RESULTS.md#reusable-private-regions)
found it slower than the previous build.

## Startup and first call

A fast first call matters once the runtime is ready. For a short-lived
command, the cost of starting and stopping the process can dominate.
The tree example illustrates the difference. Turbolight ran the first
depth-10 call in **0.046 ms**, while launching the runner, processing a
depth-1 tree and exiting took **10.795 ms** in a separate test.

### First call

We timed the first invocation inside each fresh process, after loading
the program. First calls use smaller inputs than steady-state calls.
Compare engines across a row. Dividing first-call time by steady-state
time would mix the effect of warming up with the change in input size.

![First-call times for 13 workloads. Turbolight took 0.046 ms on trees and 6.879 ms on paths.](../../docs/first-call.svg)

<details>
<summary>First-call times (ms) and input sizes</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| numeric | **1.413** | 1.421 | 2.440 | 3.391 | 1.416 |
| arrays | 0.183 | 0.179 | 7.244 | 1.428 | **0.178** |
| trees | **0.046** | 0.115 | 4.658 | 0.802 | 0.056 |
| maps | 0.300 | 0.211 | 5.109 | 0.693 | **0.115** |
| matrix | 0.102 | 0.025 | 4.678 | 1.434 | **0.015** |
| publication | **3.532** | 20.029 | 13.232 | 10.898 | 4.502 |
| mutation | 1.449 | **1.425** | 14.091 | 8.379 | 46.550 |
| composition | **1.403** | 1.441 | 18.923 | 8.830 | 8.591 |
| paths | **6.879** | 15.349 | 18.676 | 14.308 | 13.541 |
| nested | **1.421** | 9.258 | 14.444 | 8.391 | 7.966 |
| wide | 1.393 | 9.681 | 9.626 | 7.988 | **1.388** |
| escape | 1.423 | 1.415 | 8.513 | 4.818 | **1.397** |
| returns | **1.398** | 1.436 | 9.273 | 4.975 | 1.431 |

The [runner](run.py) passes 0.01 as the second
argument. The first argument changes with the workload.

| Input | First call | Steady state |
| --- | ---: | ---: |
| arrays (elements) | 32,768 | 262,144 |
| trees (depth) | 10 | 14 |
| maps (keys) | 4,096 | 32,768 |
| matrix (side length) | 24 | 64 |
| All others (iterations) | 1,000,000 | 10,000,000 |

</details>

### Launch to exit

For each round we launched a separate process to run `run(1, 0.25)`.
The clock starts before `fork` and stops after `wait4`. This includes
loading, initialization, one small call, output and shutdown. Turbolight
also writes its runtime trace. These numbers describe the benchmark
commands as invoked. Adding them to the first-call times would count
a call twice.

![Launch-to-exit times. Turbolight took about 10 to 12 ms and scriptc took about 1 ms.](../../docs/launch.svg)

<details>
<summary>Launch-to-exit times (ms)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| numeric | 11.773 | 1.830 | 40.461 | 10.552 | **0.876** |
| arrays | 10.964 | 1.958 | 39.749 | 9.457 | **0.811** |
| trees | 10.795 | 1.991 | 36.219 | 8.789 | **1.085** |
| maps | 10.487 | 1.906 | 35.807 | 8.531 | **0.942** |
| matrix | 10.164 | 1.896 | 34.287 | 8.712 | **0.791** |
| publication | 10.966 | 1.889 | 38.853 | 9.045 | **1.024** |
| mutation | 10.662 | 1.754 | 39.104 | 9.091 | **1.077** |
| composition | 10.719 | 1.874 | 37.284 | 9.035 | **0.937** |
| paths | 10.158 | 1.813 | 39.103 | 9.671 | **0.981** |
| nested | 10.635 | 1.821 | 39.504 | 9.856 | **0.911** |
| wide | 11.423 | 1.660 | 35.270 | 8.500 | **0.787** |
| escape | 10.289 | 1.884 | 36.064 | 8.649 | **0.873** |
| returns | 10.100 | 1.690 | 33.599 | 8.280 | **0.929** |

</details>

## Compilation time

### Moving to TypeScript 7

We compared the [native TypeScript frontend](../../docs/frontend.md)
with the previous frontend at `c47b733`. The tree build took **67% less
time**. The generated module with 512 helpers took **43% less time**.

| Turbolight build | TypeScript 5.9.3 | TypeScript 7.1.1-rc |
| --- | ---: | ---: |
| Tree example | 1,253 ms | 412 ms |
| 512 helpers | 2,005 ms | 1,145 ms |

These are medians of seven fresh builds on 17 December. We alternated
frontend order and used the same Node.js and V8 host binaries. We checked
each image after timing. Both frontends produced identical JavaScript
and source maps on all 39 standard and diagnostic modules.

### Cold and warm builds

The comparison with Go and scriptc here and in the size sweep below
used **TypeScript 5.9.3** throughout.

How long does it take to turn the [tree example](../trees/fixture.ts)
into a runnable artifact? Turbolight took about **1.36 seconds** on both
builds. Go and scriptc both benefited from reusing their caches. Node.js
and Bun execute the emitted JavaScript directly in this suite, so they
have no separate application build to time.

![Cold and warm tree builds. Go had the longest cold build. Turbolight had the longest warm build.](../../docs/builds.svg)

| Compiler | Cold (ms) | Warm (ms) |
| --- | ---: | ---: |
| Turbolight | 1358.4 | 1360.7 |
| Go | 4345.9 | 139.7 |
| scriptc | 243.7 | 63.5 |

Each of seven rounds used a fresh temporary home for each tool. The
**cold build** started with empty user caches (`XDG_CACHE_HOME` and `GOCACHE`).
For the **warm build** we deleted the output and rebuilt unchanged
sources with the same caches. The OS file cache stayed in place. This
measures an unchanged rebuild, so a tool may reuse all cached work.

We timed each compiler command from launch through exit, including
frontend work and writing the output. Turbolight produced an image for
an installed runtime, with diagnostics disabled. Go and scriptc built
executables including their benchmark drivers. Toolchain installation,
building V8 and validating the outputs were outside the timer. We rotated
tool order and checked that every build returned `16.75` for `run(2, 0.25)`.

### How build time changes with module size

With fresh user caches, **scriptc built fastest at every size**. Going
from one helper to 512 raised its median from 189 to 578 ms. Turbolight
went from 1.27 to 1.95 seconds. Go changed the least in percentage
terms, from 3.97 to 4.13 seconds. The table shows median times in
milliseconds across seven rounds.

![Median cold build times in milliseconds for Turbolight, Go and scriptc at four helper counts.](../../docs/scaling.svg)

| Helpers | Turbolight | Go | scriptc |
| ---: | ---: | ---: | ---: |
| 1 | 1274.2 | 3974.7 | 189.1 |
| 32 | 1268.9 | 4097.2 | 213.7 |
| 128 | 1434.0 | 4099.6 | 260.2 |
| 512 | 1947.2 | 4126.3 | 577.5 |

<details>
<summary>Minimum and maximum build times across seven rounds (ms)</summary>

| Helper count | Turbolight | Go | scriptc |
| ---: | ---: | ---: | ---: |
| 1 | 1183.8–1419.0 | 3882.0–4081.2 | 180.3–258.0 |
| 32 | 1248.4–1328.5 | 3935.3–4213.0 | 202.7–217.5 |
| 128 | 1339.0–1525.8 | 3865.1–4361.8 | 246.8–413.5 |
| 512 | 1907.9–2034.8 | 3945.4–4269.2 | 541.2–606.0 |

</details>

We ran all three compilers in the same experiment, rotating both size
and compiler order. Each build started with fresh user caches. Go's
time includes building standard library dependencies. A small change
in total time can hide a larger change in the cost of compiling the
generated functions.

Turbolight and scriptc compiled identical TypeScript. The Go version
uses the same arithmetic with `float64`. One entry function calls every
helper and sums the results. Each helper multiplies its input by a
different constant. We verified all 84 outputs and checked Turbolight's
native entry count. Compilers can inline or eliminate functions, so the
helper count describes the source. Complex types and control flow may
scale differently.

## Diagnostic workloads

The [diagnostic guide](README.md#performance-diagnostics)
describes what each test changes. The charts show steady-state time.
Each group also includes a table of peak resident memory.

### Array allocation and reuse

`array-alloc` reads the length and last element of a fresh array.
`array-touch` also writes one double every 4 KiB. For Turbolight, the
median peak rose from **38.7 to 77.7 MiB**. A dash means scriptc 0.6.0
rejected the fixture with `SC1090` because it treats the module-level
typed array as potentially undefined.

We measured `array-private-update` separately with a [different local build](#environment).

![Array allocation and reuse times. Turbolight took 0.396 ms for allocation, 0.995 ms with writes and 0.279 ms for reuse.](../../docs/buffers-time.svg)

<details>
<summary>Steady-state time (ms)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-alloc | 0.396 | 0.116 | **0.006** | 0.248 | — |
| array-touch | 0.995 | **0.110** | 1.016 | 0.131 | — |
| array-reuse | **0.279** | 0.314 | 0.305 | 0.378 | 0.305 |
| array-fill | **0.092** | 0.127 | 0.116 | 0.190 | 0.124 |
| array-sum | **0.178** | 0.179 | 0.422 | 0.183 | 0.180 |
| array-copy | 0.074 | 0.221 | 0.118 | 0.127 | **0.045** |
| array-reuse-zero | **0.311** | 0.438 | 0.352 | 0.414 | 0.356 |
| array-mirror | 0.352 | 0.491 | 1.513 | 0.722 | **0.350** |
| array-private-reverse | 0.431 | 0.409 | 1.545 | 0.532 | **0.342** |
| array-private-partial | 0.313 | 0.335 | 1.266 | 0.330 | **0.283** |
| array-private-f32 | **0.312** | 0.364 | 0.870 | 0.435 | 0.331 |
| array-private-i16 | 0.271 | 0.289 | 0.626 | 0.619 | **0.195** |
| array-private-pair | 0.410 | 0.546 | 2.143 | 0.623 | **0.390** |
| array-private-publish | **0.283** | 0.532 | 1.421 | 0.461 | 0.349 |
| array-private-update | **0.309** | 0.631 | 1.583 | 0.642 | 0.405 |

</details>

<details>
<summary>Peak RSS (MiB)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-alloc | 38.7 | **12.8** | 53.9 | 43.4 | — |
| array-touch | 77.7 | **14.8** | 116.4 | 55.3 | — |
| array-reuse | 17.6 | 4.0 | 62.4 | 35.9 | **3.9** |
| array-fill | 17.5 | 4.1 | 62.1 | 36.6 | **3.9** |
| array-sum | 17.4 | 4.0 | 61.7 | 37.0 | **3.9** |
| array-copy | 19.3 | 6.4 | 64.1 | 39.3 | **5.9** |
| array-reuse-zero | 17.3 | 4.0 | 62.4 | 36.4 | **3.9** |
| array-mirror | 17.2 | 10.7 | 123.5 | 61.0 | **5.9** |
| array-private-reverse | 17.3 | 10.8 | 123.2 | 56.9 | **5.9** |
| array-private-partial | 17.2 | 10.2 | 122.9 | 47.5 | **5.9** |
| array-private-f32 | 16.1 | 6.9 | 91.7 | 49.7 | **3.9** |
| array-private-i16 | 15.6 | 6.8 | 76.3 | 47.4 | **2.4** |
| array-private-pair | 18.3 | 7.2 | 127.4 | 59.7 | **7.1** |
| array-private-publish | 17.2 | 10.6 | 122.8 | 60.7 | **5.9** |
| array-private-update | 16.8 | 9.2 | 121.2 | 60.9 | **5.9** |

</details>

### Array and matrix operations

Compare `matrix-kernel` with `matrix` above to see the multiplication
loop in isolation. For Turbolight the kernel took **0.161 ms** and the
full test took **0.230 ms**.

![Array and matrix kernel timings. Turbolight leads on dot, backward, rows and mixed.](../../docs/kernels-time.svg)

<details>
<summary>Steady-state time (ms)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-scale | 0.070 | 0.189 | 0.120 | 0.123 | **0.042** |
| array-add | 0.110 | 0.300 | 0.122 | 0.146 | **0.056** |
| array-dot | **0.179** | 0.191 | 0.966 | 0.187 | 0.187 |
| array-stride | 0.030 | 0.032 | 0.039 | 0.032 | **0.023** |
| array-interleave | 0.108 | 0.221 | 0.200 | 0.180 | **0.079** |
| array-backward | **0.081** | 0.139 | 0.295 | 0.272 | 0.169 |
| array-rows | **0.153** | 0.224 | 0.214 | 0.433 | 0.208 |
| array-f32 | 0.092 | 0.198 | 0.172 | 0.166 | **0.042** |
| array-mixed | **0.161** | 0.195 | 0.228 | 0.233 | 0.204 |
| array-clamp | 0.276 | 0.523 | 0.332 | 0.284 | **0.225** |
| matrix-kernel | 0.161 | 0.275 | 0.378 | 0.661 | **0.050** |

</details>

<details>
<summary>Peak RSS (MiB)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-scale | 19.4 | 6.4 | 64.2 | 39.3 | **5.9** |
| array-add | 21.5 | 8.3 | 66.3 | 41.2 | **7.9** |
| array-dot | 19.4 | 6.3 | 63.7 | 39.0 | **5.9** |
| array-stride | 17.4 | 4.0 | 61.5 | 37.0 | **3.9** |
| array-interleave | 21.5 | 8.3 | 66.1 | 41.4 | **7.9** |
| array-backward | 17.5 | 4.0 | 62.2 | 36.7 | **3.9** |
| array-rows | 17.2 | 4.0 | 62.8 | 36.5 | **3.9** |
| array-f32 | 17.4 | 4.0 | 62.2 | 37.5 | **3.9** |
| array-mixed | 16.9 | 3.7 | 62.0 | 37.4 | **3.4** |
| array-clamp | 16.2 | 2.8 | 60.7 | 36.5 | **2.6** |
| matrix-kernel | 15.7 | 2.2 | 61.4 | 35.4 | **2.0** |

</details>

### Binary trees by depth

Each extra level roughly doubles the node count. Depth 17 fits in
Turbolight's [4 MiB reusable region](../../docs/runtime.md#reusable-regions).
Depth 18 triggers fallback. Time rose from **2.949 to 12.904 ms** and
peak RSS from **19.1 to 104.8 MiB**. The [controlled depth sweep](RESULTS.md#reusable-private-regions)
compares compiler revisions at the same depths.

![Tree timings by depth. scriptc was fastest at every measured depth. Turbolight trailed Node.js at depth 18.](../../docs/depth-time.svg)

<details>
<summary>Steady-state time (ms)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| trees-8 | 0.006 | 0.019 | 0.012 | 0.028 | **0.005** |
| trees-10 | 0.022 | 0.074 | 0.032 | 0.046 | **0.018** |
| trees-11 | 0.045 | 0.143 | 0.064 | 0.081 | **0.024** |
| trees-14 | 0.365 | 0.800 | 0.578 | 0.389 | **0.173** |
| trees-15 | 0.742 | 1.716 | 1.187 | 1.151 | **0.363** |
| trees-16 | 1.483 | 3.663 | 2.651 | 3.062 | **0.702** |
| trees-17 | 2.949 | 9.940 | 6.498 | 6.762 | **1.484** |
| trees-18 | 12.904 | 19.207 | 11.180 | 14.137 | **2.907** |

</details>

<details>
<summary>Peak RSS (MiB)</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| trees-8 | 15.0 | 2.4 | 57.8 | 32.6 | **1.9** |
| trees-10 | 15.1 | 3.7 | 62.1 | 38.4 | **1.9** |
| trees-11 | 15.1 | 5.2 | 62.5 | 41.7 | **2.0** |
| trees-14 | 15.6 | 7.2 | 93.0 | 53.2 | **2.9** |
| trees-15 | 16.1 | 7.5 | 113.1 | 55.5 | **3.9** |
| trees-16 | 17.1 | 7.6 | 151.8 | 63.1 | **5.9** |
| trees-17 | 19.1 | 15.3 | 188.7 | 99.0 | **9.9** |
| trees-18 | 104.8 | 28.1 | 255.6 | 178.8 | **17.9** |

</details>

## Measurement protocol

We report medians over seven rounds for both builds and runtime tests.

- **Timing.** We ran one child process at a time, with a fresh process for
  each configuration in each round. After warm-up we took the median
  of seven calls, then the median across seven rounds. The JSON records
  first-call and launch-to-exit times separately.
- **Inputs.** Turbolight used its default optimizations. Node.js, Bun and
  Turbolight ran the same emitted JavaScript functions. scriptc compiled
  the original TypeScript with release defaults. Go used a separate
  implementation of each workload.
- **Memory.** [The measurement helper](measure.c)
  forks, immediately calls `execv` and reads the child's `ru_maxrss` with
  `wait4`. We report the median of seven process peaks. This includes the
  runtime, module loading, initialization, warm-up and measured calls.
  The Python runner is excluded.

## Interpretation

Peak RSS measures the process footprint over its lifetime. Shared mappings,
allocator state, page reclamation and kernel accounting all affect it.
Compare runs on the same machine. Subtracting two peaks cannot tell you
how many bytes an operation allocated or kept live.

For allocation questions, use the [managed, zeroed and reuse controls](README.md#configurations)
and [historical experiments](RESULTS.md).
Turbolight's `young_bytes` and `ArrayBuffer` samples measure different
parts of memory use from RSS.

## Environment

| Component | Version or configuration |
| --- | --- |
| Machine | AMD Ryzen 9 5950X, four visible CPUs, Linux 7.0.0-44-generic |
| Turbolight (original runtime tests) | `47c50cfff6684a5389d1e0eabd7eb41678e7d204` |
| V8 | `085d36ab1dac861a8212575aa8d5bc9b5598d4f8` |
| Other engines | Go 1.26.8, Node.js 26.15.0, Bun 1.4.5, scriptc 0.6.0 |

On **16 December 2026** we measured Turbolight, Go, Node.js and Bun on
the original 46 workloads. On **17 December** we measured scriptc on the
same machine. The TypeScript sources were unchanged at `70f5a7d`. All
results for the 44 supported workloads matched saved Turbolight outputs,
including warm-up and validation calls. Small differences in timing may
reflect variation between days.

For **`array-private-update`** we ran all engines together for seven rounds
on 17 December using a local Turbolight build at `70f5a7d` with pre-existing
changes to the V8 patch.

On **17 December** we measured tree builds at `a3d011b` and the three-way
scaling experiment at `9492654` with the updated benchmark script. Both
checkouts had local V8 patch changes and used the same installed `tlcompile`
binary with SHA-256 `bac730bd3f0a8e44db0c467762e579820d88e36a2b0b33b7d94c5a3319e67a88`.
The checkout revision alone does not identify that binary.

## Historical commands

These commands describe the measurement protocol. The current suite also
includes the three numeric chains. Reproducing the original results requires
the builds and inputs in [Environment](#environment).

[Set up the suite and install scriptc](README.md#run-the-suite).
Run the commands sequentially from the repository root. The dedicated
[build benchmark](build_times.py) measures cold
and warm builds and the module size sweep. The runtime suite's single
`build_ms` observation includes diagnostic flags for Turbolight and does
not supply the compilation results above.

```sh
python3 benchmarks/optimization/build_times.py --rounds 7 --json /tmp/turbolight-builds.json
python3 benchmarks/optimization/run.py --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-standard.json
python3 benchmarks/optimization/run.py --diagnostics --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-diagnostics.json
```

The original JSON files were local artifacts. The chart generator reads
the tables in this archive and in the [current report](../../PERFORMANCE.md).
Run `python3 scripts/plot_performance.py` from the repository root.
