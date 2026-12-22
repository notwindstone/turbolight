# Shared numeric analysis

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

Local regression check against `1e155b3`, using V8 `085d36ab1dac` on
Linux x64 with an AMD Ryzen 9 5950X, Node 26.15.0, Bun 1.4.5, Go 1.26.8
and the frozen profile. Both compiler hosts used the same frontend.
The deployment binary, snapshots and ICU data matched byte for byte.
Arrows mean **before → after**. Brackets give the observed range around
each median.

Two small probes benefited from the shared analysis. With inlining
disabled, fusing a callback containing a square reduced steady time
from 16.638 to 1.216 ms. A helper using `>=` qualified for a private
entry, reducing steady time from 8.687 to 1.673 ms. The fused image
grew by 389 bytes and the helper image shrank by 275. Of the nine
default fixtures, only the reverse private loop changed size (+78 bytes).
The samples below do not establish a general speedup.

The timing runs preceded a review change that rejects unsupported
remainder operations before creating an immediate constant. Rebuilding
all 13 runtime cases with the final host reproduced the optimization
diagnostics, emitted JS, image sizes and results at the first, steady
and allocation-probe sizes.

## Build scaling

[build_times.py](build_times.py) completed a one-round check including
Go and scriptc 0.6.0. The comparison below uses its helper generator,
rotation and `compile_app` routine for three rounds per compiler, alternating
which compiler ran first. Each cold build started with fresh user caches.
Each warm build repeated in a fresh process with the output removed.
The OS page cache was shared. The entry calls every helper once. The
second layout moves each helper to its own directly imported module.
All results were checked outside the timed interval.

![Cold and warm compilation against helper count](../../docs/shared-builds.svg)

| Helpers / modules | TS bytes | Cold before, ms | Cold after, ms | Warm before, ms | Warm after, ms |
| --- | --- | --- | --- | --- | --- |
| 1 / 1 | 140 | 388 [381–435] | 390 [373–394] | 396 [381–410] | 409 [386–426] |
| 32 / 1 | 2379 | 434 [433–442] | 441 [409–453] | 432 [424–489] | 444 [426–450] |
| 128 / 1 | 9474 | 552 [535–601] | 532 [518–575] | 528 [519–559] | 545 [536–578] |
| 512 / 1 | 38658 | 1155 [1154–1206] | 1173 [1160–1193] | 1138 [1137–1155] | 1146 [1145–1162] |
| 1 / 2 | 165 | 391 [386–419] | 403 [394–426] | 408 [381–415] | 394 [385–398] |
| 32 / 33 | 3225 | 704 [684–732] | 721 [698–791] | 710 [695–725] | 717 [690–813] |
| 128 / 129 | 12970 | 1637 [1611–1686] | 1595 [1515–1639] | 1608 [1551–1642] | 1658 [1553–1690] |

In one module the new cold marginal cost rose from 0.95 ms per helper
over 32–128 to 1.67 ms over 128–512. The previous compiler also showed a
rise, from 1.23 to 1.57 ms. Direct imports added 10.3 then 9.1 ms per
helper with the new compiler. All paired timing ranges overlap. The
single-module upper interval merits watching. These shallow imports do
not measure transitive binding work on deep chains.

Every image matched its previous size. The [wait4 wrapper](measure.c)
measured the largest individual process peak in the compiler tree,
separately from the runner. The next table shows the highest peaks
across the six builds per host and workload.

| Helpers / modules | Cold ms/helper | Image B | Compiler MiB | Runner MiB |
| --- | --- | --- | --- | --- |
| 1 / 1 | 388.35 → 389.76 | 3551 | 93.6 → 94.0 | 14.8 |
| 32 / 1 | 13.55 → 13.79 | 42789 | 96.3 | 14.8 → 14.9 |
| 128 / 1 | 4.31 → 4.16 | 165581 | 101.9 → 101.6 | 15.1 |
| 512 / 1 | 2.26 → 2.29 | 662454 | 120.7 → 126.4 | 15.9 → 16.0 |
| 1 / 2 | 390.66 → 402.71 | 5097 | 94.1 → 94.3 | 14.8 → 15.0 |
| 32 / 33 | 22.01 → 22.53 | 90590 | 100.2 → 100.4 | 15.2 → 15.1 |
| 128 / 129 | 12.79 → 12.46 | 356918 | 111.9 → 113.2 | 15.7 → 15.6 |

The largest observed compiler peak rose by 5.7 MiB at 512 helpers.
One warm build reached 126.4 MiB. The other five new builds at that
size peaked below 121 MiB. The largest runner peak changed by 0.1 MiB.

## Runtime

[run.py](run.py) rotated engine order over three rounds with the saved
`--previous-host`. The table compares default options. Rows marked
**private** use five rounds of the same timing routines with
`--no-inline` for both hosts. Each process measured its first call,
warmed up separately, then timed seven calls. Each steady sample is
the median of those seven. Execution times exclude process launch
and image loading.

