# Turbolight performance

On 1 January 2027 we ran the [16 default workloads](benchmarks/optimization/README.md#workloads)
at `16a7857` with Turbolight's frozen profile, Go, Node.js, Bun and
scriptc. Each engine ran five times on the same machine. Turbolight used
its pinned TypeScript checker. The [experimental checker](benchmarks/optimization/CHECKER.md)
was separate.

The [22 December results](https://github.com/notwindstone/turbolight/blob/16a785703a12cd1a631667c3568c4a92deaa55e5/PERFORMANCE.md)
used earlier versions of all five tools. Compare engines within this run.
For compiler changes with fixed reference engines, see the
[cold build and residency study](benchmarks/optimization/COLD_BUILDS.md)
and the [earlier engineering comparison](benchmarks/optimization/ENGINEERING.md).

[Steady state](#steady-state) · [Memory](#peak-memory) · [First call and launch](#first-call-and-launch) · [Builds](#compilation-and-loading) · [Reproduce](#reproduction)

## Steady state

On [maps](benchmarks/maps/fixture.ts), scriptc inserted and read back
32,768 keys in **0.345 ms** and Turbolight took 2.330 ms. On
[mutation](benchmarks/mutation/fixture.ts), Go, Turbolight and Bun all
took **about 15 ms** for ten million updates. Their ranges overlapped.
The same work took scriptc 499.281 ms.

Each row compares the time for the same work. Dark green marks the lowest
displayed median. Expand the tables for the numbers and the spread across
processes.

![Median steady call time in milliseconds by engine and workload](docs/throughput.svg)

<details>
<summary>Median steady call time in milliseconds</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.459 | 9.903 | 11.276 | 11.922 | 8.028 |
| chain-direct | 13.926 | 11.332 | 67.663 | 11.277 | 7.764 |
| chain-barrel | 13.036 | 8.078 | 66.821 | 12.057 | 7.831 |
| numeric | 15.232 | 16.615 | 15.518 | 15.530 | 15.299 |
| arrays | 0.297 | 0.679 | 1.623 | 0.534 | 0.405 |
| trees | 0.405 | 1.022 | 0.741 | 0.557 | 0.224 |
| maps | 2.330 | 2.127 | 3.363 | 2.132 | 0.345 |
| matrix | 0.371 | 0.290 | 0.502 | 1.153 | 0.106 |
| publication | 42.582 | 155.896 | 86.716 | 75.600 | 45.227 |
| mutation | 15.182 | 15.092 | 70.580 | 15.196 | 499.281 |
| composition | 15.243 | 15.256 | 139.875 | 15.908 | 93.815 |
| paths | 74.046 | 98.128 | 125.264 | 76.025 | 145.895 |
| nested | 14.742 | 38.717 | 64.371 | 15.057 | 85.648 |
| wide | 15.500 | 38.637 | 15.404 | 15.724 | 14.932 |
| escape | 15.400 | 15.261 | 15.545 | 15.580 | 15.539 |
| returns | 14.913 | 14.685 | 14.791 | 14.954 | 14.670 |

</details>

<details>
<summary>Range of process medians in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.271–13.685 | 8.824–11.418 | 10.750–13.248 | 11.196–14.940 | 7.991–9.450 |
| chain-direct | 12.865–14.711 | 8.562–12.424 | 59.907–84.263 | 10.869–13.465 | 7.480–8.249 |
| chain-barrel | 12.963–14.329 | 7.850–9.094 | 65.211–74.001 | 10.563–14.505 | 7.613–8.192 |
| numeric | 14.881–16.405 | 14.616–17.787 | 15.046–15.605 | 14.855–16.944 | 14.807–17.249 |
| arrays | 0.273–0.370 | 0.461–0.938 | 1.582–1.978 | 0.512–0.650 | 0.367–0.419 |
| trees | 0.397–0.561 | 0.922–1.595 | 0.644–0.901 | 0.461–0.615 | 0.186–0.377 |
| maps | 2.108–2.603 | 1.322–2.975 | 2.339–4.563 | 1.895–2.578 | 0.305–0.528 |
| matrix | 0.223–0.389 | 0.192–0.333 | 0.489–0.831 | 0.778–1.204 | 0.063–0.113 |
| publication | 36.585–44.990 | 139.579–238.715 | 81.408–126.150 | 70.126–76.715 | 42.246–54.881 |
| mutation | 14.786–16.066 | 14.908–15.484 | 15.935–74.537 | 14.712–15.623 | 487.567–504.191 |
| composition | 15.102–15.964 | 15.057–15.866 | 127.564–220.936 | 15.680–17.051 | 90.348–107.155 |
| paths | 72.547–81.027 | 94.195–100.614 | 118.954–150.496 | 72.702–77.272 | 139.022–148.018 |
| nested | 14.553–15.414 | 38.070–39.219 | 59.651–96.669 | 14.549–15.679 | 83.557–90.553 |
| wide | 14.959–15.625 | 36.400–38.983 | 14.947–16.334 | 15.069–16.287 | 14.708–15.241 |
| escape | 15.245–16.600 | 14.741–15.656 | 15.332–15.968 | 15.334–16.885 | 15.127–16.272 |
| returns | 14.639–15.314 | 14.499–14.898 | 14.670–14.881 | 14.907–15.053 | 14.483–14.920 |

</details>

**Some timings varied sharply between processes.** On `mutation`, one
Node.js process had a median of 15.935 ms after warm-up. The other four
ranged from 68.716 to 74.537 ms. On the plain `numeric` loop, all five
engines' ranges overlapped. Repeat close comparisons before drawing
conclusions from the rankings.

**The implementation matters on `publication`.** Turbolight took
42.582 ms and scriptc took 45.227 ms. Their ranges overlapped.
The ordinary Go version took 155.896 ms. A
[Go control](benchmarks/publication/explicit/fixture.go)
that explicitly constructs the object only on the two publishing iterations
took **15.130 ms**. The chart uses the ordinary implementation. See
[deferred materialization](docs/calls.md#deferred-materialization) for
the compiler transformation.

## Peak memory

Turbolight's median peak RSS ranged from **13.3 MiB** on `returns` to
**28.5 MiB** on `maps`. On all 16 workloads, scriptc and Go had lower
medians than Turbolight. Node.js and Bun had higher medians.

On `publication`, Go's median was 12.4 MiB, but individual processes
ranged from 8.1 to 17.3 MiB. That span includes all five Turbolight
measurements (13.5–13.7 MiB). The explicit Go control used 1.8–2.0 MiB.

![Median process peak RSS in MiB by engine and workload](docs/peak-rss.svg)

<details>
<summary>Median peak RSS in MiB</summary>

| Workload | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 13.5 | 2.0 | 56.6 | 22.7 | 1.6 |
| chain-direct | 13.5 | 2.0 | 58.7 | 22.8 | 1.6 |
| chain-barrel | 13.7 | 2.0 | 58.7 | 23.3 | 1.6 |
| numeric | 13.5 | 2.0 | 56.1 | 22.0 | 1.6 |
| arrays | 15.4 | 9.6 | 120.7 | 33.6 | 5.7 |
| trees | 13.9 | 7.7 | 90.8 | 40.5 | 2.7 |
| maps | 28.5 | 7.3 | 83.1 | 46.1 | 2.4 |
| matrix | 16.7 | 4.8 | 62.0 | 27.2 | 1.9 |
| publication | 13.6 | 12.4 | 58.6 | 33.0 | 1.6 |
| mutation | 13.6 | 2.0 | 58.9 | 33.2 | 1.6 |
| composition | 13.5 | 2.0 | 59.2 | 33.7 | 1.6 |
| paths | 13.5 | 2.0 | 59.3 | 33.5 | 1.6 |
| nested | 13.6 | 1.8 | 58.9 | 32.9 | 1.6 |
| wide | 13.5 | 2.0 | 58.5 | 32.7 | 1.6 |
| escape | 13.4 | 2.0 | 58.5 | 30.4 | 1.6 |
| returns | 13.3 | 1.8 | 58.5 | 30.7 | 1.6 |

</details>

RSS covers the entire timed process, including startup, runtime code,
heap and temporary memory. Even [identical executable copies](benchmarks/optimization/RESIDENCY.md)
can bring different file-backed pages into memory. The separate
[allocation probes](benchmarks/optimization/README.md#other-measurements)
measure heap activity. Image sizes below exclude the shared
[runtime distribution](docs/runtime.md#deployment-build).

## First call and launch

The first call runs after loading and uses a smaller input than a steady
call. The launch sample measures a separate process from start through
exit, including loading and a single `run(1, 0.25)`. Adding the two times
would count a call twice.

For a depth-10 tree, Turbolight's first call took 0.070 ms
[0.049–0.087] and scriptc's took 0.063 ms [0.056–0.090]. The bracketed
values show the observed range across five processes. From launch to
exit with a depth-1 tree, scriptc took 1.013 ms [0.968–1.158] and
Turbolight took 8.529 ms [7.996–11.477].

**A separate seven-round tree run reversed the first-call ordering.**
Turbolight took 0.057 ms [0.043–0.083] and scriptc took 0.065 ms
[0.052–0.099]. Neither run establishes a reliable first-call lead.
After warm-up, scriptc retained the lower median at 0.243 ms
[0.188–0.341] against 0.388 ms [0.365–0.457] for Turbolight.
The tables and charts use the original five rounds.

<details>
<summary>Median first call in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 1.373 | 0.983 | 2.920 | 3.873 | 0.853 |
| chain-direct | 1.277 | 1.249 | 7.086 | 4.733 | 0.805 |
| chain-barrel | 1.272 | 0.912 | 10.431 | 3.772 | 0.827 |
| numeric | 1.544 | 1.590 | 2.772 | 3.715 | 1.581 |
| arrays | 0.195 | 0.230 | 4.611 | 1.678 | 0.201 |
| trees | 0.070 | 0.111 | 0.709 | 0.898 | 0.063 |
| maps | 0.436 | 0.318 | 0.958 | 0.924 | 0.154 |
| matrix | 0.114 | 0.029 | 4.475 | 1.867 | 0.018 |
| publication | 4.449 | 23.676 | 16.434 | 12.543 | 5.372 |
| mutation | 1.489 | 1.515 | 15.818 | 7.125 | 49.042 |
| composition | 1.589 | 1.489 | 25.142 | 10.909 | 10.778 |
| paths | 7.266 | 9.699 | 23.720 | 17.049 | 14.708 |
| nested | 1.460 | 4.006 | 15.561 | 9.334 | 8.787 |
| wide | 1.528 | 4.008 | 10.373 | 11.773 | 1.532 |
| escape | 1.553 | 1.506 | 9.881 | 6.383 | 1.639 |
| returns | 1.490 | 1.475 | 8.490 | 5.411 | 1.474 |

</details>

<details>
<summary>Median wall time for a one-call process in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun | scriptc |
| --- | ---: | ---: | ---: | ---: | ---: |
| chain-single | 9.938 | 2.364 | 48.376 | 8.945 | 1.185 |
| chain-direct | 9.371 | 2.507 | 39.195 | 8.366 | 1.111 |
| chain-barrel | 8.523 | 2.538 | 38.558 | 9.776 | 1.209 |
| numeric | 9.550 | 2.866 | 41.441 | 8.411 | 1.178 |
| arrays | 9.425 | 2.560 | 47.890 | 8.630 | 1.090 |
| trees | 8.529 | 2.543 | 40.689 | 8.235 | 1.013 |
| maps | 11.617 | 2.416 | 44.962 | 8.179 | 1.142 |
| matrix | 9.148 | 2.039 | 41.410 | 6.464 | 1.155 |
| publication | 11.454 | 2.593 | 37.430 | 7.770 | 1.147 |
| mutation | 8.258 | 2.891 | 39.624 | 8.014 | 1.115 |
| composition | 7.686 | 2.198 | 41.168 | 7.138 | 1.288 |
| paths | 8.100 | 2.011 | 43.232 | 7.682 | 1.099 |
| nested | 8.187 | 2.403 | 36.752 | 7.823 | 1.073 |
| wide | 7.981 | 2.710 | 43.738 | 9.071 | 1.240 |
| escape | 9.489 | 3.171 | 45.347 | 8.861 | 1.144 |
| returns | 7.727 | 2.086 | 36.996 | 7.096 | 1.199 |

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

The [layout study](benchmarks/optimization/ENGINEERING.md#layout-predictions)
compared the separate prediction pass with the frontend at `aa5f7bf`.
Going from 32 to 512 field readers raised median cold build time from
635 to 1,189 ms and warm build time from 712 to 1,340 ms. Both versions
found the two expected layouts at every reader. The image sizes matched
and the timing ranges overlapped at every size. The
[binding study](benchmarks/optimization/SCALING.md) separates growing a
caller from selecting more native bodies and covers image loading.

The earlier [recovery build experiment](benchmarks/optimization/INVOCATION.md#build-scaling)
disabled inlining and varied the number of generated helpers. Going from
128 to 512 helpers in one module raised median cold build time from
617 to 1,315 ms and warm build time from 627 to 1,275 ms. Median load
time grew from 5.0 to 51.9 ms. With 128 helpers in 129 modules the cold
build took 1,802 ms and loading took 2.8 ms. The report includes ranges,
memory peaks and scaling curves. These measurements motivate the
[scalability investigation](ROADMAP.md#compilation-and-image-loading).

## Reproduction

[Build the compiler](DEVELOPMENT.md) at `16a7857`. The usual
[benchmark commands](benchmarks/optimization/README.md#run-the-suite)
use the checkout's Node.js and Bun. For this report we installed the
stable releases separately and selected them for the benchmark process.
This keeps the checkout's pinned tools available for differential tests.
Run from the repository root with Go 1.27.5 on `PATH`. The subshell
keeps these version choices local to the experiment.

```sh
PATH="$PWD/tools/node-v26.15.0-linux-x64/bin:$PATH" npm install \
  --prefix build-docs/engines --ignore-scripts --save-exact \
  node-linux-x64@26.15.1 @oven/bun-linux-x64@1.5.0 scriptc@0.6.1
(
  set -e
  modules="$PWD/build-docs/engines/node_modules"
  export PATH="$modules/node-linux-x64/bin:$modules/@oven/bun-linux-x64/bin:$modules/.bin:$PATH"
  export GOTOOLCHAIN=local

  # Complete scriptc's first build before hashing the installed packages.
  python3 benchmarks/optimization/run.py trees --rounds 1
  PYTHONPATH=benchmarks/optimization python3 -c '
from pathlib import Path
from shutil import which
import run
run.NODE, run.BUN = Path(which("node")), Path(which("bun"))
run.main()
' --rounds 5 --resume --json build-docs/runtime.json
)
```

For the independent tree check, replace the final arguments starting
at `--rounds 5` with `trees --rounds 7 --json build-docs/tree-recheck.json`.

- Linux 7.0.0-44-generic, x86-64, glibc 2.43, AMD Ryzen 9 5950X.
  Four CPUs were available to the benchmark.
- Node.js 26.15.1, Bun 1.5.0, Go 1.27.5, scriptc 0.6.1, TypeScript
  7.1.1-rc and [V8 at `085d36ab1dac`](v8-pin.json).
- Turbolight and scriptc compiled the original TypeScript fixtures.
  Node.js and Bun ran the emitted JavaScript. Go used equivalent programs.
  The driver checked all five results for every input, including warm-ups.
- The [driver](benchmarks/optimization/run.py) rotates process order and
  checks results across configurations. Each process warms up with 24
  full-size calls for `arrays`, `trees`, `maps` and `matrix`, and two for
  the remaining workloads. The steady time is the median of seven calls
  per process, then the median of five processes.
- The charts use the default configuration for each engine. The JSON
  also includes [compiler controls](benchmarks/optimization/README.md#configurations)
  and individual samples. After updating the tables, run
  `python3 scripts/plot_performance.py` to regenerate the charts here and
  the [README tree comparison](README.md#performance).

<details>
<summary>Release binary SHA-256 digests</summary>

```text
1e48b76623841ad481b32701d411ef4013790c6656081024f46ee36f9d9fa400  tlcompile
3e26ae8d0a2200aa5229ca238d52b5d33ea8784a2a54788e755704b7ef090cf8  tlrun
```

</details>
