# Private calls from Ignition bytecode

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

This comparison uses the saved compiler at `40a5d9f` and the new bytecode analysis on the same
V8 revision (`085d36ab1dac`). Both builds use the frozen profile on Linux x64,
AMD Ryzen 9 5950X, Node.js 26.15.0, Bun 1.4.5, Go 1.26.8 and TypeScript
7.1.1-rc. This is a local regression check. All arrows read **before → after**
and bracketed intervals give **median [minimum–maximum]**.

Across 18 workload and policy pairs, 16 images kept their size. The
default `composition` image shrank by 231 bytes and the private `escape`
image by 94 bytes. Allocation probes matched on all 18 pairs. Steady-state
ranges overlapped in every pair. Default median times varied from 1.9%
faster to 1.4% slower. These samples do not establish a general speedup.

## Compilation

[build_times.py](build_times.py) completed a one-round check.
The paired measurements below reuse its generator, rotation and
`compile_app` routine for three rounds per compiler. Each helper multiplies
a number by a different constant. The entry calls every helper once.
The second layout moves each helper to its own module with one direct
import from the entry. Each cold build starts with an empty user cache.
Each warm build starts a fresh process in the same directory after deleting
the output. The OS page cache is shared. Build times in ms exclude the
separate result check using `[2,0.25]`.

![Build times against helper count for both module layouts](../../docs/bytecode-builds.svg)

| Helpers / modules | TS bytes | Cold before | Cold after | Warm before | Warm after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 / 1 | 140 | 541 [491–569] | 491 [485–509] | 502 [493–509] | 486 [480–487] |
| 32 / 1 | 2379 | 564 [557–596] | 548 [512–605] | 557 [544–575] | 550 [534–609] |
| 128 / 1 | 9474 | 761 [705–779] | 667 [649–759] | 743 [680–774] | 708 [627–738] |
| 512 / 1 | 38658 | 1390 [1365–1605] | 1377 [1342–1483] | 1389 [1370–1614] | 1332 [1319–1436] |
| 1 / 2 | 165 | 501 [487–510] | 509 [481–529] | 495 [479–536] | 514 [491–522] |
| 32 / 33 | 3224 | 936 [897–993] | 923 [898–967] | 891 [868–963] | 975 [820–1015] |
| 128 / 129 | 12968 | 2517 [2288–2854] | 2234 [1967–2480] | 2325 [2289–2508] | 2252 [2109–2274] |

In one module, the new cold marginal cost rose from 1.24 ms per helper
over 32–128 helpers to 1.85 ms over 128–512. The warm marginal cost
held near 1.64 ms. At 512 helpers both cold and warm ranges overlap
the baseline. The cold rise warrants watching on larger inputs.

