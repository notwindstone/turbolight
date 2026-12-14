# Reference results

On 14 December 2026, the suite ran on an AMD Ryzen 9 5950X with Linux x64.
It used Turbolight at `a32cba1`, Go 1.26.8 (`GOAMD64=v1`), Node.js 26.15.0
and Bun 1.4.5. See the [method and inputs](README.md) to repeat the tests.

## Conditional publication

The [TypeScript loop](../publication/fixture.ts) creates a point on each
iteration. Only the first two iterations can save it outside the loop.
Turbolight can delay the allocation until a call needs the point.

For ten million iterations, default Turbolight took **36.45 ms** and
[default Go](../publication/fixture.go) took **201.13 ms**.
The Go compiler inlined both calls to `publish`. Its escape analysis
still moved the point to the heap. The allocation probe counted 1,000
allocations in 1,000 iterations.

The [explicit Go version](../publication/explicit/fixture.go) creates the
point inside the conditional branch. It took **14.70 ms** and made two
allocations in the probe. This result shows how much the source code
can affect the comparison.

## Steady-state time in milliseconds

Each value is the median of three process medians. Lower values indicate
shorter execution times. Compare columns within a row. Workloads use
different input sizes. The first four columns use default optimizations.
The last three disable inlining in the test code.

| Test | Turbolight | Go | Node | Bun | ordinary | private | Go-noinline |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| numeric | 14.516 | 14.346 | 14.399 | 14.847 | 14.480 | 14.410 | 14.435 |
| escape | 14.444 | 14.364 | 14.523 | 14.545 | 220.753 | 14.971 | 14.762 |
| returns | 14.316 | 14.413 | 14.610 | 14.861 | 90.623 | 15.683 | 15.109 |
| wide | 14.396 | 99.166 | 14.653 | 14.610 | 243.912 | 30.392 | 121.556 |
| nested | 14.714 | 94.367 | 67.175 | 15.092 | 3208.176 | 28.865 | 107.853 |
| paths | 70.965 | 159.646 | 131.650 | 72.957 | 3667.015 | 73.167 | 190.556 |
| composition | 14.965 | 14.687 | 126.090 | 15.051 | 4612.539 | 52.194 | 41.799 |
| mutation | 14.564 | 14.732 | 74.217 | 14.726 | 2105.636 | 34.803 | 65.327 |
| publication | 36.449 | 201.129 | 76.353 | 66.408 | 46.583 | 33.908 | 237.884 |
| arrays | 1.792 | 0.512 | 1.724 | 0.526 | 1.856 | 1.897 | 0.570 |
| trees | 0.937 | 1.231 | 0.884 | 0.644 | 1.061 | 1.091 | 0.927 |
| maps | 1.782 | 1.681 | 2.638 | 1.883 | 1.718 | 2.094 | 1.449 |
| matrix | 0.690 | 0.300 | 0.756 | 0.818 | 0.641 | 0.625 | 0.340 |

For wide objects, nested objects and paths, Go reported zero heap
allocations in the probe. Heap allocation alone cannot explain the
differences in these three tests.

The process medians for trees ranged from 0.75 to 1.10 ms for Turbolight
and from 0.95 to 1.24 ms for Go. For maps, the ranges were 1.68 to
2.11 ms and 1.29 to 2.04 ms respectively. The ranges overlap in both tests.

## First call in milliseconds

| Test | Turbolight | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: |
| numeric | 1.437 | 1.450 | 2.467 | 3.235 |
| escape | 1.418 | 1.476 | 8.395 | 5.149 |
| returns | 1.417 | 1.439 | 8.841 | 5.237 |
| wide | 1.439 | 10.055 | 9.494 | 9.972 |
| nested | 1.420 | 10.164 | 14.718 | 8.845 |
| paths | 7.112 | 15.971 | 20.174 | 18.179 |
| composition | 1.535 | 1.449 | 22.120 | 11.049 |
| mutation | 1.501 | 1.442 | 16.880 | 8.655 |
| publication | 3.638 | 27.436 | 15.546 | 13.665 |
| arrays | 0.334 | 0.212 | 6.061 | 1.411 |
| trees | 0.176 | 0.166 | 0.736 | 0.955 |
| maps | 0.470 | 0.246 | 1.151 | 0.804 |
| matrix | 0.151 | 0.037 | 4.973 | 1.675 |

## Resource use for conditional publication

The allocation probe uses 1,000 iterations. TL measures only the young
generation. Go measures the total bytes that it allocates on the heap.
A dash indicates that the suite does not measure that value.
Build times include one invocation and can depend on the build cache.

| Configuration | Startup (ms) | Peak RSS (MiB) | Build (ms) | Package (MiB) | Go allocations | Go bytes | TL young bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ordinary | 11.96 | 17.4 | 1508.3 | 33.10 | — | — | 44096 |
| private | 10.74 | 14.8 | 1393.4 | 33.10 | — | — | 100 |
| default | 10.90 | 14.8 | 1481.1 | 33.10 | — | — | 112 |
| Go | 1.98 | 8.5 | 166.4 | 2.32 | 1000 | 16000 | — |
| Go-noinline | 1.98 | 10.3 | 160.7 | 2.33 | 1000 | 16000 | — |
| Go-explicit | 1.90 | 2.0 | 176.3 | 2.32 | 2 | 32 | — |
| Node | 35.71 | 59.0 | — | 145.88 | — | — | — |
| Bun | 9.65 | 43.9 | — | 102.42 | — | — | — |