To run the standard fixtures, set `PREVIOUS_HOST` to a saved
`tlcompile` with its matching snapshots and ICU data and use the
[benchmark prerequisites](README.md#run-the-suite).

```sh
python3 benchmarks/optimization/run.py numeric composition mutation trees \
  arrays array-add array-backward array-private-reverse array-stride \
  --previous-host "$PREVIOUS_HOST" --rounds 3 --json runtime.json
```

First / steady sizes were 1M / 10M iterations for numeric, composition
and mutation, depth 10 / 14 for trees and 32,768 / 262,144 elements
for array kernels. The two small probes below use 10k / 100k iterations
for fusion and 100k / 1M for select, with `delta = 0.01`. The process
warmed up with two steady-size calls for numeric, composition and
mutation and 24 for each other workload.

| Workload | First before, ms | First after, ms | Steady before, ms | Steady after, ms |
| --- | --- | --- | --- | --- |
| numeric | 1.377 [1.359–1.405] | 1.416 [1.402–1.448] | 13.800 [13.712–13.853] | 13.764 [13.763–13.908] |
| composition | 1.396 [1.390–1.401] | 1.409 [1.355–1.415] | 13.718 [13.691–13.973] | 13.727 [13.680–13.757] |
| mutation | 1.388 [1.387–1.432] | 1.386 [1.357–1.407] | 13.613 [13.558–13.679] | 13.654 [13.629–13.707] |
| trees | 0.040 [0.038–0.040] | 0.052 [0.045–0.059] | 0.357 [0.355–0.362] | 0.378 [0.366–0.422] |
| arrays | 0.192 [0.168–0.198] | 0.190 [0.153–0.235] | 0.261 [0.239–0.267] | 0.244 [0.243–0.280] |
| array-add | 0.170 [0.160–0.170] | 0.158 [0.154–0.184] | 0.080 [0.073–0.092] | 0.073 [0.072–0.075] |
| array-backward | 0.135 [0.132–0.143] | 0.165 [0.159–0.170] | 0.064 [0.063–0.105] | 0.063 [0.063–0.099] |
| array-private-reverse | 0.170 [0.169–0.173] | 0.191 [0.151–0.239] | 0.250 [0.247–0.256] | 0.260 [0.244–0.265] |
| array-stride | 0.012 [0.006–0.016] | 0.007 [0.007–0.013] | 0.032 [0.032–0.035] | 0.030 [0.027–0.030] |
| fusion (private) | 3.380 [3.293–3.583] | 0.439 [0.415–0.492] | 16.638 [16.132–18.171] | 1.216 [1.110–1.412] |
| select (private) | 2.284 [2.025–2.487] | 0.184 [0.156–0.253] | 8.687 [8.397–9.072] | 1.673 [1.633–2.491] |
| composition (private) | 4.056 [3.691–5.212] | 3.917 [3.740–4.727] | 38.160 [37.155–39.700] | 38.694 [37.786–40.635] |
| mutation (private) | 2.114 [2.060–2.166] | 2.162 [2.106–2.207] | 21.157 [20.977–21.436] | 21.650 [21.423–22.135] |

The initial three rounds gave disjoint steady ranges for trees and
array-stride. A separate 11-round repeat alternating images from
the two hosts on all six short workloads produced overlapping ranges throughout.
The apparent tree slowdown and stride improvement did not repeat.

| Workload | Steady before, ms | Steady after, ms |
| --- | --- | --- |
| trees | 0.3619 [0.3408–0.3760] | 0.3603 [0.3384–0.4133] |
| array-stride | 0.0313 [0.0258–0.0480] | 0.0341 [0.0261–0.0380] |
| array-add | 0.0801 [0.0722–0.1130] | 0.0800 [0.0722–0.1128] |
| array-private-reverse | 0.2438 [0.2382–0.2750] | 0.2448 [0.2387–0.2969] |
| arrays | 0.2447 [0.2402–0.2662] | 0.2498 [0.2392–0.2750] |
| array-backward | 0.0713 [0.0634–0.1117] | 0.0636 [0.0629–0.0665] |

### Engine controls

Median first / steady milliseconds on the same emitted JS and the
equivalent Go fixtures. The two additional probes have no Go fixture.

| Workload | Turbolight | Node | Bun | Go |
| --- | --- | --- | --- | --- |
| numeric | 1.416 / 13.764 | 2.208 / 14.052 | 3.026 / 13.786 | 1.403 / 13.722 |
| composition | 1.409 / 13.727 | 17.581 / 105.253 | 9.215 / 13.958 | 1.397 / 13.725 |
| mutation | 1.386 / 13.654 | 12.132 / 57.990 | 6.717 / 13.676 | 1.374 / 13.710 |
| trees | 0.052 / 0.378 | 0.594 / 0.606 | 0.805 / 0.371 | 0.087 / 1.357 |
| arrays | 0.190 / 0.244 | 2.846 / 1.397 | 1.463 / 0.473 | 0.174 / 0.457 |
| array-add | 0.158 / 0.073 | 0.667 / 0.124 | 0.790 / 0.137 | 0.164 / 0.291 |
| array-backward | 0.165 / 0.063 | 0.853 / 0.286 | 0.926 / 0.270 | 0.135 / 0.134 |
| array-private-reverse | 0.191 / 0.260 | 2.292 / 1.659 | 1.209 / 0.517 | 0.195 / 0.417 |
| array-stride | 0.007 / 0.030 | 0.224 / 0.040 | 0.205 / 0.034 | 0.012 / 0.033 |
| fusion | 0.439 / 1.216 | 7.314 / 6.028 | 2.384 / 1.389 | — |
| select | 0.184 / 1.673 | 0.939 / 1.063 | 1.175 / 1.111 | — |

The probe sources below were compiled separately. Both hosts emitted
identical JavaScript for each source. Comparisons used binary64 for JS
numbers, including large integer literals in JSON. For the first select
call the decimal integer and the runner's exponential notation convert
to the same double.

```ts
export function run(n: number, delta: number) {
  const values = [delta, 1, 2, 3];
  let total = 0;
  for (let i = 0; i < n; ++i) {
    total += values.map(x => -(x ** 2)).reduce((a, b) => a - b, 0);
  }
  return total;
}
```

```ts
export function pick(x: number, y: number) {
  const d = x / y;
  return d >= 1 ? -(d ** 2) : x - y;
}
export function run(n: number, delta: number) {
  let total = 0;
  for (let i = 0; i < n; ++i) total += pick(i, delta);
  return total;
}
```

### Startup and memory

Launch is median wall time through exit for a one-iteration process.
Load is the median of five separate runner `load_us` observations.
Compiler RSS uses a separate build. Runner RSS is the median peak of
the timed processes. Image sizes count only `app.tli`.

| Workload | Launch ms | Load µs | Image B | Compiler MiB | Runner MiB | Young B |
| --- | --- | --- | --- | --- | --- | --- |
| numeric | 6.97 → 6.43 | 302 → 296 | 3120 | 93.4 → 92.2 | 14.5 → 14.6 | 12 |
| composition | 6.49 → 6.78 | 404 → 386 | 10672 | 95.3 → 95.1 | 14.7 → 14.5 | 12 |
| mutation | 6.71 → 5.95 | 333 → 386 | 7051 | 94.7 → 94.6 | 14.7 → 14.6 | 12 |
| trees | 6.83 → 6.36 | 384 → 377 | 12397 | 94.5 → 92.9 | 14.7 → 14.6 | 12 |
| arrays | 6.95 → 6.14 | 276 → 295 | 6871 | 92.9 → 94.7 | 16.4 → 16.3 | 12 |
| array-add | 8.93 → 9.64 | 3098 → 2800 | 10685 | 94.0 → 94.3 | 20.8 | 0 |
| array-backward | 6.67 → 7.14 | 449 → 461 | 7001 | 93.7 → 94.2 | 16.9 → 17.0 | 12 |
| array-private-reverse | 6.67 → 7.00 | 332 → 307 | 7518 → 7596 | 93.9 | 16.3 → 16.2 | 12 |
| array-stride | 7.74 → 6.93 | 1514 → 1584 | 5809 | 94.8 → 93.4 | 16.9 → 16.7 | 0 |
| fusion (private) | 6.27 → 6.37 | 319 → 290 | 4423 → 4812 | 93.5 → 93.6 | 17.6 → 17.2 | unknown → 56092 |
| select (private) | 6.38 → 6.39 | 328 → 333 | 4795 → 4520 | 94.0 → 94.1 | 17.3 → 14.6 | 20076 → 12 |
| composition (private) | 6.19 → 6.86 | 411 → 392 | 10663 | 95.1 → 94.7 | 14.7 | 12 |
| mutation (private) | 6.44 → 6.29 | 358 → 355 | 7157 | 94.2 → 93.4 | 14.7 | 12 |

Young bytes track allocation-area movement at 1,000 iterations or elements
and tree depth 8. An unknown delta means the counter could not span the
call. At 100 iterations the fusion probe used 38,880 → 5,692 young bytes.
This measures allocation, not total live heap.

At the steady sizes both versions used 2,097,152 temporary region bytes
for arrays and array-private-reverse, with 2,101,248 resident bytes.
Trees used 524,272 bytes with 524,288 resident. The region reserves
4 MiB. These three probes recorded zero tracked ArrayBuffer bytes.
Managed backing stores held 6 MiB for array-add and 2 MiB each for
array-backward and array-stride. Executable mappings just after load
totaled 540,272 KiB for every pair, including virtual reservations.
