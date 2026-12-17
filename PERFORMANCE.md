# Performance

This is the current reproducible performance report. Historical milestone
comparisons and optimization-specific experiments remain in
[`benchmarks/optimization/RESULTS.md`](benchmarks/optimization/RESULTS.md).

The tables below predate [profile-guided runtime layout](benchmarks/optimization/RESULTS.md#profile-guided-runtime-layout).
That comparison reports the effect of function ordering on peak RSS and timing.

## Environment

We measured Turbolight, Go, Node and Bun on 16 December 2026 on Linux 7.0.0-44-generic, AMD Ryzen 9 5950X
(four visible CPUs), V8 `085d36ab1dac861a8212575aa8d5bc9b5598d4f8`, Node.js
26.15.0, Bun 1.4.5 and Go 1.26.8. Compiler revision: `47c50cfff6684a5389d1e0eabd7eb41678e7d204`.

On 17 December 2026 we measured scriptc 0.6.0 on the same machine using
the original 46 workloads. Their TypeScript sources were unchanged at
`70f5a7d`. For the 44 supported workloads, every result in the timed
batches, including warm-ups and validation calls, matched the saved
Turbolight outputs. Small timing differences
may reflect variation between days.

For the additional `array-private-update` workload, we ran all engines
together for seven rounds on 17 December using the local Turbolight
build at `70f5a7d` with pre-existing local changes to the V8 patch.

To repeat the comparisons together, [install scriptc](benchmarks/optimization/README.md#run-the-suite)
and run the following commands.

```sh
python3 benchmarks/optimization/run.py --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-standard.json
python3 benchmarks/optimization/run.py --diagnostics --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-diagnostics.json
```

The JSON files used for this report are generated artifacts and are not
committed. Re-run the commands to refresh the tables on another machine.

## Measurement protocol

- Each configuration runs in a fresh child process; benchmark processes are serialized.
- The runner records first-call time separately in JSON. Steady-state is the median of seven calls after warm-up, then the median across seven rounds.
- Turbolight, Node and Bun share the same emitted JavaScript functions. scriptc builds the original TypeScript with its default release settings. Go uses a separate implementation.
- `TL steady` is the normal Turbolight configuration.
- `Peak RSS` is the maximum resident set size of the benchmark child, not the Python runner. `benchmarks/optimization/measure.c` forks and immediately `execv`s the child, then calls `wait4(child, ..., &usage)`; `usage.ru_maxrss` therefore belongs only to the executed benchmark process.
- RSS includes the child runtime, module loading, initialization, warm-up and timed calls. It is not allocation size, private-region size, or steady-state live memory.
- RSS values are process maxima and can vary with shared mappings, allocator state, page reclamation and kernel accounting. Compare runs on the same machine and report the environment.
- Turbolight `young_bytes` and `ArrayBuffer` samples are separate diagnostics. They must not be interpreted as RSS or substituted for it.

## Standard workloads

Both tables show steady-state time in milliseconds and the median of seven process peaks in MiB. Bold marks the lowest displayed time and RSS in each row, including ties.

| Workload | TL steady | TL RSS | Go steady | Go RSS | Node steady | Node RSS | Bun steady | Bun RSS | scriptc steady | scriptc RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| numeric | 14.000 | 15.1 | 13.953 | 2.0 | 14.029 | 59.2 | 14.097 | 33.4 | **13.706** | **1.7** |
| arrays | **0.292** | 17.3 | 0.564 | 10.8 | 1.424 | 122.7 | 0.544 | 55.0 | 0.332 | **5.9** |
| trees | 0.373 | 15.7 | 0.809 | 7.2 | 0.645 | 93.1 | 0.415 | 52.9 | **0.176** | **2.9** |
| maps | 1.595 | 29.8 | 1.225 | 6.9 | 1.872 | 85.1 | 1.515 | 65.3 | **0.300** | **2.5** |
| matrix | 0.230 | 18.4 | 0.205 | 5.0 | 0.422 | 64.0 | 0.716 | 38.7 | **0.059** | **2.0** |
| publication | **36.252** | 15.1 | 192.061 | 8.9 | 73.684 | 61.2 | 63.361 | 44.1 | 41.801 | **1.7** |
| mutation | **13.852** | 15.2 | 13.979 | 2.0 | 59.093 | 61.1 | 13.984 | 44.1 | 464.725 | **1.7** |
| composition | 14.259 | 15.1 | 14.014 | 2.1 | 108.334 | 61.4 | **13.927** | 44.7 | 82.679 | **1.7** |
| paths | **68.220** | 15.1 | 152.706 | 2.0 | 110.522 | 61.2 | 70.222 | 44.2 | 133.069 | **1.7** |
| nested | **14.035** | 15.1 | 91.985 | 2.0 | 59.682 | 61.2 | 14.039 | 43.6 | 76.816 | **1.7** |
| wide | 13.929 | 15.1 | 96.491 | 2.0 | 13.925 | 60.7 | 13.935 | 43.7 | **13.778** | **1.7** |
| escape | 13.991 | 15.0 | 13.908 | 2.0 | 13.935 | 60.1 | 13.997 | 41.7 | **13.810** | **1.7** |
| returns | 13.955 | 15.2 | 14.169 | 2.0 | 13.980 | 60.6 | 13.973 | 40.7 | **13.856** | **1.7** |

## Diagnostic workloads

A dash means scriptc 0.6.0 rejected the unchanged fixture with `SC1090`.
Both `array-alloc` and `array-touch` index a module-level typed array
that scriptc treats as potentially undefined.

| Workload | TL steady | TL RSS | Go steady | Go RSS | Node steady | Node RSS | Bun steady | Bun RSS | scriptc steady | scriptc RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| array-alloc | 0.396 | 38.7 | 0.116 | **12.8** | **0.006** | 53.9 | 0.248 | 43.4 | — | — |
| array-touch | 0.995 | 77.7 | **0.110** | **14.8** | 1.016 | 116.4 | 0.131 | 55.3 | — | — |
| array-reuse | **0.279** | 17.6 | 0.314 | 4.0 | 0.305 | 62.4 | 0.378 | 35.9 | 0.305 | **3.9** |
| array-fill | **0.092** | 17.5 | 0.127 | 4.1 | 0.116 | 62.1 | 0.190 | 36.6 | 0.124 | **3.9** |
| array-sum | **0.178** | 17.4 | 0.179 | 4.0 | 0.422 | 61.7 | 0.183 | 37.0 | 0.180 | **3.9** |
| array-copy | 0.074 | 19.3 | 0.221 | 6.4 | 0.118 | 64.1 | 0.127 | 39.3 | **0.045** | **5.9** |
| array-reuse-zero | **0.311** | 17.3 | 0.438 | 4.0 | 0.352 | 62.4 | 0.414 | 36.4 | 0.356 | **3.9** |
| array-mirror | 0.352 | 17.2 | 0.491 | 10.7 | 1.513 | 123.5 | 0.722 | 61.0 | **0.350** | **5.9** |
| array-private-reverse | 0.431 | 17.3 | 0.409 | 10.8 | 1.545 | 123.2 | 0.532 | 56.9 | **0.342** | **5.9** |
| array-private-partial | 0.313 | 17.2 | 0.335 | 10.2 | 1.266 | 122.9 | 0.330 | 47.5 | **0.283** | **5.9** |
| array-private-f32 | **0.312** | 16.1 | 0.364 | 6.9 | 0.870 | 91.7 | 0.435 | 49.7 | 0.331 | **3.9** |
| array-private-i16 | 0.271 | 15.6 | 0.289 | 6.8 | 0.626 | 76.3 | 0.619 | 47.4 | **0.195** | **2.4** |
| array-private-pair | 0.410 | 18.3 | 0.546 | 7.2 | 2.143 | 127.4 | 0.623 | 59.7 | **0.390** | **7.1** |
| array-private-publish | **0.283** | 17.2 | 0.532 | 10.6 | 1.421 | 122.8 | 0.461 | 60.7 | 0.349 | **5.9** |
| array-private-update | **0.309** | 16.8 | 0.631 | 9.2 | 1.583 | 121.2 | 0.642 | 60.9 | 0.405 | **5.9** |
| array-scale | 0.070 | 19.4 | 0.189 | 6.4 | 0.120 | 64.2 | 0.123 | 39.3 | **0.042** | **5.9** |
| array-add | 0.110 | 21.5 | 0.300 | 8.3 | 0.122 | 66.3 | 0.146 | 41.2 | **0.056** | **7.9** |
| array-dot | **0.179** | 19.4 | 0.191 | 6.3 | 0.966 | 63.7 | 0.187 | 39.0 | 0.187 | **5.9** |
| array-stride | 0.030 | 17.4 | 0.032 | 4.0 | 0.039 | 61.5 | 0.032 | 37.0 | **0.023** | **3.9** |
| array-interleave | 0.108 | 21.5 | 0.221 | 8.3 | 0.200 | 66.1 | 0.180 | 41.4 | **0.079** | **7.9** |
| array-backward | **0.081** | 17.5 | 0.139 | 4.0 | 0.295 | 62.2 | 0.272 | 36.7 | 0.169 | **3.9** |
| array-rows | **0.153** | 17.2 | 0.224 | 4.0 | 0.214 | 62.8 | 0.433 | 36.5 | 0.208 | **3.9** |
| array-f32 | 0.092 | 17.4 | 0.198 | 4.0 | 0.172 | 62.2 | 0.166 | 37.5 | **0.042** | **3.9** |
| array-mixed | **0.161** | 16.9 | 0.195 | 3.7 | 0.228 | 62.0 | 0.233 | 37.4 | 0.204 | **3.4** |
| array-clamp | 0.276 | 16.2 | 0.523 | 2.8 | 0.332 | 60.7 | 0.284 | 36.5 | **0.225** | **2.6** |
| matrix-kernel | 0.161 | 15.7 | 0.275 | 2.2 | 0.378 | 61.4 | 0.661 | 35.4 | **0.050** | **2.0** |
| trees-8 | 0.006 | 15.0 | 0.019 | 2.4 | 0.012 | 57.8 | 0.028 | 32.6 | **0.005** | **1.9** |
| trees-10 | 0.022 | 15.1 | 0.074 | 3.7 | 0.032 | 62.1 | 0.046 | 38.4 | **0.018** | **1.9** |
| trees-11 | 0.045 | 15.1 | 0.143 | 5.2 | 0.064 | 62.5 | 0.081 | 41.7 | **0.024** | **2.0** |
| trees-14 | 0.365 | 15.6 | 0.800 | 7.2 | 0.578 | 93.0 | 0.389 | 53.2 | **0.173** | **2.9** |
| trees-15 | 0.742 | 16.1 | 1.716 | 7.5 | 1.187 | 113.1 | 1.151 | 55.5 | **0.363** | **3.9** |
| trees-16 | 1.483 | 17.1 | 3.663 | 7.6 | 2.651 | 151.8 | 3.062 | 63.1 | **0.702** | **5.9** |
| trees-17 | 2.949 | 19.1 | 9.940 | 15.3 | 6.498 | 188.7 | 6.762 | 99.0 | **1.484** | **9.9** |
| trees-18 | 12.904 | 104.8 | 19.207 | 28.1 | 11.180 | 255.6 | 14.137 | 178.8 | **2.907** | **17.9** |

## Interpretation

Peak RSS is reported to expose process footprint and first-touch effects,
not to claim that all resident pages are attributable to the benchmark
allocation. For optimization-specific conclusions, use the historical
tables in `benchmarks/optimization/RESULTS.md` together with the managed,
zeroed and reuse controls. Do not subtract RSS values to estimate allocator
cost.
