# Reference results

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

See the [December 16–17 report](COMPARISON.md) for the comparison
with scriptc.

For the seven-round baseline at `9538dd4`, including typed-array kernels
and a recursive depth sweep, see [Performance diagnostics](BASELINE.md).

## Private calls from Ignition bytecode

The [comparison with `40a5d9f`](BYTECODE.md) covers cold and warm
builds, single-file and multi-module scaling, nine runtime workloads,
image sizes and separate compiler and runner memory measurements.

## M2 linked calls

20 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`, Node.js
26.15.0, Bun 1.4.5, Go 1.26.8. Working tree based on `f8f22d7`.
The [M1 dispatch baseline](#m2-numeric-chain-baseline) measured 186.9 ms
direct and 185.4 ms through a barrel. The linked implementation measured
11.48 and 11.56 ms. Both graphs installed two inlinees, reduced the young
generation probe from 36,000 to 12 bytes and added six image bytes relative
to that baseline. For all nine workloads the default linked medians stayed
within 5% of single-file time. The largest slowdown was 4.1% for the
direct nested loop. This is a local three-process comparison. Differences
near the threshold need more samples for a release benchmark.

```sh
python3 benchmarks/optimization/run.py chain-single chain-direct chain-barrel --linked --previous-host /path/to/saved/tlcompile --rounds 3
```

Times are medians in ms. First calls use 100,000 iterations and steady
calls one million, with 24 warmups followed by seven timed calls. The
numeric chain uses ten times those iteration counts and two warmups.
Prior uses the pre-M2.3 host with the current frontend and runner.
Private disables inlining. Both no-inline controls installed zero inlinees.
Prior, private, Node, Bun and Go columns show steady times. Other columns
describe default Turbolight. Startup includes process launch, loading and
one small call in a separate process. Entry bytes come from the native
instruction size field. RSS is peak runner memory. Young counts bytes
in a separate 1,000-iteration probe including the result. Probe counts
matched across layouts for default and independently for private. Recursion
still allocates. The temporary, return, composition and mutation probes
all measured 12 bytes even with private non-inlined calls.

| Workload | Layout | First | Steady | Prior | Private | Node | Bun | Go | Startup | Inlinees | Entry B | Image B | RSS KiB | Young B |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| chain | single | 1.208 | 11.486 | 11.907 | 93.502 | 10.181 | 9.962 | 7.471 | 6.70 | 2 | 1024 | 5892 | 13824 | 12 |
| chain | direct | 1.179 | 11.479 | 177.535 | 86.582 | 50.014 | 9.914 | 7.085 | 6.56 | 2 | 952 | 8893 | 13904 | 12 |
| chain | barrel | 1.180 | 11.555 | 190.265 | 91.722 | 52.349 | 9.978 | 7.300 | 6.73 | 2 | 952 | 10396 | 13924 | 12 |
| escape | single | 0.137 | 1.394 | 1.399 | 1.407 | 1.412 | 1.406 | 1.400 | 6.57 | 1 | 760 | 4567 | 14016 | 12 |
| escape | direct | 0.138 | 1.393 | 8.590 | 1.426 | 1.409 | 1.416 | 1.404 | 6.84 | 1 | 756 | 6064 | 14092 | 12 |
| escape | barrel | 0.136 | 1.382 | 8.307 | 1.400 | 1.375 | 1.371 | 1.378 | 6.25 | 1 | 756 | 7461 | 13900 | 12 |
| returns | single | 0.135 | 1.383 | 1.388 | 1.416 | 1.371 | 1.375 | 1.378 | 6.24 | 1 | 760 | 4921 | 13836 | 12 |
| returns | direct | 0.136 | 1.368 | 8.806 | 1.405 | 1.383 | 1.388 | 1.387 | 6.54 | 1 | 756 | 6543 | 14008 | 12 |
| returns | barrel | 0.141 | 1.371 | 8.468 | 1.380 | 1.388 | 1.364 | 1.374 | 6.55 | 1 | 756 | 7940 | 13964 | 12 |
| composition | single | 0.139 | 1.370 | 1.364 | 3.832 | 10.396 | 1.374 | 1.364 | 7.87 | 3 | 956 | 10903 | 13832 | 12 |
| composition | direct | 0.135 | 1.367 | 188.525 | 3.502 | 7.666 | 1.374 | 1.375 | 6.48 | 3 | 880 | 12184 | 13968 | 12 |
| composition | barrel | 0.156 | 1.382 | 199.805 | 3.520 | 10.172 | 1.389 | 1.372 | 8.01 | 3 | 880 | 13581 | 13712 | 12 |
| mutation | single | 0.135 | 1.377 | 1.385 | 2.100 | 1.366 | 1.390 | 1.377 | 7.64 | 2 | 828 | 7051 | 13820 | 12 |
| mutation | direct | 0.145 | 1.394 | 173.946 | 2.158 | 1.379 | 1.434 | 1.379 | 6.99 | 2 | 756 | 8454 | 14136 | 12 |
| mutation | barrel | 0.142 | 1.378 | 175.996 | 2.084 | 1.366 | 1.368 | 1.366 | 7.08 | 2 | 756 | 9851 | 14128 | 12 |
| loop-call | single | 0.623 | 5.377 | 5.385 | 11.371 | 5.324 | 5.476 | 4.869 | 6.62 | 1 | 996 | 5212 | 13988 | 12 |
| loop-call | direct | 0.574 | 5.598 | 12.088 | 11.249 | 5.508 | 5.336 | 5.150 | 7.02 | 1 | 928 | 6738 | 13784 | 12 |
| loop-call | barrel | 0.546 | 5.408 | 11.692 | 10.861 | 5.156 | 5.350 | 4.873 | 6.44 | 1 | 928 | 8135 | 13832 | 12 |
| typed-call | single | 0.172 | 0.985 | 0.965 | 8.442 | 0.710 | 0.709 | 0.700 | 7.22 | 1 | 1512 | 5873 | 14208 | 124 |
| typed-call | direct | 0.163 | 0.978 | 8.831 | 8.035 | 0.709 | 0.721 | 0.688 | 6.74 | 1 | 1444 | 7314 | 14408 | 124 |
| typed-call | barrel | 0.178 | 0.958 | 8.730 | 7.893 | 0.688 | 0.739 | 0.710 | 6.91 | 1 | 1444 | 8711 | 14336 | 124 |
| mutable-call | single | 0.111 | 1.144 | 1.163 | 1.471 | 0.946 | 0.965 | 2.842 | 7.13 | 1 | 928 | 4942 | 13840 | 12 |
| mutable-call | direct | 0.114 | 1.151 | 8.066 | 1.584 | 0.927 | 0.952 | 2.807 | 6.59 | 1 | 964 | 7207 | 13792 | 12 |
| mutable-call | barrel | 0.115 | 1.171 | 8.276 | 1.473 | 0.940 | 0.995 | 2.809 | 6.94 | 1 | 964 | 8604 | 13892 | 12 |
| recursive-call | single | 4.103 | 25.149 | 24.515 | 28.064 | 21.327 | 8.038 | 3.882 | 6.85 | 1 | 872 | 4981 | 16748 | 54000 |
| recursive-call | direct | 4.071 | 24.058 | 29.534 | 27.922 | 20.978 | 7.851 | 3.835 | 6.96 | 1 | 764 | 6437 | 16688 | 54000 |
| recursive-call | barrel | 4.016 | 24.553 | 28.877 | 28.336 | 21.392 | 8.189 | 3.863 | 6.67 | 1 | 764 | 7834 | 16604 | 54000 |

### Binding guard cost

For `mutable-call-direct` we compiled the same loop twice, removing the
unused setter from the second helper module. Both entries had one inlinee.
The trace switched from `guard-call` to `stable-call`. Entry instructions
shrank from 964 to 924 bytes. Across nine alternating process pairs, each
with three warmups and seven timed calls of ten million iterations, the
guarded median was 11.43 ms (11.40–11.85) and the stable median 11.53 ms
(11.39–12.01). The ranges overlap. The test shows a code size saving and
no clear throughput advantage from removing this guard.

### Build scaling

Three fresh-directory builds and three same-directory rebuilds per point
used `build_times.py`'s Turbolight generator and build function. Each
launches a new process. Graphs move each generated helper into its own
dependency. The compiler and runner peaks are separate cold medians.
Times are medians with observed ranges.

| Modules | Helpers | Source B | Cold ms | Warm ms | Image B | Compiler KiB | Runner KiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 140 | 422 (390–437) | 410 (388–420) | 3551 | 95100 | 13884 |
| 1 | 32 | 2379 | 450 (446–488) | 440 (425–471) | 42789 | 96096 | 13924 |
| 1 | 128 | 9474 | 543 (530–559) | 549 (548–592) | 165581 | 103764 | 14248 |
| 1 | 512 | 38658 | 1209 (1185–1226) | 1195 (1193–1223) | 662454 | 122452 | 15208 |
| 2 | 1 | 165 | 405 (404–423) | 405 (394–408) | 5097 | 93676 | 14004 |
| 33 | 32 | 3224 | 698 (692–736) | 717 (690–753) | 90590 | 99820 | 14212 |
| 129 | 128 | 12968 | 1570 (1556–1615) | 1589 (1545–1729) | 356918 | 110420 | 14668 |

Cold marginal time per dependency went from 9.5 to 9.1 ms. The single-file
curve rose from 0.97 to 1.73 ms per helper in the final two intervals.
This also appeared before enabling foreign inlining, when 512 helpers
took 1,213 ms cold and 129 modules took 1,585 ms. The larger single-file
interval warrants profiling. The data do not establish asymptotic scaling.

## M2 numeric chain baseline

18 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`, Node.js
26.15.0, Bun 1.4.5 and Go 1.26.8. The compiler at `260fca1` still uses
M1 module dispatch. This measures the pre-M2 checkout, including changes
since M1 shipped in `0bcdf66`.

