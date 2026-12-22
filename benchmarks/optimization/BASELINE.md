# Performance diagnostics at `9538dd4`

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

See the [December 16–17 report](COMPARISON.md) for the comparison
with scriptc. The historical runs below predate that comparison.

Controlled development measurements, 15 December 2026. Linux x64
(`7.0.0-44-generic`), AMD Ryzen 9 5950X, four visible CPUs. The V8 checkout
at `085d36ab1dac861a8212575aa8d5bc9b5598d4f8` matched `patches/v8.patch`.
We used the existing release binaries, Node.js 26.15.0, Bun 1.4.5 and
Go 1.26.8 (`GOAMD64=v1`). Versions were held fixed, not refreshed for
publication. No compiler or runtime changes were made for this experiment.

## Original suite

Times in milliseconds, lower is better. First is the default Turbolight
first call, usually at a smaller size. All other engine columns are
steady-state medians across seven processes, each contributing the median
of seven calls after warm-up. IQR is the inclusive interquartile range of
the seven Turbolight process medians. Young is bytes at the separate small
probe size, **not** bytes per steady call. See [inputs and commands](README.md#performance-diagnostics).

| Workload | First | Turbolight | IQR | Go | Node | Bun | Young |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| numeric | 1.401 | 13.835 | 0.070 | 14.054 | 13.931 | 14.083 | 12 |
| arrays | 0.278 | 1.582 | 0.088 | 0.473 | 1.335 | 0.479 | 124 |
| trees | 0.038 | 0.362 | 0.022 | 0.755 | 0.773 | 0.515 | 12 |
| maps | 0.294 | 1.574 | 0.122 | 1.360 | 1.811 | 1.708 | 13,376 |
| matrix | 0.135 | 0.587 | 0.066 | 0.204 | 0.510 | 0.733 | 348 |
| publication | 3.600 | 35.506 | 0.354 | 181.384 | 71.577 | 62.012 | 112 |
| mutation | 1.410 | 13.937 | 0.304 | 14.056 | 58.198 | 13.964 | 12 |
| composition | 1.425 | 14.125 | 0.420 | 14.201 | 108.086 | 14.127 | 12 |
| paths | 6.899 | 68.416 | 0.816 | 152.442 | 105.365 | 69.004 | 12 |
| nested | 1.429 | 13.888 | 0.120 | 90.431 | 55.751 | 13.817 | 12 |
| wide | 1.418 | 14.053 | 0.107 | 96.213 | 14.094 | 14.108 | 12 |
| escape | 1.422 | 13.904 | 0.183 | 13.834 | 13.878 | 13.931 | 12 |
| returns | 1.436 | 13.978 | 0.140 | 13.924 | 13.960 | 13.910 | 12 |

The scalar recurrence is within 2% of Go. The largest slowdowns relative
to Go are `arrays` (3.34 times the wall time) and `matrix` (2.88 times).
The latter still beats Bun. These comparisons describe this machine and
these inputs, not an engine ranking.

## Buffer and loop controls

Separate seven-round run including the checkout's d8 (V8 16.1.0 candidate).
`arrays` and `matrix` were remeasured here so that comparisons within this
table share the same protocol. Times are milliseconds. Faults are median
minor faults for the entire Turbolight timed process, not per call.

| Workload | First | Turbolight | IQR | Go | Node | Bun | d8 | Faults |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.312 | 1.723 | 0.043 | 0.416 | 1.389 | 0.447 | 1.435 | 17,070 |
| matrix | 0.108 | 0.587 | 0.019 | 0.192 | 0.425 | 0.714 | 0.636 | 1,892 |
| array-alloc | 0.075 | 0.434 | 0.011 | 0.105 | 0.006 | 0.271 | 0.018 | 7,128 |
| array-touch | 0.223 | 1.133 | 0.079 | 0.073 | 1.114 | 0.082 | 1.118 | 17,072 |
| array-reuse | 0.218 | 0.587 | 0.026 | 0.313 | 0.311 | 0.387 | 0.311 | 1,639 |
| array-fill | 0.151 | 0.276 | 0.009 | 0.126 | 0.119 | 0.189 | 0.116 | 1,656 |
| array-sum | 0.038 | 0.305 | 0.039 | 0.183 | 0.418 | 0.185 | 0.188 | 1,642 |
| array-copy | 0.190 | 0.309 | 0.031 | 0.215 | 0.124 | 0.133 | 0.117 | 2,156 |
| array-scale | 0.164 | 0.262 | 0.009 | 0.219 | 0.126 | 0.143 | 0.122 | 2,151 |
| array-add | 0.173 | 0.315 | 0.014 | 0.299 | 0.123 | 0.158 | 0.149 | 2,665 |
| array-dot | 0.041 | 0.285 | 0.004 | 0.184 | 0.965 | 0.189 | 0.182 | 2,154 |
| array-stride | 0.011 | 0.036 | 0.008 | 0.033 | 0.039 | 0.031 | 0.031 | 1,638 |
| matrix-kernel | 0.028 | 0.523 | 0.015 | 0.263 | 0.354 | 0.656 | 0.566 | 1,171 |

**Fresh storage matters.** Reuse cuts the two-loop median by 66%. The
fresh and page-write workloads each incur about 17,070 minor faults,
versus 1,639 for reuse. After roughly 1,110 startup faults, that is close
to the 15,872 pages written by 31 full-size 2 MiB buffers at 4 KiB per
page. Peak RSS falls from 77 to 17 MiB with reuse. This supports a
first-touch cost, not a particular allocator implementation or an exact
time breakdown. The allocation-only test misses much of it.

**Reuse does not close the gap.** The reused two-loop workload still
takes 1.88 times Go's time and 1.89 times d8's. Fill and ordered sum are
both slower than Go, but addition is close. The flat-index matrix kernel
takes about twice Go's time. This is not a clean subtraction from `matrix`:
input initialization, output lifetime and Go indexing differ. JITs can
also specialize the identities of module-level arrays; these results do
not predict performance on arbitrary input views.

## Recursive capacity boundaries

Steady milliseconds. Control disables unboxed calls but keeps inlining.
First and probe calls now use the same depth as steady calls.

| Depth | Turbolight | IQR | Control | Control IQR | Go | Node | Bun | d8 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 0.0056 | 0.0011 | 0.0274 | 0.0036 | 0.0203 | 0.0136 | 0.0212 | 0.0240 |
| 10 | 0.0218 | 0.0018 | 0.0368 | 0.0013 | 0.0682 | 0.0314 | 0.0436 | 0.0300 |
| 11 | 0.0519 | 0.0005 | 0.0651 | 0.0057 | 0.1507 | 0.0684 | 0.0829 | 0.0650 |
| 14 | 0.3589 | 0.0131 | 0.5832 | 0.0790 | 0.7287 | 0.6309 | 0.3801 | 0.5660 |
| 15 | 1.5396 | 0.0894 | 1.3582 | 0.0664 | 1.5737 | 1.1763 | 1.3821 | 0.9960 |
| 16 | 3.5708 | 1.5266 | 2.8541 | 0.4949 | 3.8327 | 2.5784 | 3.1895 | 2.3100 |
| 17 | 6.4451 | 0.9888 | 6.0933 | 0.6108 | 8.7268 | 5.3420 | 7.0688 | 5.7680 |
| 18 | 11.3062 | 0.6123 | 11.1853 | 1.0499 | 19.3956 | 11.7127 | 15.1189 | 9.8320 |

Depth 11 exceeds 32 KiB but still benefits from the retry. At depth 14
the default is 38% faster than the control by elapsed time. At 15 it is
13% slower. Dispersion is large beyond 15; do not infer a fixed penalty.
The private path uses 16 bytes per node plus an initial 8-byte offset.
Depth 15 cannot fit in 512 KiB. Even without retries, depth 18 needs
1,572,863 calls (build, sum including nulls, and wrapper), beyond the
1,048,576-call budget. These are deductions from the emitter and fixture,
not measured fallback counts. Native attachment survived every call.

## Generated code and next experiment

One separate `perf stat` replay per engine, in millions of events for the
whole process. Each cell is Turbolight / Go. These include startup and
validation, not just the hot loop. Use them as supporting evidence only.

| Workload | Cycles | Instructions | Branches | Branch misses |
| --- | ---: | ---: | ---: | ---: |
| arrays | 289 / 228 | 355 / 211 | 98 / 39 | 2.86 / 1.37 |
| array-reuse | 121 / 64 | 241 / 194 | 74 / 34 | 0.42 / 0.17 |
| matrix | 116 / 55 | 246 / 75 | 68 / 12 | 0.47 / 0.25 |
| matrix-kernel | 140 / 53 | 236 / 186 | 65 / 26 | 0.36 / 0.24 |

The [disassembler](README.md#inspecting-code-and-hardware-counters) reports
1,700 bytes of instructions for `arrays.run`, 1,676 for `array-reuse`,
4,900 for `matrix` and 3,228 for `matrix-kernel`. These are entry sizes,
not deployment sizes. In the unrolled `matrix` inner loop, each update
forms two floating-point indices. For both, `vcvttsd2siq` converts to an
integer, `vcvtqsi2sd` converts back, `vucomisd` and branches check an exact
conversion, then a comparison and branch check bounds. The row products
are already outside this sequence. The `arrays` loops similarly convert
and check the induction variable. In `go tool objdump -s '^main.run$'` on
the original Go matrix binary, row checks precede a seven-instruction
inner loop: load, multiply, add, store, integer increment, compare, branch.

**Next: test integer induction and index ranges before SIMD.** Start with
`matrix`, `matrix-kernel`, `array-fill` and `array-reuse`. Check that the
conversions actually disappear and compare against this compiler, not
just Go. Require proof or guards for the range and backing-store facts;
retain the original semantics for fractional limits and invalid accesses.
Track fresh storage separately. Reuse here is a diagnostic control, not
permission to recycle observable JavaScript buffers. Region work remains
justified at depths 15–17 but cannot solve the independent work limit.
