# Turbolight performance

On 22 December 2026 we ran the [16 default workloads](benchmarks/optimization/README.md#workloads)
at `da7bf70` with Turbolight's frozen profile, Go, Node.js, Bun and
scriptc. Each engine ran three times on the same machine. The
[December 16–17 report](benchmarks/optimization/COMPARISON.md) covers an
earlier compiler and additional diagnostic workloads.

[Steady state](#steady-state) · [Memory](#peak-memory) · [First call and launch](#first-call-and-launch) · [Builds](#compilation-and-loading) · [Reproduce](#reproduction)

## Steady state

The fastest engine depends on the work. On [maps](benchmarks/maps/fixture.ts),
scriptc inserted and read back 32,768 keys in **0.451 ms** and Turbolight
took 2.519 ms. On [mutation](benchmarks/mutation/fixture.ts), Turbolight
took **15.008 ms** and scriptc took 509.772 ms. On the plain `numeric`
loop all five engines' ranges overlapped.

Each row compares the time for the same work. Dark green marks the lowest
displayed median. Expand the tables for the numbers and the spread across
processes.

![Median steady call time in milliseconds by engine and workload](docs/throughput.svg)

<details>
<summary>Median steady call time in milliseconds</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.653 | 10.748 | 11.377 | 15.232 | 7.992 |
| chain-direct | 13.644 | 9.680 | 96.723 | 11.709 | 7.862 |
| chain-barrel | 14.247 | 11.498 | 112.629 | 13.572 | 7.809 |
| numeric | 14.993 | 15.061 | 14.795 | 15.653 | 14.778 |
| arrays | 0.325 | 1.212 | 1.871 | 0.763 | 0.425 |
| trees | 0.483 | 2.145 | 1.071 | 1.123 | 0.279 |
| maps | 2.519 | 2.922 | 3.515 | 4.318 | 0.451 |
| matrix | 0.409 | 0.380 | 0.535 | 0.907 | 0.101 |
| publication | 40.477 | 445.010 | 128.964 | 113.978 | 50.129 |
| mutation | 15.008 | 15.954 | 101.368 | 15.504 | 509.772 |
| composition | 15.046 | 15.082 | 184.684 | 15.543 | 102.255 |
| paths | 73.118 | 162.107 | 133.754 | 76.577 | 145.618 |
| nested | 15.294 | 101.743 | 84.255 | 14.925 | 95.950 |
| wide | 15.093 | 106.983 | 15.043 | 15.007 | 14.953 |
| escape | 14.849 | 14.834 | 14.976 | 15.043 | 14.689 |
| returns | 15.253 | 14.721 | 14.935 | 14.997 | 14.851 |

</details>

<details>
<summary>Range of process medians in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.470–13.783 | 10.178–11.168 | 10.804–13.909 | 13.653–15.528 | 7.973–8.006 |
| chain-direct | 13.464–14.230 | 8.703–9.809 | 92.207–97.726 | 11.179–14.010 | 7.681–7.889 |
| chain-barrel | 13.777–15.057 | 9.494–11.586 | 112.128–118.396 | 12.527–14.834 | 7.565–8.076 |
| numeric | 14.643–15.930 | 14.540–16.507 | 14.724–18.523 | 14.657–17.672 | 14.506–17.919 |
| arrays | 0.288–0.354 | 0.875–1.949 | 1.765–2.327 | 0.737–0.928 | 0.390–0.436 |
| trees | 0.473–0.523 | 1.581–2.335 | 0.805–1.232 | 0.538–1.129 | 0.263–0.364 |
| maps | 2.021–2.699 | 2.740–3.107 | 2.527–4.205 | 3.187–4.919 | 0.331–0.516 |
| matrix | 0.341–0.485 | 0.317–0.424 | 0.494–0.645 | 0.849–0.948 | 0.097–0.139 |
| publication | 38.761–41.768 | 386.929–514.106 | 104.094–133.342 | 111.149–118.311 | 48.682–51.938 |
| mutation | 14.762–16.018 | 15.242–17.335 | 88.937–116.430 | 15.131–15.721 | 500.414–530.036 |
| composition | 15.003–15.255 | 14.995–15.367 | 170.370–226.710 | 15.540–19.537 | 94.776–105.477 |
| paths | 72.119–74.391 | 161.751–165.068 | 133.297–136.482 | 71.865–76.827 | 143.364–149.837 |
| nested | 14.811–15.469 | 99.466–105.204 | 82.194–86.745 | 14.824–15.603 | 88.749–96.348 |
| wide | 14.860–15.386 | 103.417–113.325 | 14.741–15.394 | 14.846–15.094 | 14.763–15.749 |
| escape | 14.681–14.956 | 14.610–15.143 | 14.878–15.157 | 14.906–15.372 | 14.645–14.808 |
| returns | 15.139–15.964 | 14.585–14.845 | 14.901–15.574 | 14.744–15.061 | 14.823–15.260 |

</details>

**The implementation matters on `publication`.** Turbolight took
40.477 ms, scriptc took 50.129 ms and the ordinary Go version took
445.010 ms. A [Go control](benchmarks/publication/explicit/fixture.go)
that explicitly constructs the object only on the two publishing iterations
took **14.701 ms**. The chart uses the ordinary implementation. See
[deferred materialization](docs/calls.md#deferred-materialization) for
the compiler transformation.

## Peak memory

Median peak memory ranged from **1.8 to 5.9 MiB** for scriptc and
**13.0 to 28.1 MiB** for Turbolight. On all 16 workloads Turbolight
used more memory than scriptc and less than Node.js and Bun. Go used
less than Turbolight on 15. The explicit Go control also used less on
`publication`.

![Median process peak RSS in MiB by engine and workload](docs/peak-rss.svg)

<details>
<summary>Median peak RSS in MiB</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.1 | 2.0 | 56.6 | 33.7 | 1.8 |
| chain-direct | 13.1 | 2.2 | 58.8 | 34.0 | 1.8 |
| chain-barrel | 13.2 | 1.9 | 58.3 | 34.1 | 1.8 |
| numeric | 13.1 | 2.2 | 56.4 | 33.2 | 1.8 |
| arrays | 15.2 | 10.8 | 120.9 | 49.1 | 5.9 |
| trees | 13.4 | 8.0 | 90.9 | 56.2 | 2.9 |
| maps | 28.1 | 9.5 | 83.1 | 69.7 | 2.6 |
| matrix | 16.1 | 5.0 | 61.9 | 38.4 | 2.0 |
| publication | 13.5 | 22.8 | 59.0 | 45.3 | 1.8 |
| mutation | 13.4 | 1.9 | 58.8 | 41.7 | 1.8 |
| composition | 13.2 | 2.2 | 59.6 | 44.6 | 1.8 |
| paths | 13.1 | 2.2 | 59.1 | 44.3 | 1.8 |
| nested | 13.2 | 2.0 | 59.2 | 43.6 | 1.8 |
| wide | 13.3 | 2.0 | 58.3 | 43.6 | 1.8 |
| escape | 13.2 | 2.0 | 58.3 | 43.2 | 1.8 |
| returns | 13.0 | 2.0 | 58.5 | 40.0 | 1.8 |

</details>

RSS covers the entire timed process, including startup, runtime code,
heap and temporary memory. For allocation behavior, use the separate
[allocation probes](benchmarks/optimization/README.md#other-measurements). Image
sizes below exclude the shared [runtime distribution](docs/runtime.md#deployment-build).

## First call and launch

The first call runs after loading and uses a smaller input than a steady
call. The launch sample measures a separate process from start through
exit, including loading and a single `run(1, 0.25)`. Adding the two times
would count a call twice.

For example, Turbolight took 0.060 ms to build and sum a depth-10 tree
on the first call, compared with 0.083 ms for scriptc. From launch to
exit with a depth-1 tree, scriptc took 1.544 ms and Turbolight took
12.026 ms. These are local measurements. Launch times varied substantially
between processes, particularly for Go (3.484 to 16.124 ms on this test).

<details>
<summary>Median first call in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 1.430 | 1.375 | 4.382 | 5.443 | 0.799 |
| chain-direct | 1.308 | 1.090 | 12.408 | 7.370 | 0.831 |
| chain-barrel | 1.357 | 1.124 | 13.811 | 5.620 | 0.941 |
| numeric | 1.582 | 1.666 | 3.027 | 6.437 | 1.485 |
| arrays | 0.265 | 0.262 | 6.469 | 3.000 | 0.306 |
| trees | 0.060 | 0.158 | 0.918 | 1.285 | 0.083 |
| maps | 0.452 | 0.298 | 1.457 | 1.203 | 0.183 |
| matrix | 0.212 | 0.045 | 6.972 | 3.223 | 0.030 |
| publication | 4.372 | 39.213 | 16.792 | 26.880 | 5.722 |
| mutation | 1.508 | 1.556 | 22.198 | 10.629 | 52.343 |
| composition | 1.503 | 1.535 | 26.899 | 28.520 | 10.088 |
| paths | 7.380 | 15.836 | 27.687 | 20.625 | 15.875 |
| nested | 1.554 | 10.516 | 18.780 | 13.567 | 9.423 |
| wide | 1.538 | 11.040 | 10.919 | 12.047 | 1.492 |
| escape | 1.447 | 1.445 | 10.215 | 10.128 | 1.618 |
| returns | 1.516 | 1.525 | 10.378 | 8.180 | 1.523 |

</details>

<details>
<summary>Median wall time for a one-call process in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 12.378 | 4.674 | 56.953 | 17.436 | 1.279 |
| chain-direct | 13.132 | 3.377 | 60.272 | 14.650 | 1.242 |
| chain-barrel | 14.036 | 3.733 | 59.697 | 15.714 | 1.395 |
| numeric | 12.453 | 5.960 | 85.383 | 22.707 | 1.278 |
| arrays | 11.607 | 3.086 | 56.008 | 15.913 | 1.323 |
| trees | 12.026 | 13.385 | 59.738 | 16.271 | 1.544 |
| maps | 12.102 | 3.271 | 53.431 | 13.347 | 1.455 |
| matrix | 13.073 | 2.878 | 57.239 | 13.569 | 1.709 |
| publication | 14.912 | 2.734 | 64.938 | 19.937 | 1.604 |
| mutation | 14.558 | 3.736 | 68.188 | 17.158 | 1.164 |
| composition | 13.715 | 3.225 | 52.946 | 12.745 | 1.674 |
| paths | 12.588 | 4.234 | 64.473 | 12.994 | 1.553 |
| nested | 12.372 | 2.801 | 53.799 | 13.442 | 1.334 |
| wide | 9.999 | 2.391 | 46.421 | 11.431 | 1.351 |
| escape | 10.784 | 3.341 | 49.378 | 13.260 | 1.440 |
| returns | 11.125 | 2.704 | 52.471 | 12.775 | 1.409 |

</details>

<details>
<summary>Inputs and Turbolight image sizes</summary>

The input is tree depth, matrix side length, or the number of items or
iterations. For both timed sizes the second argument is `0.01`.

| Fixture | First input | Steady input | Image bytes |
| --- | ---: | ---: | ---: |
| chain-single | 1000000 | 10000000 | 5926 |
| chain-direct | 1000000 | 10000000 | 8927 |
| chain-barrel | 1000000 | 10000000 | 10430 |
| numeric | 1000000 | 10000000 | 3151 |
| arrays | 32768 | 262144 | 6783 |
| trees | 10 | 14 | 8942 |
| maps | 4096 | 32768 | 5272 |
| matrix | 24 | 64 | 10450 |
| publication | 1000000 | 10000000 | 8725 |
| mutation | 1000000 | 10000000 | 7123 |
| composition | 1000000 | 10000000 | 10569 |
| paths | 1000000 | 10000000 | 7073 |
| nested | 1000000 | 10000000 | 5334 |
| wide | 1000000 | 10000000 | 7996 |
| escape | 1000000 | 10000000 | 4610 |
| returns | 1000000 | 10000000 | 4981 |

</details>

## Compilation and loading

The [January 2027 comparison](benchmarks/optimization/SCALING.md) covers
shared bytecode binding, parser reuse and function-range source checks.
It separates growing a caller from selecting more native bodies and
includes the mixed inventory workload. The December results below remain
the historical baseline for their respective builds.

The separate [recovery build experiment](benchmarks/optimization/INVOCATION.md#build-scaling)
disabled inlining and varied the number of generated helpers. Going from
128 to 512 helpers in one module raised median cold build time from
617 to 1,315 ms and warm build time from 627 to 1,275 ms. Median load
time grew from 5.0 to 51.9 ms. With 128 helpers in 129 modules the cold
build took 1,802 ms and loading took 2.8 ms. The report includes ranges,
memory peaks and scaling curves. These measurements motivate the
[scalability investigation](ROADMAP.md#compilation-and-image-loading).

## Reproduction

[Build the compiler](DEVELOPMENT.md) at the measured revision and follow
the [benchmark setup](benchmarks/optimization/README.md#run-the-suite).
Run from the repository root.

```sh
python3 benchmarks/optimization/run.py --rounds 3 --json results.json
```

- Linux 7.0.0-44-generic, x86-64, glibc 2.43, AMD Ryzen 9 5950X.
- Node.js 26.15.0, Bun 1.4.5, Go 1.26.8, scriptc 0.6.0, TypeScript
  7.1.1-rc and [V8 at `085d36ab1dac`](v8-pin.json). We used the saved
  release host and runner from before the recovery instrumentation changes.
- Turbolight and scriptc compiled the original TypeScript fixtures.
  Node.js and Bun ran the emitted JavaScript. Go used equivalent programs.
  The driver checked all five results for every input, including warm-ups.
- The [driver](benchmarks/optimization/run.py) rotates process order and
  checks results across configurations. Each process warms up with 24
  full-size calls for `arrays`, `trees`, `maps` and `matrix`, and two for
  the remaining workloads. The steady time is the median of seven calls
  per process, then the median of three processes.
- The charts use the default configuration for each engine. The JSON
  also includes [compiler controls](benchmarks/optimization/README.md#configurations)
  and individual samples. After updating the tables, run
  `python3 scripts/plot_performance.py` to regenerate the charts here and
  the [README tree comparison](README.md#performance).

<details>
<summary>Release binary SHA-256 digests</summary>

```text
9b2066e93b36a466afc89aa836eac8082beb31561033cf312fe4c466a121c76a  tlcompile
9536f2b78660bf8dec8cb3de797ae4dbadae0126f6576fb20fbcd55bc6b46bba  tlrun
```

</details>