```sh
python3 benchmarks/optimization/run.py chain-single chain-direct chain-barrel --rounds 3
```

Each iteration adds `lengthSquared(i & 255, delta)` to a running total.
The three-module layout imports geometry from the entry and square from
geometry. The four-module layout adds an aliased re-export of geometry.
In both graphs, V8's `--print-bytecode` showed that `run` and
`lengthSquared` load different callees with `LdaModuleVariable [-1], [0]`.
All layouts use the same single-package Go implementation. Node and Bun
execute the emitted JavaScript for each layout. Since `delta` is constant
within a call, inlining can also enable hoisting of its square. The gap
includes downstream optimizations as well as dispatch costs.

Times are median milliseconds across three processes. First calls use
one million iterations. Steady times use ten million iterations per call,
with two warmups followed by seven timed calls per process. Only the
default Turbolight column pair includes first-call time.

| Layout | TL first | TL steady | TL ordinary | TL private | Node | Bun | Go | Go-noinline |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Single | 1.164 | 11.472 | 146.327 | 105.877 | 9.490 | 9.937 | 7.154 | 37.509 |
| Direct | 21.460 | 186.857 | 184.875 | 178.798 | 50.468 | 9.715 | 7.013 | 35.693 |
| Barrel | 20.832 | 185.404 | 181.539 | 180.209 | 51.402 | 10.030 | 7.647 | 36.440 |

Both [no-inline controls](README.md) had zero inlinees. The default
single-file entry inlined `lengthSquared` and `square`. Both graph
entries took about 16 times as long in steady state. The barrel added
1,503 image bytes with identical entry instruction size.

