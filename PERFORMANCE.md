# Performance

How long does a call take after warm-up, and how much memory does the
process use? We measured both across **13 standard workloads** and
**34 diagnostics** on an AMD Ryzen 9 5950X in December 2026.

[Standard workloads](#standard-workloads) · [Diagnostics](#diagnostic-workloads) · [Method](#measurement-protocol) · [Reproduce](#reproduce-the-report)

These results predate [profile-guided runtime layout](benchmarks/optimization/RESULTS.md#profile-guided-runtime-layout).
See the [tree example](README.md#performance) for first-call timings.

## Standard workloads

**Read across each row.** The darkest cell marks the lowest displayed
value, including ties. Other colors group results by their ratio to
that value. For example, 2× means twice the time or memory. Small gaps can reflect run-to-run
variation. Expand the tables for copyable numbers.

### Time per call

The [workloads](benchmarks/optimization/README.md#workloads) vary in how
much work they do. On `publication`, most iterations skip both calls that
could save an object. Turbolight took **36.252 ms** and Go took **192.061 ms**.
On `maps`, which inserts keys and reads them in reverse, scriptc took
**0.300 ms** and Turbolight took **1.595 ms**.

![Steady-state milliseconds for 13 workloads. Turbolight has the lowest time on arrays, publication, mutation, paths and nested.](docs/standard-time.svg)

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

![Median peak process memory. scriptc has the lowest peak RSS in all 13 rows.](docs/standard-rss.svg)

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

## Diagnostic workloads

The [diagnostic guide](benchmarks/optimization/README.md#performance-diagnostics)
describes what each test changes. The charts show steady-state time.
Each group also includes a table of peak resident memory.

### Array allocation and reuse

`array-alloc` reads the length and last element of a fresh array.
`array-touch` also writes one double every 4 KiB. For Turbolight, the
median peak rose from **38.7 to 77.7 MiB**. A dash means scriptc 0.6.0
rejected the fixture with `SC1090` because it treats the module-level
typed array as potentially undefined.

We measured `array-private-update` separately with a [different local build](#environment).

![Array allocation and reuse times. Turbolight took 0.396 ms for allocation, 0.995 ms with writes and 0.279 ms for reuse.](docs/buffers-time.svg)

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

![Array and matrix kernel timings. Turbolight leads on dot, backward, rows and mixed.](docs/kernels-time.svg)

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
Turbolight's [4 MiB reusable region](ARCHITECTURE.md#reusable-regions).
Depth 18 triggers fallback. Time rose from **2.949 to 12.904 ms** and
peak RSS from **19.1 to 104.8 MiB**. The [controlled depth sweep](benchmarks/optimization/RESULTS.md#reusable-private-regions)
compares compiler revisions at the same depths.

![Tree timings by depth. scriptc was fastest at every measured depth. Turbolight trailed Node.js at depth 18.](docs/depth-time.svg)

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

- **Timing.** We ran one child process at a time, with a fresh process for
  each configuration in each round. After warm-up we took the median
  of seven calls, then the median across seven rounds. The JSON records
  first-call times separately.
- **Inputs.** Turbolight used its default optimizations. Node.js, Bun and
  Turbolight ran the same emitted JavaScript functions. scriptc compiled
  the original TypeScript with release defaults. Go used a separate
  implementation of each workload.
- **Memory.** [The measurement helper](benchmarks/optimization/measure.c)
  forks, immediately calls `execv` and reads the child's `ru_maxrss` with
  `wait4`. We report the median of seven process peaks. This includes the
  runtime, module loading, initialization, warm-up and measured calls.
  The Python runner is excluded.

## Interpretation

Peak RSS measures the process footprint over its lifetime. Shared mappings,
allocator state, page reclamation and kernel accounting all affect it.
Compare runs on the same machine. Subtracting two peaks cannot tell you
how many bytes an operation allocated or kept live.

For allocation questions, use the [managed, zeroed and reuse controls](benchmarks/optimization/README.md#configurations)
and [historical experiments](benchmarks/optimization/RESULTS.md).
Turbolight's `young_bytes` and `ArrayBuffer` samples measure different
parts of memory use from RSS.

## Environment

| Component | Version or configuration |
| --- | --- |
| Machine | AMD Ryzen 9 5950X, four visible CPUs, Linux 7.0.0-44-generic |
| Turbolight | `47c50cfff6684a5389d1e0eabd7eb41678e7d204` |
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

## Reproduce the report

[Set up the suite and install scriptc](benchmarks/optimization/README.md#run-the-suite).
Run the commands sequentially from the repository root.

```sh
python3 benchmarks/optimization/run.py --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-standard.json
python3 benchmarks/optimization/run.py --diagnostics --scriptc --private-buffers --rounds 7 \
  --json /tmp/turbolight-performance-diagnostics.json
```

The raw JSON files are local artifacts. To publish new measurements,
update the tables, environment and commentary here and in the
[README](README.md#performance). Regenerate the SVG charts from the
Markdown tables with Python 3.10 or later. No extra packages are required.

```sh
python3 scripts/plot_performance.py
```