Across direct imports the new cold marginal cost was 13.34 then 13.66 ms
per additional module, compared with 14.03 then 16.47 ms before. The
largest cold median fell from 2,517 to 2,234 ms, with overlapping ranges.
These modules are siblings. A deep chain can still cause repeated
[transitive binding work](../../ROADMAP.md#compilation-and-image-loading).

The image column reports `app.tli` bytes, identical between compilers at
each size. RSS columns give the highest process peak across cold and warm
runs. The [wait4 wrapper](measure.c) records the largest individual
peak in the compiler process tree. Concurrent processes can use more in
total. Runner RSS comes from a separate process.

| Helpers / modules | Cold ms/helper | Image B | Compiler MiB | Runner MiB |
| --- | ---: | ---: | ---: | ---: |
| 1 / 1 | 541.25 → 491.13 | 3551 | 95.1 → 94.2 | 13.3 → 13.6 |
| 32 / 1 | 17.62 → 17.14 | 42789 | 97.4 → 96.2 | 13.5 → 13.6 |
| 128 / 1 | 5.94 → 5.21 | 165581 | 104.3 → 101.7 | 13.7 → 13.9 |
| 512 / 1 | 2.72 → 2.69 | 662454 | 130.1 → 126.6 | 14.7 → 14.6 |
| 1 / 2 | 500.96 → 509.35 | 5097 | 95.7 → 94.1 | 13.5 → 13.5 |
| 32 / 33 | 29.25 → 28.84 | 90590 | 101.3 → 100.2 | 13.7 → 13.8 |
| 128 / 129 | 19.67 → 17.45 | 356918 | 109.9 → 114.3 | 14.2 → 14.3 |

Compiler peak RSS rose by 4.4 MiB on the largest graph and fell by
3.5 MiB on the largest single file. Runner peaks stayed within 0.3 MiB
of the previous measurements at each size.

## Runtime

[run.py](run.py) ran the nine fixtures for three rounds, including Node,
Bun and the equivalent Go programs. A repeat with the final compiler used
the same invocation and timing routines to rotate the two Turbolight
versions and policies over five rounds. Each used its matching runner.
All emitted JS modules matched byte for byte between compilers. All timed
calls matched the Node results and kept the native entry. **Default**
allows inlining. **Private** uses `--no-inline` with scalar calls enabled.

### First call

Elapsed ms inside the runner for the first 1,000,000 iterations.

| Workload | Default before | Default after | Private before | Private after |
| --- | ---: | ---: | ---: | ---: |
| escape | 1.42 [1.40–1.47] | 1.42 [1.40–1.65] | 1.61 [1.49–2.08] | 1.49 [1.46–2.11] |
| returns | 1.48 [1.40–1.55] | 1.43 [1.42–1.46] | 1.55 [1.41–1.67] | 1.81 [1.46–2.26] |
| composition | 1.42 [1.41–1.51] | 1.46 [1.41–1.54] | 4.17 [3.91–5.23] | 4.03 [3.99–6.09] |
| paths | 7.15 [7.02–7.31] | 7.08 [6.94–7.39] | 7.27 [7.07–7.41] | 7.22 [7.00–7.38] |
| nested | 1.45 [1.43–1.46] | 1.45 [1.41–1.46] | 1.67 [1.44–2.30] | 1.73 [1.54–2.52] |
| wide | 1.44 [1.40–1.44] | 1.44 [1.40–1.46] | 1.64 [1.42–2.28] | 1.56 [1.44–2.35] |
| mutation | 1.44 [1.42–1.50] | 1.45 [1.42–1.47] | 2.22 [2.14–2.46] | 2.68 [2.21–2.74] |
| chain-direct | 1.19 [1.16–1.27] | 1.23 [1.17–1.33] | 11.98 [11.53–17.50] | 13.02 [11.36–19.48] |
| publication | 3.45 [3.41–3.51] | 3.57 [3.40–3.64] | 3.36 [3.31–3.66] | 3.45 [3.38–3.55] |

### Steady state

After the first call and two warm-ups, each process timed seven calls
of 10,000,000 iterations. Each sample is the median of those seven in ms.

| Workload | Default before | Default after | Private before | Private after |
| --- | ---: | ---: | ---: | ---: |
| escape | 14.38 [14.26–14.43] | 14.24 [14.09–14.52] | 16.48 [14.97–20.37] | 14.99 [14.74–16.38] |
| returns | 14.31 [14.22–14.49] | 14.34 [14.14–14.47] | 15.43 [14.97–15.97] | 15.55 [15.21–15.93] |
| composition | 14.51 [14.16–14.64] | 14.71 [14.41–14.90] | 41.30 [39.35–46.95] | 41.87 [40.31–43.77] |
| paths | 70.79 [70.18–71.41] | 70.30 [69.99–71.85] | 71.69 [71.19–73.07] | 71.36 [70.96–71.70] |
| nested | 14.50 [14.16–14.60] | 14.37 [14.18–14.68] | 16.02 [14.84–19.15] | 15.62 [15.13–23.74] |
| wide | 14.28 [14.18–14.56] | 14.29 [14.03–14.44] | 15.30 [14.99–16.75] | 15.39 [15.10–15.49] |
| mutation | 14.32 [14.16–14.52] | 14.27 [14.23–14.36] | 22.55 [22.10–23.13] | 22.92 [22.30–25.53] |
| chain-direct | 12.01 [11.83–12.33] | 12.17 [11.80–12.61] | 95.76 [94.95–98.03] | 93.86 [91.88–100.05] |
| publication | 34.33 [34.15–35.42] | 33.67 [33.45–34.85] | 33.14 [32.77–34.23] | 33.17 [32.96–33.63] |

### Other runtimes

Each cell gives **first / steady** medians in ms for the same iteration
counts. Go uses its standard optimizing build. The engine comparisons
and the paired Turbolight measurements ran separately.

| Workload | Current default | Node | Bun | Go |
| --- | ---: | ---: | ---: | ---: |
| escape | 1.42 / 14.24 | 9.03 / 14.26 | 5.15 / 14.55 | 1.45 / 14.45 |
| returns | 1.43 / 14.34 | 7.87 / 14.31 | 5.26 / 14.27 | 1.52 / 14.15 |
| composition | 1.46 / 14.71 | 18.19 / 110.44 | 9.42 / 13.98 | 1.44 / 14.26 |
| paths | 7.08 / 70.30 | 18.77 / 108.90 | 13.77 / 69.65 | 15.43 / 154.46 |
| nested | 1.45 / 14.37 | 13.57 / 58.36 | 8.69 / 14.30 | 9.12 / 93.21 |
| wide | 1.44 / 14.29 | 9.23 / 14.21 | 9.26 / 14.36 | 9.76 / 98.73 |
| mutation | 1.45 / 14.27 | 11.85 / 56.83 | 6.68 / 14.14 | 1.44 / 13.93 |
| chain-direct | 1.23 / 12.17 | 9.85 / 51.68 | 3.03 / 9.87 | 0.76 / 7.26 |
| publication | 3.57 / 33.67 | 12.62 / 71.09 | 10.96 / 61.41 | 23.18 / 189.19 |

### Startup

Launch measures wall time through exit for a separate one-iteration
process, including initialization and loading. Load is the runner's
`load_us` interval within that process. Neither interval enters the
in-process timings above.

| Workload | Default launch ms | Default load µs | Private launch ms | Private load µs |
| --- | ---: | ---: | ---: | ---: |
| escape | 9.55 → 9.55 | 574 → 610 | 9.96 → 8.59 | 625 → 551 |
| returns | 11.10 → 8.73 | 554 → 545 | 8.79 → 9.00 | 533 → 536 |
| composition | 9.00 → 10.34 | 647 → 724 | 9.51 → 9.15 | 668 → 571 |
| paths | 9.59 → 9.67 | 620 → 647 | 9.20 → 8.80 | 639 → 571 |
| nested | 10.69 → 9.98 | 610 → 640 | 10.35 → 9.97 | 667 → 606 |
| wide | 8.43 → 9.02 | 519 → 588 | 9.08 → 9.69 | 579 → 615 |
| mutation | 9.55 → 8.89 | 602 → 590 | 10.29 → 9.63 | 631 → 596 |
| chain-direct | 8.98 → 9.82 | 609 → 675 | 9.30 → 8.87 | 645 → 622 |
| publication | 9.93 → 8.62 | 623 → 565 | 9.66 → 8.27 | 575 → 554 |

### Storage and memory

Each group shows image bytes, driver peak RSS for the measured build,
and median peak RSS of the five batch processes. All images mapped
540,272 KiB with execute permission just after loading, including the
runtime and virtual reservations. These mappings are distinct from
resident pages and from the image file.

| Workload | Default B | Compiler MiB | Runner MiB | Private B | Compiler MiB | Runner MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| escape | 4567 → 4567 | 94.2 → 93.9 | 13.2 → 13.3 | 4727 → 4633 | 94.5 → 94.1 | 13.0 → 13.2 |
| returns | 4921 → 4921 | 94.0 → 93.6 | 13.1 → 13.2 | 4905 → 4905 | 94.5 → 93.0 | 13.2 → 13.4 |
| composition | 10903 → 10672 | 96.3 → 93.9 | 13.2 → 13.4 | 10663 → 10663 | 94.7 → 94.8 | 13.1 → 13.3 |
| paths | 7001 → 7001 | 95.8 → 94.6 | 13.1 → 13.4 | 6976 → 6976 | 95.4 → 94.0 | 13.3 → 13.2 |
| nested | 5262 → 5262 | 95.2 → 93.4 | 13.2 → 13.2 | 5310 → 5310 | 94.0 → 93.9 | 13.1 → 13.2 |
| wide | 7764 → 7764 | 95.5 → 94.2 | 13.1 → 13.2 | 7054 → 7054 | 95.9 → 93.0 | 13.2 → 13.3 |
| mutation | 7051 → 7051 | 95.2 → 93.4 | 13.3 → 13.2 | 7157 → 7157 | 94.0 → 93.5 | 13.2 → 13.2 |
| chain-direct | 8893 → 8893 | 94.7 → 94.8 | 13.1 → 13.3 | 8531 → 8531 | 95.8 → 93.6 | 16.0 → 16.3 |
| publication | 9101 → 9101 | 95.5 → 93.4 | 13.2 → 13.4 | 9187 → 9187 | 94.5 → 94.0 | 13.3 → 13.5 |

A separate 1,000-iteration probe recorded identical young allocation
deltas for both compilers. Most measured 12 B. The exceptions were
`chain-direct` at 24,000 B with inlining disabled and `publication`
at 112 B by default and 100 B with inlining disabled. This counter
measures allocation area movement, so it cannot estimate total live
heap. Tracked ArrayBuffer bytes stayed at zero. No private region was
reported on these workloads.