| Default layout | Entry inlinees | Entry instruction bytes | Image bytes | Young bytes per 1,000 iterations |
| --- | ---: | ---: | ---: | ---: |
| Single | 2 | 1,024 | 5,892 | 12 |
| Direct | 0 | 712 | 8,887 | 36,000 |
| Barrel | 0 | 712 | 10,390 | 36,000 |

Instruction sizes come from compiling with `--host benchmarks/optimization/print-code.sh`.
Young-generation samples cover one separate call including its result.
Both Go modes reported zero allocations in that probe.

## Profile-guided runtime layout

17 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`, Node.js
26.15.0, Bun 1.4.5 and Go 1.26.8. The local release build at `5c01948`
included pre-existing V8 patch changes. Linking the same objects without
the [startup order](../../docs/runtime.md#startup-code-layout) reproduced
the previous executable byte for byte. The two binaries were the same size.

[Reproduce the comparison](README.md#comparing-runtime-layouts) with
`--compare-layout --rounds 7`. Arrows show unordered → ordered medians.
RSS is peak MiB for the separate one-call startup process and for the
timed batch. First and steady times are milliseconds. Go, Node and Bun
show steady times. All calls agreed, including the array checksum.

| Workload | Startup RSS | Batch RSS | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| trees | 15.39 → 13.94 | 15.68 → 14.00 | 0.041 → 0.042 | 0.348 → 0.360 | 0.872 | 0.551 | 0.357 |
| arrays | 15.29 → 14.02 | 17.22 → 15.58 | 0.164 → 0.178 | 0.248 → 0.254 | 0.421 | 1.442 | 0.437 |
| maps | 15.43 → 14.09 | 29.84 → 28.53 | 0.324 → 0.316 | 1.668 → 1.618 | 1.251 | 2.309 | 1.529 |
| matrix | 15.15 → 14.03 | 18.39 → 16.93 | 0.085 → 0.089 | 0.221 → 0.228 | 0.194 | 0.428 | 0.706 |
| array-copy | 17.30 → 15.96 | 19.27 → 18.08 | 0.159 → 0.139 | 0.072 → 0.070 | 0.228 | 0.122 | 0.132 |
| numeric | 14.98 → 13.84 | 15.05 → 13.86 | 1.382 → 1.385 | 13.707 → 13.746 | 13.719 | 13.896 | 13.821 |

In a separate startup test we alternated the two executables for 40 pairs
after four warm-up pairs per input. Each process made one call without
`--trace`. The inputs were a 1×1 matrix under both profiles, a 64×64 matrix
and a depth-10 tree under the frozen profile. Median peak RSS fell by
1.32–1.38 MiB. Wall-time interquartile ranges overlapped on every input.
The profile was collected on the numeric fixture only.

The seven-round steady medians moved in both directions. We repeated
the timed batches for 40 pairs of processes per workload, alternating
which runner went first and checking each result against Node. The
median within-pair change in steady time ranged from −1.92% to +0.37%.
The interquartile ranges overlapped on all six workloads. We found no
consistent change in steady-state throughput.

## Descending SIMD and Float64 counters (6.4b.4)

Five rounds on 17 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8. The previous host used the V8
patch from `0ce6998` with the same frontend and runtime. First and steady
show previous → new process medians in ms. The other engines show steady
ms. Each workload used 32,768 elements initially and 262,144 after warmup,
except `array-rows` with 16,384 rows of width 4 then 16. Results and
checksums agreed.

```sh
python3 benchmarks/optimization/run.py array-backward array-private-reverse array-fill array-interleave array-rows \
  --rounds 5 --previous-host "$PREVIOUS_HOST"
```

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-backward | 0.130 → 0.151 | 0.075 → 0.064 | 0.128 | 0.293 | 0.278 |
| array-private-reverse | 0.179 → 0.158 | 0.429 → 0.248 | 0.460 | 1.462 | 0.547 |
| array-fill | 0.163 → 0.142 | 0.071 → 0.064 | 0.121 | 0.114 | 0.177 |
| array-interleave | 0.184 → 0.176 | 0.104 → 0.098 | 0.216 | 0.195 | 0.194 |
| array-rows | 0.316 → 0.358 | 0.162 → 0.171 | 0.227 | 0.214 | 0.431 |

Both descending loops emitted `vaddpd` and `vmulpd`. Steady time fell
15% on the managed loop and 42% on the private loop. Their images grew
by 294 and 676 bytes respectively. The managed first call took 0.021 ms
longer. The other three steady differences were smaller than the previous
interquartile ranges. Interleaving and row offsets still use scalar code.

### Retired instructions

For each host, run the same `tlrun` under `perf stat -e instructions:u`
with 24 and 88 copies of the steady input, delta 0.01, without tracing.
Append the same checksum call to both runs where applicable. Subtract
the shorter count from the longer one and divide by 64. This estimates
user-space instructions per additional call, including argument handling
and result printing. Medians of five paired samples follow.

| Workload | Previous | New | Change |
| --- | ---: | ---: | ---: |
| array-backward | 1,906,917 | 1,448,183 | −24.1% |
| array-private-reverse | 6,167,464 | 3,349,460 | −45.7% |
| array-fill | 1,448,169 | 1,448,173 | <0.01% |
| array-interleave | 2,627,689 | 2,627,707 | <0.01% |
| array-rows | 3,692,766 | 3,692,689 | <0.01% |

Across all 26 array and matrix kernels in `run.py`, the largest increase
was 0.003% on `array-stride`. The two allocation probes varied more
(−0.18% and −0.31%). Only the two descending kernels changed image size.
The instruction counts give no evidence of a steady regression on
`array-rows` despite its higher median time.

For example, collect one pair of counts for a managed reverse image with
the following Bash loop. Repeat for each image and compare the medians.

```bash
for n in 24 88; do
  args=()
  for ((i = 0; i < n; ++i)); do args+=('[262144,0.01]'); done
  perf stat -e instructions:u -- v8/out/x64.release/runtime/dist/tlrun \
    "$IMAGE" "${args[@]}" '[0,0]' >/dev/null
