# Turbolight performance

On 22 December 2026 we ran the [16 default workloads](benchmarks/optimization/README.md#workloads)
at `462ded3` with the frozen profile. These are local results from three
rounds per engine. The [December 16–17 report](benchmarks/optimization/COMPARISON.md)
covers an earlier compiler, including scriptc and diagnostic workloads.

[Steady state](#steady-state) · [Memory](#peak-memory) · [First call and launch](#first-call-and-launch) · [Builds](#compilation-and-loading) · [Reproduce](#reproduction)

## Steady state

Turbolight took **0.279 ms** to process 262,144 elements in `arrays`.
The next lowest median was Bun at 0.740 ms. Go led on all three
`chain` layouts. The gap on `maps` was smaller than the variation between
processes. Turbolight ranged from 1.997 to 2.336 ms and Go from 1.230 to
2.200 ms.

Each row compares the time for the same work. Dark green marks the lowest
displayed median. Expand the tables for the numbers and the spread across
processes.

![Median steady call time in milliseconds by engine and workload](docs/throughput.svg)

<details>
<summary>Median steady call time in milliseconds</summary>

| Workload | Turbolight | Go | Node.js | Bun |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 13.736 | 10.599 | 11.251 | 11.757 |
| chain-direct | 13.173 | 9.969 | 85.475 | 12.102 |
| chain-barrel | 13.155 | 9.078 | 74.242 | 13.300 |
| numeric | 15.042 | 14.776 | 14.720 | 14.927 |
| arrays | 0.279 | 0.778 | 2.075 | 0.740 |
| trees | 0.415 | 1.503 | 0.992 | 0.504 |
| maps | 2.140 | 2.165 | 2.871 | 2.408 |
| matrix | 0.304 | 0.386 | 0.663 | 1.096 |
| publication | 38.237 | 340.859 | 112.097 | 91.108 |
| mutation | 14.636 | 14.649 | 85.250 | 14.818 |
| composition | 14.996 | 15.145 | 175.176 | 15.826 |
| paths | 73.301 | 160.655 | 139.677 | 72.783 |
| nested | 15.153 | 98.340 | 75.237 | 14.809 |
| wide | 14.444 | 102.751 | 14.788 | 14.561 |
| escape | 14.583 | 14.548 | 14.714 | 14.742 |
| returns | 14.596 | 14.902 | 14.989 | 14.994 |

</details>

<details>
<summary>Range of process medians in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 13.030–13.891 | 8.914–10.934 | 10.643–11.268 | 11.723–12.467 |
| chain-direct | 13.006–13.460 | 8.846–12.770 | 74.409–92.079 | 11.526–12.751 |
| chain-barrel | 13.065–13.352 | 8.783–12.181 | 72.783–78.099 | 11.298–15.024 |
| numeric | 14.738–15.666 | 14.626–16.732 | 14.700–14.987 | 14.797–15.652 |
| arrays | 0.278–0.289 | 0.554–0.832 | 1.562–2.412 | 0.708–0.814 |
| trees | 0.376–0.460 | 0.902–1.949 | 0.891–1.391 | 0.448–0.556 |
| maps | 1.997–2.336 | 1.230–2.200 | 1.941–3.274 | 1.955–3.071 |
| matrix | 0.288–0.438 | 0.273–0.421 | 0.583–0.789 | 0.969–1.146 |
| publication | 37.044–39.363 | 284.695–357.180 | 103.010–115.318 | 76.224–93.341 |
| mutation | 14.522–14.897 | 14.470–15.047 | 84.511–91.368 | 14.731–14.953 |
| composition | 14.905–15.531 | 15.104–15.796 | 173.159–177.694 | 15.770–15.966 |
| paths | 73.143–76.319 | 159.914–161.458 | 135.325–143.321 | 72.102–73.041 |
| nested | 14.652–15.285 | 98.044–98.709 | 71.552–75.616 | 14.679–14.946 |
| wide | 14.428–14.551 | 102.238–104.834 | 14.733–14.831 | 14.535–14.604 |
| escape | 14.429–14.592 | 14.546–14.806 | 14.639–15.258 | 14.723–15.282 |
| returns | 14.528–15.194 | 14.858–15.297 | 14.437–15.749 | 14.949–15.247 |

</details>

**The implementation matters on `publication`.** The ordinary Go version
took 340.859 ms and Turbolight took 38.237 ms. A [Go control](benchmarks/publication/explicit/fixture.go)
that explicitly constructs the object only on the two publishing iterations
took **14.739 ms**. The chart uses the ordinary implementation. See
[deferred materialization](docs/calls.md#deferred-materialization) for
the compiler transformation.

## Peak memory

Turbolight's median peak resident set ranged from **13.1 to 28.2 MiB**.
It was lower than Node.js and Bun on all 16 workloads. Go used less
memory on 15. The explicit Go control also used less on `publication`.

![Median process peak RSS in MiB by engine and workload](docs/peak-rss.svg)

<details>
<summary>Median peak RSS in MiB</summary>

| Workload | Turbolight | Go | Node.js | Bun |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 13.1 | 2.2 | 56.7 | 33.9 |
| chain-direct | 13.2 | 2.0 | 58.3 | 34.0 |
| chain-barrel | 13.2 | 2.2 | 58.5 | 34.4 |
| numeric | 13.1 | 2.0 | 56.3 | 33.3 |
| arrays | 15.0 | 10.8 | 121.0 | 54.9 |
| trees | 13.5 | 7.4 | 90.6 | 55.2 |
| maps | 28.2 | 6.8 | 83.4 | 59.6 |
| matrix | 16.7 | 5.2 | 62.0 | 38.6 |
| publication | 13.1 | 15.2 | 58.9 | 43.9 |
| mutation | 13.3 | 2.0 | 59.1 | 44.0 |
| composition | 13.2 | 1.9 | 59.5 | 44.7 |
| paths | 13.5 | 2.2 | 59.1 | 44.3 |
| nested | 13.4 | 2.0 | 59.0 | 43.4 |
| wide | 13.4 | 2.0 | 58.7 | 43.8 |
| escape | 13.4 | 2.0 | 58.3 | 41.2 |
| returns | 13.1 | 2.0 | 58.4 | 41.3 |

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

For example, Turbolight's first depth-10 tree took 0.053 ms after
loading. Running the program from launch to exit for a depth-1 tree took
8.667 ms. Go took 0.141 ms and 2.368 ms respectively.

<details>
<summary>Median first call in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 1.221 | 1.011 | 4.010 | 4.889 |
| chain-direct | 1.355 | 1.135 | 15.441 | 4.104 |
| chain-barrel | 1.307 | 1.124 | 8.142 | 4.186 |
| numeric | 1.462 | 1.463 | 3.043 | 3.322 |
| arrays | 0.172 | 0.248 | 7.155 | 2.136 |
| trees | 0.053 | 0.141 | 0.810 | 1.003 |
| maps | 0.372 | 0.350 | 1.216 | 1.095 |
| matrix | 0.151 | 0.039 | 2.211 | 2.450 |
| publication | 4.587 | 32.836 | 18.980 | 18.568 |
| mutation | 1.506 | 1.462 | 18.624 | 13.360 |
| composition | 1.509 | 1.544 | 32.417 | 18.865 |
| paths | 7.639 | 16.059 | 27.171 | 23.514 |
| nested | 1.538 | 9.831 | 14.923 | 13.343 |
| wide | 1.443 | 10.228 | 10.796 | 10.638 |
| escape | 1.484 | 1.503 | 9.251 | 6.533 |
| returns | 1.470 | 1.502 | 8.145 | 6.791 |

</details>

<details>
<summary>Median wall time for a one-call process in milliseconds</summary>

| Fixture | Turbolight | Go | Node.js | Bun |
| --- | ---: | ---: | ---: | ---: |
| chain-single | 9.767 | 2.797 | 52.650 | 14.392 |
| chain-direct | 11.149 | 2.416 | 47.425 | 11.745 |
| chain-barrel | 11.101 | 2.802 | 43.045 | 11.810 |
| numeric | 9.471 | 2.156 | 47.737 | 11.293 |
| arrays | 8.585 | 2.200 | 40.427 | 10.268 |
| trees | 8.667 | 2.368 | 39.819 | 9.789 |
| maps | 9.262 | 2.178 | 47.910 | 10.000 |
| matrix | 10.298 | 2.801 | 55.468 | 13.509 |
| publication | 10.950 | 2.332 | 51.921 | 12.475 |
| mutation | 10.006 | 2.947 | 54.118 | 13.156 |
| composition | 17.057 | 3.072 | 49.059 | 13.909 |
| paths | 11.477 | 2.578 | 51.157 | 13.229 |
| nested | 11.253 | 2.616 | 42.244 | 11.608 |
| wide | 10.070 | 2.231 | 42.424 | 9.189 |
| escape | 10.308 | 2.345 | 42.820 | 11.368 |
| returns | 11.335 | 2.850 | 43.031 | 13.765 |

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
- Node.js 26.15.0, Bun 1.4.5, Go 1.26.8, TypeScript 7.1.1-rc and
  [V8 at `085d36ab1dac`](v8-pin.json). We used the saved release host and
  runner from before the recovery instrumentation changes.
- The [driver](benchmarks/optimization/run.py) rotates process order and
  checks results across configurations. Each process warms up with 24
  full-size calls for `arrays`, `trees`, `maps` and `matrix`, and two for
  the remaining workloads. The steady time is the median of seven calls
  per process, then the median of three processes.
- The charts use the default configuration for each engine. The JSON
  also includes [compiler controls](benchmarks/optimization/README.md#configurations)
  and individual samples. After updating the tables, run
  `python3 scripts/plot_performance.py` to regenerate the charts.

<details>
<summary>Release binary SHA-256 digests</summary>

```text
9b2066e93b36a466afc89aa836eac8082beb31561033cf312fe4c466a121c76a  tlcompile
9536f2b78660bf8dec8cb3de797ae4dbadae0126f6576fb20fbcd55bc6b46bba  tlrun
```

</details>
