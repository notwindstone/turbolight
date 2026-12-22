# Local recovery for addition and strict comparison

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

One unexpected argument used to retire both of the entries below. With
[local fallback](../../docs/recovery.md#local-fallback-for-binary-operations),
they stayed native in both profiles through isolated, sustained and
alternating misses. This costs 190 bytes for addition and 90 bytes for
string equality in the standalone images. The main cost shows up when
many small functions each need their own recovery code.

These are local measurements on Linux x64 with an AMD Ryzen 9 5950X,
V8 `085d36ab1dac`, Node 26.15.0, Bun 1.4.5 and Go 1.26.8. Arrows compare
**`3c630fc` → local fallback** with the same frontend. Brackets give
observed ranges around medians. The compiler host grew from 52,796,600
to 52,797,224 bytes. The 23,249,144-byte deployment executable, snapshots
and ICU data matched byte for byte.

## What happens on a miss

The addition entry returns `(x as number) + 1` for `x: unknown` and the
comparison returns `x === "abc"` for `x: string`. The inputs for addition
were `1` and `"4"`. Those for comparison were `"abc"` and `2`. Node and Bun
checked the same emitted JS. Each pair of images ran on one runner binary,
alternating process order across 13 rounds. The trace showed no feedback
vector or bytecode changes.

The table gives nanoseconds for the first matching call and the following
miss, measured inside the runner after load. The baseline deoptimized
on the second call. Addition still has to produce a string on the miss,
which took 16 young bytes on both versions. Numeric hits and both
comparison outcomes used zero young bytes.

| Entry / profile | First before | First after | Miss before | Miss after |
| --- | --- | --- | --- | --- |
| Addition, frozen | 521 [451–1183] | 471 [360–1884] | 61657 [51547–87875] | 8927 [7985–11402] |
| Addition, compat | 481 [391–812] | 541 [340–14889] | 53341 [41447–81654] | 8687 [7534–11742] |
| Equality, frozen | 451 [361–841] | 521 [450–681] | 46828 [31710–61406] | 190 [140–281] |
| Equality, compat | 531 [391–902] | 541 [340–952] | 51396 [34947–71775] | 181 [150–6031] |

Steady times below are median nanoseconds per call after discarding the
first 64 calls of each process. Each sequence used 1,024 calls. The
recovery sequence prefixed those calls with a hit and a miss. Timings
include the JS call boundary. The first seven-round experiment suggested
slower string hits, which did not repeat. Small differences near the
timer resolution warrant caution.

| Entry / profile | All hits | Hits after one miss | All misses | Alternating |
| --- | --- | --- | --- | --- |
| Addition, frozen | 90 → 90 | 100 → 90 | 130 → 100 | 110 → 100 |
| Addition, compat | 101 → 90 | 100 → 90 | 111 → 100 | 110 → 100 |
| Equality, frozen | 90 → 90 | 100 → 90 | 100 → 90 | 100 → 90 |
| Equality, compat | 90 → 90 | 100 → 90 | 100 → 90 | 100 → 90 |

| Entry / profile | Image B | Compiler peak MiB | Median runner peak MiB after one miss | Load µs |
| --- | --- | --- | --- | --- |
| Addition, frozen | 2321 → 2511 | 93.8 → 93.2 | 14.0 → 13.8 | 410 → 402 |
| Addition, compat | 2321 → 2511 | 92.1 → 93.2 | 13.9 → 13.6 | 364 → 388 |
| Equality, frozen | 2372 → 2462 | 92.1 → 93.6 | 13.8 → 13.6 | 366 → 368 |
| Equality, compat | 2372 → 2462 | 93.7 → 93.6 | 13.8 → 13.4 | 380 → 386 |

Two negative controls still retired the entry on both hosts. Calling
`inc(x)` privately with `--no-inline` missed the caller's argument guard
before the addition. Summing integers below a string bound missed a loop
guard. The private image grew from 3,300 to 3,490 bytes because it also
contains the public helper. The loop image stayed at 2,856 bytes.

The x64 disassembly shows a fast `vaddsd` and a cold call to `Add`.
The instruction section grew from 280 to 412 bytes. The string comparison
retained `StringEqual` and grew from 256 to 360 bytes. The
[literal union probe](PROBES.md#literal-unions) with both 100
and 10,000 members stayed native on all six calls in both profiles.
Both image sizes went from 2,389 to 2,465 bytes.

## Build scaling

[build_times.py](build_times.py) completed a one-round check including
Go and scriptc 0.6.0. The controlled comparison below uses its helper
generator with `return x + j` in place of `return x * j` for each literal
index `j`. This puts one eligible addition in every exported helper. We
used the script's rotation and `compile_app` routine for three rounds per
host in frozen mode, alternating which ran first. Each cold build started
with fresh user caches.
Each warm build repeated in a fresh process with the output removed.
The OS page cache was shared. The entry calls every helper once. The
second layout moves each helper to its own directly imported module.
All results were checked outside the timed interval.

![Cold and warm compilation against helper count](../../docs/recovery-builds.svg)

| Helpers / modules | TS bytes | Cold before, ms | Cold after, ms | Warm before, ms | Warm after, ms |
| --- | --- | --- | --- | --- | --- |
| 1 / 1 | 140 | 404 [381–460] | 398 [391–451] | 416 [370–482] | 388 [384–494] |
| 32 / 1 | 2379 | 441 [426–480] | 435 [429–464] | 439 [418–468] | 439 [434–489] |
| 128 / 1 | 9474 | 596 [504–609] | 544 [542–618] | 527 [508–561] | 561 [555–606] |
| 512 / 1 | 38658 | 1135 [1129–1141] | 1176 [1153–1208] | 1155 [1148–1186] | 1198 [1150–1254] |
| 1 / 2 | 165 | 428 [401–441] | 428 [409–444] | 424 [422–436] | 413 [412–437] |
| 32 / 33 | 3225 | 758 [703–764] | 703 [702–788] | 717 [707–764] | 754 [723–809] |
| 128 / 129 | 12970 | 1756 [1656–1783] | 1645 [1611–2046] | 1734 [1639–1902] | 1762 [1593–1966] |

The [wait4 wrapper](measure.c) measured the largest individual process
peak in the compiler tree, separately from the runner. Compiler RSS is
the highest peak across six builds. Using separate copies of the identical
runner initially gave about 2 MiB lower RSS for the new version, even on
the smallest input. To control for this, the table uses the highest of
seven interleaved runs on a shared executable. The recompiled images
matched the corresponding timed builds in size.

| Helpers / modules | Cold ms/helper | Image B | Compiler MiB | Runner MiB |
| --- | --- | --- | --- | --- |
| 1 / 1 | 404.35 → 397.60 | 3543 → 3926 | 94.0 → 93.7 | 13.8 → 13.7 |
| 32 / 1 | 13.77 → 13.58 | 41495 → 48367 | 96.6 → 96.3 | 13.8 → 14.0 |
| 128 / 1 | 4.66 → 4.25 | 160284 → 185424 | 102.6 → 102.5 | 14.2 |
| 512 / 1 | 2.22 → 2.30 | 640993 → 739110 | 120.7 → 120.9 | 14.9 → 15.1 |
| 1 / 2 | 428.38 → 428.26 | 5089 → 5442 | 94.2 → 93.8 | 13.9 → 13.8 |
| 32 / 33 | 23.68 → 21.98 | 89274 → 96262 | 100.1 → 99.8 | 14.1 → 14.0 |
| 128 / 129 | 13.72 → 12.85 | 351475 → 376720 | 112.6 → 112.0 | 14.5 → 14.6 |

### Larger single modules

The cold ranges at 512 helpers did not overlap. Three more paired rounds
confirmed a small cost at that size, with a median increase of 27 ms
after an initial 41 ms. At 1,024 helpers both compilers showed a clear
increase in marginal time. From 256 to 512 functions, cold cost per added
helper was 1.73 → 1.78 ms. From 512 to 1,024 it was 3.07 → 3.18 ms.
This benchmark has one growing caller and many small exported functions.
It does not isolate frontend work, binding or V8 optimization of the caller.
The shallow direct imports in the first experiment cost about 10 ms
per additional module over 32–128 helpers on both hosts.

| Helpers | TS bytes | Cold before, ms | Cold after, ms | Warm before, ms | Warm after, ms |
| --- | --- | --- | --- | --- | --- |
| 128 | 9474 | 550 [511–593] | 535 [506–535] | 519 [514–545] | 560 [559–562] |
| 256 | 19202 | 682 [663–687] | 697 [694–716] | 706 [688–714] | 702 [663–705] |
| 512 | 38658 | 1125 [1100–1142] | 1152 [1147–1155] | 1135 [1131–1143] | 1133 [1122–1171] |
| 1024 | 77645 | 2696 [2638–2775] | 2778 [2686–2980] | 2660 [2624–2920] | 2814 [2740–2868] |

These are peak MiB across the six builds and six runs per host at each
size, with a shared runner. At 1,024 helpers, the additional 195,357
image bytes amount to 15.2% growth. Each additional helper over 512
contributed about 190 extra bytes. The cap per graph limits growth in
the caller, but each exported helper has its own budget. The larger
images also showed higher runner peaks at 512 and 1,024 helpers.

| Helpers | Cold ms/helper | Image B | Compiler MiB | Runner MiB |
| --- | --- | --- | --- | --- |
| 128 | 4.30 → 4.18 | 160284 → 185424 | 102.2 → 101.4 | 14.1 → 14.2 |
| 256 | 2.66 → 2.72 | 320434 → 369854 | 110.9 → 111.0 | 14.3 |
| 512 | 2.20 → 2.25 | 640993 → 739110 | 125.7 → 121.6 | 14.9 → 15.3 |
| 1024 | 2.63 → 2.71 | 1282951 → 1478308 | 156.4 → 155.7 | 16.4 → 16.9 |

Seven alternating runs on the shared executable confirmed the higher
peak for the two largest images. Separate samples of `/proc/PID/smaps`
just after the load trace showed 540,272 KiB of executable mappings
throughout. Only a small fraction was resident. Median total resident
memory at that point differed by less than 100 KiB for each pair.
The larger increase in peak RSS includes transient memory during launch
and loading. Load time itself grew sharply on both hosts.

| Helpers | Median peak KiB | Median resident executable KiB | Load before, µs | Load after, µs |
| --- | --- | --- | --- | --- |
| 1 | 13832 → 13952 | 8020 → 8052 | 370 [332–545] | 382 [340–438] |
| 128 | 14176 → 14368 | 8288 → 8176 | 3997 [3705–4898] | 4062 [3931–4330] |
| 512 | 15104 → 15364 | 8432 → 8512 | 46377 [43745–49065] | 47599 [44248–63089] |
| 1024 | 16708 → 17156 | 8676 → 8804 | 272572 [198426–304416] | 257214 [194116–343228] |

## Runtime

[run.py](run.py) rotated engine order over three rounds with the saved
`--previous-host`. The table compares default options in frozen mode.
Each process measured its first call, warmed up separately, then timed
seven calls. Each steady sample is
the median of those seven. Execution times exclude process launch
and image loading.

First / steady sizes were 1M / 10M iterations for numeric, composition
and mutation, depth 10 / 14 for trees and 32,768 / 262,144 elements
for array kernels, except matrix-kernel with sides 24 / 64.

| Workload | First before, ms | First after, ms | Steady before, ms | Steady after, ms |
| --- | --- | --- | --- | --- |
| numeric | 1.422 [1.396–1.426] | 1.421 [1.374–1.440] | 14.351 [13.987–14.369] | 14.092 [13.760–14.206] |
| composition | 1.432 [1.395–1.444] | 1.412 [1.404–1.423] | 14.009 [13.772–14.048] | 13.805 [13.789–14.151] |
| mutation | 1.383 [1.380–1.404] | 1.411 [1.381–1.416] | 13.780 [13.749–13.843] | 13.997 [13.996–14.059] |
| trees | 0.049 [0.045–0.063] | 0.041 [0.040–0.046] | 0.368 [0.352–0.404] | 0.354 [0.343–0.364] |
| arrays | 0.185 [0.179–0.210] | 0.187 [0.175–0.195] | 0.247 [0.244–0.263] | 0.249 [0.249–0.257] |
| array-add | 0.181 [0.155–0.206] | 0.179 [0.155–0.181] | 0.073 [0.072–0.082] | 0.078 [0.077–0.093] |
| matrix-kernel | 0.014 [0.013–0.015] | 0.015 [0.015–0.016] | 0.154 [0.152–0.206] | 0.160 [0.154–0.160] |
| array-private-reverse | 0.177 [0.155–0.228] | 0.170 [0.167–0.175] | 0.249 [0.242–0.255] | 0.251 [0.244–0.252] |
| array-stride | 0.007 [0.007–0.009] | 0.010 [0.007–0.011] | 0.028 [0.027–0.033] | 0.028 [0.028–0.033] |

The mutation steady ranges were disjoint in the first sample. The
largest relative slowdown was 5.9% on array-add. Eleven rounds alternating
the two hosts' images gave overlapping steady ranges on all nine workloads.
Mutation measured 13.908 [13.717–14.212] → 14.014 [13.775–14.499] ms,
array-add 0.0816 [0.0747–0.1014] → 0.0835 [0.0733–0.1215] ms and
matrix-kernel 0.1599 [0.1546–0.2521] → 0.1606 [0.1557–0.3480] ms.
Both hosts emitted the same instruction sizes for array-add (3,308 bytes)
and matrix-kernel (3,572 bytes), retaining two-lane SIMD and both matrix
trip hoists respectively. The samples cannot rule out small regressions.

### Engine controls

Median first / steady milliseconds on the same emitted JS and the
equivalent Go fixtures.

| Workload | Turbolight | Node | Bun | Go |
| --- | --- | --- | --- | --- |
| numeric | 1.421 / 14.092 | 2.352 / 14.072 | 3.256 / 14.101 | 1.417 / 14.063 |
| composition | 1.412 / 13.805 | 18.647 / 105.830 | 10.316 / 13.931 | 1.417 / 14.017 |
| mutation | 1.411 / 13.997 | 12.453 / 59.143 | 7.012 / 13.938 | 1.431 / 13.823 |
| trees | 0.041 / 0.354 | 0.595 / 0.597 | 0.828 / 0.405 | 0.101 / 0.883 |
| arrays | 0.187 / 0.249 | 2.866 / 1.530 | 1.298 / 0.504 | 0.178 / 0.403 |
| array-add | 0.179 / 0.078 | 0.714 / 0.125 | 0.748 / 0.145 | 0.184 / 0.293 |
| matrix-kernel | 0.015 / 0.160 | 0.899 / 0.351 | 1.202 / 0.670 | 0.034 / 0.276 |
| array-private-reverse | 0.170 / 0.251 | 4.860 / 1.603 | 1.167 / 0.501 | 0.186 / 0.383 |
| array-stride | 0.010 / 0.028 | 0.342 / 0.040 | 0.161 / 0.028 | 0.007 / 0.027 |

### Startup and memory

Launch is median wall time through exit for a one-iteration process.
Load is the median of five separate runner `load_us` observations.
Compiler RSS uses a separate build. Runner RSS is the median peak of
the timed processes. Image sizes count only `app.tli`.

| Workload | Launch ms | Load µs | Image B | Compiler MiB | Runner MiB | Young B |
| --- | --- | --- | --- | --- | --- | --- |
| numeric | 6.57 → 7.33 | 408 → 465 | 3120 | 93.0 → 93.2 | 13.6 → 13.4 | 12 |
| composition | 7.74 → 7.32 | 469 → 451 | 10672 | 96.1 → 95.5 | 13.6 | 12 |
| mutation | 7.48 → 7.03 | 415 → 449 | 7051 | 94.6 → 93.0 | 13.7 → 13.8 | 12 |
| trees | 6.84 → 6.93 | 512 → 450 | 12397 | 93.8 → 94.0 | 13.8 → 13.9 | 12 |
| arrays | 6.93 → 7.10 | 365 → 382 | 6871 | 94.2 → 92.6 | 15.2 → 15.3 | 12 |
| array-add | 10.27 → 9.55 | 2836 → 3153 | 10685 | 93.7 → 94.9 | 19.9 → 19.8 | 0 |
| matrix-kernel | 6.87 → 6.93 | 559 → 556 | 11801 | 94.1 → 94.9 | 13.9 → 14.0 | 0 |
| array-private-reverse | 6.89 → 6.39 | 377 → 388 | 7596 | 93.5 → 92.9 | 15.3 → 15.4 | 12 |
| array-stride | 8.42 → 8.19 | 1695 → 1761 | 5809 | 94.5 → 93.9 | 15.8 | 0 |

All nine standard images retained their sizes and young allocation
counts. Young bytes measure allocation area movement at 1,000 iterations
or elements, tree depth 8 or matrix side 8. Executable mappings just after
load totaled 540,272 KiB for each pair, including virtual reservations.

At steady size, arrays and array-private-reverse used 2,097,152 temporary
bytes with 2,101,248 resident, and trees used 524,272 with 524,288
resident. Each reserved 4 MiB. Managed ArrayBuffer backing stores held
6 MiB for array-add, 2 MiB for array-stride and 96 KiB for matrix-kernel.
These measurements matched between hosts. They do not measure total
live JS heap.