done
```

## Managed SIMD with range guards (6.4b.3)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8. First (32,768 elements) and
steady (262,144 elements) show `3d1575a` → new process medians in ms.
Other columns show steady ms. All results and checksums agreed.

```sh
python3 benchmarks/optimization/run.py array-fill array-copy array-scale array-add array-f32 array-interleave \
  --rounds 7 --previous-host "$PREVIOUS_HOST"
```

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-fill | 0.132 → 0.155 | 0.093 → 0.065 | 0.131 | 0.122 | 0.189 |
| array-copy | 0.144 → 0.152 | 0.070 → 0.065 | 0.219 | 0.121 | 0.124 |
| array-scale | 0.133 → 0.159 | 0.070 → 0.061 | 0.204 | 0.129 | 0.135 |
| array-add | 0.154 → 0.156 | 0.119 → 0.081 | 0.300 | 0.126 | 0.161 |
| array-f32 | 0.079 → 0.073 | 0.108 → 0.059 | 0.199 | 0.168 | 0.179 |
| array-interleave | 0.150 → 0.154 | 0.106 → 0.109 | 0.236 | 0.208 | 0.195 |

The x64 addition loop emitted two packed loads, `vaddpd` and a packed
store after two disjointness checks. Its steady median fell by 32%.
Float32 scaling fell by 45%. The copy and scale changes were smaller
than their previous steady interquartile ranges (0.027 and 0.037 ms).
Interleaving still uses the scalar path. First calls were slower on five
workloads, with the largest increase on scaling (0.026 ms).

## Private Float32 storage (6.4b.2)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8. First (32,768 elements) and
steady (262,144 elements) show `13db63c` → new process medians in ms.
Other columns show steady ms. All outputs agreed.

```sh
python3 benchmarks/optimization/run.py array-private-f32 array-private-pair arrays \
  --rounds 7 --previous-host "$PREVIOUS_HOST"
```

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| array-private-f32 | 0.120 → 0.112 | 0.310 → 0.275 | 0.447 | 0.829 | 0.469 |
| array-private-pair | 0.232 → 0.224 | 0.389 → 0.276 | 0.558 | 1.993 | 0.590 |
| arrays | 0.170 → 0.164 | 0.248 → 0.247 | 0.466 | 1.270 | 0.434 |

Steady time fell by 11% for the Float32 fill and 29% for the loop that
fills a Float32 and a Float64 span together. The already vectorized
Float64 control changed by 0.001 ms. The reductions still run in order.

## Private Float64 loops (6.4a.3 and 6.4b.1)

Seven rounds per comparison on 16 December 2026, Linux x64, Ryzen 9 5950X,
V8 `085d36ab`, Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8. Each run rotated
the saved host and the new host with the other engines. All outputs agreed.
First (32,768 elements) and steady (262,144 elements) show previous → new
process medians in ms. The Go, Node and Bun columns show steady ms.

```sh
python3 benchmarks/optimization/run.py arrays array-private-publish array-private-update \
  --rounds 7 --previous-host "$PREVIOUS_HOST"
```

### Scalar grouping

The saved host came from `21a6c49`. Grouping two scalar iterations in
`2741db5` gave mixed results. The steady interquartile range for the new
in-place update was 0.044 ms, larger than its 0.005 ms median change.

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.163 → 0.164 | 0.276 → 0.280 | 0.491 | 1.342 | 0.454 |
| array-private-publish | 0.159 → 0.166 | 0.287 → 0.279 | 0.435 | 1.309 | 0.474 |
| array-private-update | 0.178 → 0.178 | 0.373 → 0.378 | 0.641 | 1.440 | 0.642 |

### Packed Float64 operations

The second run used `2741db5` as its own baseline. The packed loops reduced
steady time by 7–8% on the fill workloads and 14% on the in-place update.
The latter packs both the fill and the update. All three still sum in
scalar order. First-call medians moved by at most 0.010 ms.

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.172 → 0.171 | 0.282 → 0.260 | 0.550 | 1.248 | 0.492 |
| array-private-publish | 0.165 → 0.165 | 0.274 → 0.255 | 0.513 | 1.279 | 0.464 |
| array-private-update | 0.186 → 0.176 | 0.358 → 0.307 | 0.611 | 1.511 | 0.610 |

The x64 disassembly of `array-private-update` included `vaddpd`, `vmulpd`,
`vsubpd` and `vmovdqu`. These measurements cover temporary private Float64
buffers. They do not measure SIMD over managed views or parallel reductions.

## Managed continuations (6.3f.6a)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5, Go 1.26.8. The runner included the saved
`658f580` compiler. First (32,768 elements) and steady (262,144 elements)
show prior → new process medians in ms. Other columns show steady ms.
All outputs agreed. Zeroed forces clearing; managed disables private buffers.

```sh
python3 benchmarks/optimization/run.py array-private-publish arrays --private-buffers --rounds 7
```

| Workload | First | Steady | Zeroed | Managed | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| array-private-publish | 0.217 → 0.158 | 1.260 → 0.281 | 0.359 | 1.223 | 0.437 | 1.261 | 0.437 |
| arrays | 0.165 → 0.159 | 0.275 → 0.282 | 0.354 | 1.226 | 0.500 | 1.237 | 0.444 |

Publishing the scalar result no longer forces a managed allocation for the
temporary view. The already-private control was slightly slower at steady
state. These results do not measure reconstruction of a live view.

## Multiple private buffers (6.3f.5b)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5, Go 1.26.8. The runner included the saved
`960e3c3` compiler. First (32,768 elements) and steady (262,144 elements)
show prior → new process medians in ms. Other columns show steady ms.
All outputs agreed. Zeroed forces clearing; managed disables private buffers.

```sh
python3 benchmarks/optimization/run.py array-private-pair arrays --private-buffers --rounds 7
```

| Workload | First | Steady | Zeroed | Managed | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| array-private-pair | 0.393 → 0.302 | 1.982 → 0.401 | 0.573 | 2.009 | 0.617 | 2.088 | 0.693 |
| arrays | 0.179 → 0.196 | 0.300 → 0.293 | 0.374 | 1.337 | 0.773 | 1.440 | 0.542 |

The pair resolved both targets before construction. Its full-sized call
used 3 MiB of private spans, skipped both clears and showed no increase
in tracked ArrayBuffer bytes. Median peak process RSS dropped from 108.9
to 18.2 MiB. The single-buffer control was slower on the first call.

## Numeric private views (6.3f.5a)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5, Go 1.26.8. The runner included the saved
`449e325` compiler. First (32,768 elements) and steady (262,144 elements)
show prior → new process medians in ms. Other columns show steady ms.
All outputs agreed. Zeroed forces clearing; managed disables private buffers.

```sh
python3 benchmarks/optimization/run.py array-private-f32 array-private-i16 arrays --private-buffers --rounds 7
```

| Workload | First | Steady | Zeroed | Managed | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| array-private-f32 | 0.161 → 0.122 | 0.791 → 0.315 | 0.394 | 0.813 | 0.358 | 0.844 | 0.457 |
| array-private-i16 | 0.142 → 0.072 | 0.498 → 0.266 | 0.342 | 0.498 | 0.295 | 0.625 | 0.615 |
| arrays | 0.168 → 0.187 | 0.277 → 0.285 | 0.354 | 1.255 | 0.468 | 1.290 | 0.437 |

The two narrower views gained private execution and skipped clearing.
The already-private Float64 control was slightly slower in this sample.

## Private initialization (6.3f.4)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5, Go 1.26.8. The runner also included the saved
`e7783bb` host as the prior compiler. First and steady times are prior →
new process medians in ms. Zeroed forces clearing; managed disables private
buffers. These and the reference engines report steady time. Outputs matched.

```sh
python3 benchmarks/optimization/run.py arrays array-private-reverse array-private-partial array-mirror array-reuse --private-buffers --rounds 7
```

| Workload | First | Steady | Zeroed | Managed | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.188 → 0.195 | 0.396 → 0.331 | 0.389 | 1.355 | 0.499 | 1.466 | 0.648 |
| array-private-reverse | 0.287 → 0.198 | 1.348 → 0.448 | 0.549 | 1.282 | 0.469 | 1.483 | 0.735 |
| array-private-partial | 0.181 → 0.184 | 0.339 → 0.338 | 0.339 | 1.320 | 0.484 | 1.265 | 0.364 |
| array-mirror | 0.278 → 0.189 | 1.446 → 0.378 | 0.591 | 1.296 | 0.726 | 1.589 | 0.761 |
| array-reuse | 0.158 → 0.190 | 0.301 → 0.314 | 0.291 | 0.284 | 0.378 | 0.339 | 0.410 |

The partial fill cleared 2 MiB per full-size call. The other three fresh
workloads cleared none. Reverse and mirror also gained private execution
through checked conversions, so use the zeroed column to isolate clearing.
`arrays` was about 5% slower than preallocation on steady calls; first call
did not improve over the prior compiler. `array-reuse` has no private
allocation and ran last, overlapping the start of test runs. Treat its
variation and the exact ratio with caution.

## Private scalar ranges (6.3f.3b)

Seven rounds on 16 December 2026, Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5, Go 1.26.8. The benchmark runner compared a
saved `ae1e8ec` host with private buffers enabled against the new range
lowering before changing the default and bumping the descriptor ABI. Times
are process medians in ms; first and steady show old → new. Other columns
are steady. All engines agreed on outputs.

| Workload | First | Steady | Managed | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.205 → 0.190 | 0.523 → 0.420 | 1.332 | 0.622 | 1.360 | 0.559 |
| array-reuse | 0.204 → 0.190 | 0.300 → 0.322 | 0.303 | 0.401 | 0.325 | 0.447 |
| array-touch | 0.212 → 0.205 | 1.086 → 1.089 | 1.039 | 0.151 | 1.052 | 0.116 |
| array-alloc | 0.083 → 0.067 | 0.483 → 0.407 | 0.477 | 0.109 | 0.008 | 0.336 |

Only `arrays` qualified. Its private copy removed two residual loops'
direct-index checks and still cleared 2 MiB per full-size call. The control
medians varied in both directions. To compare the current default with
managed storage, run `python3 benchmarks/optimization/run.py arrays array-reuse array-touch array-alloc --private-buffers --rounds 7`.

## Guarded private execution (6.3f.3a)

16 December 2026, `849ae92` plus the opt-in implementation. Linux x64,
Ryzen 9 5950X, V8 `085d36ab`, Node.js 26.15.0, Bun 1.4.5, Go 1.26.8.
Five-process medians in ms; first and steady compare the unchanged
default lowering with `--private-buffers` in the same build. The other
engines show steady state. Compare within this run, not across tables.

```sh
python3 benchmarks/optimization/run.py arrays array-reuse array-alloc array-touch trees --private-buffers --rounds 5
```

| Workload | First | Steady | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.280 → 0.230 | 1.380 → 0.572 | 0.980 | 1.372 | 0.687 |
| array-reuse | 0.160 → 0.164 | 0.291 → 0.291 | 0.342 | 0.366 | 0.402 |
| array-alloc | 0.073 → 0.082 | 0.439 → 0.399 | 0.139 | 0.006 | 0.302 |
| array-touch | 0.206 → 0.187 | 1.052 → 1.078 | 0.199 | 1.042 | 0.113 |
| trees | 0.048 → 0.047 | 0.403 → 0.377 | 1.313 | 1.036 | 0.523 |

Only `arrays` used private typed storage. Minor faults fell from 17,048
to 1,604 and peak RSS from 78.2 to 17.8 MiB. Each full-size call cleared
2 MiB of private storage. The private path still checks individual indices
and arithmetic and takes nearly twice the time of `array-reuse`. The
other rows are controls, not evidence of speedups from private buffers.

## Private storage baseline (6.3f.1)

16 December 2026, compiler `e61ff60` with new trace counters and fixtures,
no code generation changes. Linux x64, Ryzen 9 5950X, V8 `085d36ab`,
Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8.

```sh
python3 benchmarks/optimization/run.py arrays array-reuse array-reuse-zero array-mirror array-alloc array-touch --rounds 7 --json /tmp/storage.json
```

Seven-process medians in ms. First is Turbolight at 32,768 elements;
steady columns use 262,144 elements, 24 warm-ups and seven timed calls.
Results matched across engines. Faults and peak RSS cover the whole
Turbolight process. Code is the frozen `run` instruction size in bytes
from a separate AOT trace (see [graph investigation](PROBES.md#typed-array-graph-investigation)).

| Workload | First | Steady | Go | Node | Bun | Minor faults | RSS MiB | Code |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.206 | 1.248 | 0.426 | 1.340 | 0.456 | 17,046 | 77.7 | 2,188 |
| array-reuse | 0.175 | 0.278 | 0.330 | 0.305 | 0.389 | 1,617 | 17.5 | 2,224 |
| array-reuse-zero | 0.171 | 0.311 | 0.454 | 0.362 | 0.417 | 1,616 | 17.4 | 2,284 |
| array-mirror | 0.222 | 1.370 | 0.425 | 1.599 | 0.692 | 17,044 | 77.8 | 2,580 |
| array-alloc | 0.068 | 0.398 | 0.079 | 0.006 | 0.271 | 7,105 | 39.0 | 628 |
| array-touch | 0.197 | 1.095 | 0.105 | 1.121 | 0.114 | 17,052 | 77.7 | 1,592 |

Across all full-size calls, Turbolight's net ArrayBuffer accounting grew
by exactly 2 MiB per call for the four fresh workloads and zero for both
reuse controls. The separate 1,000-element young-generation probe reported
124 bytes for `arrays` versus 12 for `array-reuse`, excluding backing stores.
The two publishing controls have the same accounting growth but very
different page faults. Assigned bytes are not resident bytes.

Explicitly clearing the active prefix before overwriting it added 0.033 ms
to the reuse median, far less than the 0.970 ms fresh/reuse gap. This
supports trying reuse with mandatory zeroing first. It does not isolate
the cost of zeroing in a future private path: the control calls `fill`,
uses a module binding and touches already reused pages.

## Numeric views

Controlled comparison against `d05beff` on 16 December 2026, Linux x64,
AMD Ryzen 9 5950X, pinned V8 `085d36ab`, Node.js 26.15.0, Bun 1.4.5 and
Go 1.26.8. Run the same fixtures and runner with each compiler:

```sh
python3 benchmarks/optimization/run.py array-f32 array-mixed array-clamp array-scale matrix-kernel --rounds 7
```

Seven-process medians in milliseconds. First is the smaller Turbolight
first call. Other columns show steady state; Go, Node and Bun are from
the candidate run. Results and output checksums matched across engines.

| Workload | First, before → after | Before | After | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| array-f32 | 0.086 → 0.073 | 0.186 | 0.091 | 0.206 | 0.169 | 0.166 |
| array-mixed | 0.030 → 0.021 | 0.253 | 0.169 | 0.201 | 0.271 | 0.244 |
| array-clamp | 0.043 → 0.031 | 0.367 | 0.263 | 0.512 | 0.324 | 0.292 |
| array-scale | 0.137 → 0.133 | 0.071 | 0.078 | 0.198 | 0.138 | 0.135 |
| matrix-kernel | 0.015 → 0.016 | 0.155 | 0.159 | 0.279 | 0.370 | 0.648 |

The first three kernels now version their loops with two bounds guards.
Steady-state time fell 51%, 33% and 28%, respectively. The second loop
copy increased x64 `run` instruction sizes from 2,328 to 2,760 bytes,
2,536 to 3,004 and 2,460 to 3,020. The fast paths retain Float32 widening
and narrowing, signed Int16 loads and ties-to-even rounding for clamping.
The two already-versioned Float64 controls measured 10% and 3% slower;
this comparison alone does not establish a cause.

## Nested loop guards

Controlled comparison on 16 December 2026 against `7e0c486`, Linux x64,
AMD Ryzen 9 5950X, same pinned V8, Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8.
Use the same fixtures and runner with each compiler:

```sh
python3 benchmarks/optimization/run.py matrix matrix-kernel array-interleave array-backward array-add array-rows --rounds 7
```

Seven-process medians in milliseconds. First is the smaller Turbolight
first call. Other columns show steady state; Go, Node and Bun come from
the candidate run. Results and output checksums matched across engines.

| Workload | First, before → after | Before | After | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| array-rows | 0.363 → 0.312 | 0.191 | 0.164 | 0.235 | 0.214 | 0.439 |
| matrix-kernel | 0.015 → 0.016 | 0.181 | 0.154 | 0.269 | 0.360 | 0.654 |
| matrix | 0.092 → 0.106 | 0.239 | 0.219 | 0.198 | 0.425 | 0.717 |
| array-interleave | 0.158 → 0.152 | 0.113 | 0.099 | 0.234 | 0.202 | 0.191 |
| array-backward | 0.132 → 0.130 | 0.080 | 0.079 | 0.128 | 0.293 | 0.271 |
| array-add | 0.179 → 0.175 | 0.114 | 0.115 | 0.306 | 0.128 | 0.151 |

In `array-rows`, x64 code now converts the width before the row loop,
not after the first store of each row. Each row still checks its exclusive
end against the view length and the Int32 ceiling. `matrix-kernel` moves
trip checks across two loops, `matrix` across one. Steady-state times fell
14%, 15% and 8% respectively, but both matrix first calls were slower.
The x64 `run` instruction sizes changed from 2,752 to 2,848 bytes for
`array-rows`, 3,600 to 3,572 for `matrix-kernel` and 4,808 to 4,728 for
`matrix`. The changes combine guard placement and simpler range checks;
the run does not isolate their individual contributions. The last three
controls have no nested loops, so do not attribute their timing changes
to hoisting.

## Affine indices and descending loops

Controlled comparison on 16 December 2026 against `973acb2`, Linux x64,
AMD Ryzen 9 5950X, same pinned V8, Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8.
Use the same fixtures and runner with each compiler:

```sh
python3 benchmarks/optimization/run.py array-interleave array-backward array-add array-stride array-reuse matrix --rounds 7
```

Seven-process medians in milliseconds. First is the smaller Turbolight
first call. Other columns show steady state; Go, Node and Bun come from
the candidate run. The runner verifies results and output checksums.

| Workload | First, before → after | Before | After | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| array-interleave | 0.177 → 0.154 | 0.275 | 0.102 | 0.219 | 0.193 | 0.202 |
| array-backward | 0.160 → 0.136 | 0.279 | 0.081 | 0.132 | 0.287 | 0.269 |
| array-add | 0.152 → 0.151 | 0.108 | 0.109 | 0.290 | 0.129 | 0.145 |
| array-stride | 0.014 → 0.010 | 0.032 | 0.028 | 0.029 | 0.031 | 0.030 |
| array-reuse | 0.161 → 0.150 | 0.279 | 0.274 | 0.317 | 0.304 | 0.392 |
| matrix | 0.094 → 0.103 | 0.344 | 0.234 | 0.199 | 0.418 | 0.722 |

The interleaved fast loop proves both offsets into one input separately.
The backward fast loop uses integer addressing instead of checking a
Float64-to-integer conversion per store. The cost of keeping the original
loop is visible in the x64 `run` instruction size: 2,404 → 2,868 bytes
for interleave and 2,152 → 2,456 for backward. The matrix inner loop
now versions two row-relative indices; its first call was slightly slower
despite better steady state. These are scalar results, not SIMD.

## Native scalar loop versioning

Controlled comparison on 16 December 2026 against `b11420a`, Linux x64,
AMD Ryzen 9 5950X, same pinned V8, Node.js 26.15.0, Bun 1.4.5 and Go 1.26.8.
Run on each build:

```sh
python3 benchmarks/optimization/run.py array-add array-fill array-sum array-dot array-stride array-reuse arrays matrix --rounds 7
```

Milliseconds, seven-process medians. First is the smaller first call on
Turbolight. Other columns are steady state; Go, Node and Bun are from the
candidate run. Each engine must match the results and output checksums.

| Workload | First, before → after | Before | After | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| array-add | 0.163 → 0.178 | 0.256 | 0.111 | 0.306 | 0.135 | 0.208 |
| array-fill | 0.141 → 0.128 | 0.136 | 0.093 | 0.123 | 0.116 | 0.186 |
| array-sum | 0.025 → 0.024 | 0.180 | 0.178 | 0.177 | 0.408 | 0.181 |
| array-dot | 0.033 → 0.029 | 0.188 | 0.179 | 0.194 | 0.959 | 0.186 |
| array-stride | 0.012 → 0.013 | 0.029 | 0.031 | 0.032 | 0.040 | 0.036 |
| array-reuse | 0.156 → 0.162 | 0.333 | 0.276 | 0.317 | 0.309 | 0.377 |
| arrays | 0.230 → 0.216 | 1.282 | 1.241 | 0.529 | 1.279 | 0.446 |
| matrix | 0.089 → 0.099 | 0.335 | 0.339 | 0.213 | 0.422 | 0.734 |

`array-add` saved 57% of steady time, `array-fill` 32% and `array-reuse`
17%. The first call did not consistently improve. Ordered sum barely
changed; stride and matrix were slightly slower. Only a direct-index loop
in `matrix` qualified, not its nested multiply. Fresh allocation and first
writes remain separate costs.

Disassembly of `array-add` shows the fast path unrolled four times with
scalar loads, additions, stores and integer loop comparisons. There are no
per-element bounds or overflow branches in that path. The original loop
remains in the same function. The cost in entry instruction bytes was
2,456 → 2,772 for `array-add`, 2,036 → 2,364 for `array-fill`, 928 → 1,308
for `array-sum` and 1,528 → 2,224 for `array-reuse` (two versioned loops).
The size cost for little gain on reductions warrants a profitability check
before extending versioning to larger bodies.

## Reusable private regions

Controlled comparison on 16 December 2026, Linux x64, AMD Ryzen 9 5950X.
The control was `d35a840`; the candidate replaced the two stack attempts
with one demand-paged mapping on the same V8 pin. Both runs used Node.js
26.15.0, Bun 1.4.5 and Go 1.26.8. Reproduce on each build with
`python3 benchmarks/optimization/run.py trees-depth --rounds 5 --json sweep.json`.

Milliseconds, five-process medians. Each depth runs in a fresh process.
First is Turbolight's first call at that depth; remaining columns are
steady time after 24 warm-ups. No-unboxed keeps inlining enabled. It and
the other engines are from the candidate run.

| Depth | First, before → after | Before | After | No-unboxed | Go | Node | Bun |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 0.019 → 0.014 | 0.006 | 0.005 | 0.023 | 0.021 | 0.012 | 0.021 |
| 10 | 0.037 → 0.041 | 0.021 | 0.022 | 0.062 | 0.064 | 0.035 | 0.044 |
| 11 | 0.399 → 0.086 | 0.054 | 0.043 | 0.084 | 0.203 | 0.075 | 0.085 |
| 14 | 0.754 → 0.640 | 0.377 | 0.366 | 0.639 | 0.835 | 0.681 | 0.525 |
| 15 | 8.024 → 1.322 | 1.562 | 0.760 | 1.414 | 2.119 | 1.237 | 1.437 |
| 16 | 11.820 → 2.635 | 2.550 | 1.499 | 2.439 | 3.977 | 2.699 | 3.354 |
| 17 | 23.041 → 5.257 | 6.898 | 3.057 | 6.776 | 11.084 | 6.426 | 7.795 |
| 18 | 43.350 → 45.031 | 11.742 | 12.381 | 10.974 | 20.336 | 10.304 | 11.823 |

Depths 15–17 now allocate only 12 young bytes for the public result.
At depth 17, median process peak RSS fell from 110.2 to 19.9 MiB.
The cliff moved, not disappeared: depth 18 fills the 4 MiB region before
ordinary execution, costing 5% more steady time than the previous build.
Raising the cap alone would not satisfy the call budget.

In a separate trace, depth 17 used 4,194,288 record bytes and all 4 MiB
were resident. Subsequent depth-8 calls each used 8,176 record bytes.
The eighth small call reduced residency to 512 KiB and took 0.234 ms,
versus about 0.006 ms for adjacent calls. The reservation stayed constant.
This one-off discard cost is not in the fixed-depth medians.

## Checked integer indices

Controlled comparison on 16 December 2026, Linux x64, AMD Ryzen 9 5950X.
The control was `ccee07d`; the candidate added checked index specialization
to the AOT host on the same V8 pin. Both runs used Node.js 26.15.0, Bun
1.4.5 and Go 1.26.8. Each used the [same runner and inputs](README.md):

```sh
python3 benchmarks/optimization/run.py arrays array-reuse array-fill matrix matrix-kernel array-sum array-add --rounds 7
```

Milliseconds, seven-process medians. First shows Turbolight's smaller first
call before and after the change. Remaining times are steady state; the
other engines are from the candidate run. Savings use unrounded times.

| Workload | First, before → after | Before | After | Time saved | Go | Node | Bun |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| arrays | 0.286 → 0.228 | 1.586 | 1.288 | 19% | 0.389 | 1.239 | 0.473 |
| array-reuse | 0.189 → 0.167 | 0.593 | 0.324 | 45% | 0.325 | 0.308 | 0.375 |
| array-fill | 0.160 → 0.140 | 0.288 | 0.143 | 51% | 0.125 | 0.117 | 0.188 |
| matrix | 0.111 → 0.103 | 0.607 | 0.336 | 45% | 0.197 | 0.411 | 0.732 |
| matrix-kernel | 0.028 → 0.019 | 0.507 | 0.280 | 45% | 0.272 | 0.377 | 0.669 |
| array-sum | 0.038 → 0.024 | 0.299 | 0.179 | 40% | 0.177 | 0.395 | 0.179 |
| array-add | 0.166 → 0.160 | 0.312 | 0.225 | 28% | 0.295 | 0.124 | 0.141 |

`matrix` no longer converts each floating-point index to an integer and
back to check exactness. Its entry shrank from 4,900 to 3,776 instruction
bytes. The inner loop still checks overflow and bounds and converts its
counter to compare with the numeric limit. `arrays` shrank from 1,700 to
1,488 bytes. Default builds took 1.26–1.42 seconds before and 1.25–1.36
seconds after (one build per workload, not a compilation speed estimate).

Reuse and ordered sum are now close to Go, but fresh arrays still take
over three times as long. This change does not address backing storage or
first writes. `array-add` still trails Node and Bun; all results are scalar.

## Historical baseline

On 14 December 2026, the suite ran on an AMD Ryzen 9 5950X with Linux x64.
It used Turbolight at `a32cba1`, Go 1.26.8 (`GOAMD64=v1`), Node.js 26.15.0
and Bun 1.4.5. See the [method and inputs](README.md) to repeat the tests.

## Follow-up on recursive calls and inline fields

The original tables below predate closed recursive calls. With the new x64
path, `python3 benchmarks/optimization/run.py trees --rounds 7` on the same
CPU model and engine versions gave these medians in milliseconds.

| Engine | First call, depth 10 | Steady, depth 14 | Young bytes, depth 8 |
| --- | ---: | ---: | ---: |
| Turbolight default | 0.046 | 0.360 | 12 |
| Turbolight private | 0.037 | 0.370 | 12 |
| Turbolight ordinary | 0.110 | 0.708 | 30,648 |
| Node.js | 0.653 | 0.697 | — |
| Bun | 0.739 | 0.412 | — |
| Go | 0.104 | 0.895 | — |

Each private node uses 16 bytes of stack storage outside the young
generation. The remaining 12 bytes hold the fractional JS return. The
private and ordinary configurations both disable inlining.

A separate seven-process comparison kept inlining enabled in both builds
and disabled private calls in the control with `--no-unboxed-calls`. Each
process ran 32 identical calls and used the median of the final seven.
At depth 14 the default took 0.358 ms versus 0.598 ms for delta 0.01,
and 0.367 ms versus 0.552 ms for delta 1. At depth 15 with delta 0.01,
the default took **1.570 ms versus 1.465 ms**. The graph exceeds 512 KiB
and the original native computation runs after both private attempts.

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
