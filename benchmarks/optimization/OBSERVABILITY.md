# Recovery tracing and timing

[Experiment index](README.md#experiment-reports) · [Trace format](../../DEVELOPMENT.md#reading-a-trace) · [Invocation-only recovery](INVOCATION.md)

Milestone 3.5 separates three observations for each call. The runner
records the initial tier, every exit by the entry or a helper, and whether
native code remains attached after Promise settlement. The second call in
the [multiplication example](../../docs/recovery.md#observing-an-invocation)
starts in TurboFan, resumes in Ignition and retains the entry. Claiming
uninterrupted native execution fails on that call in both profiles.

## Returning to numeric inputs

All six [probes](README.md#recovery-probes) retained the entry on every
call. The traces showed 512 exits for 1,024 alternating calls and 1,024
exits for 1,024 sustained misses. In the helper probe, only the helper
exited. **After 64 consecutive misses, the first numeric hit ran natively**
and all 1,023 subsequent hits did too. Repeated misses still pay the
deoptimization cost on each call.

Seven rounds on one CPU measured the same images without exit logging,
using a new process per sequence. Cells show median nanoseconds per call
and the range across rounds. The last column covers all 1,024 numeric hits
after the burst. Each probe also had an isolated miss after its first hit.
The isolated miss medians ranged from 42 to 78 µs, separate from steady
miss cost. Node and Bun checked all results on the emitted JavaScript.

| Probe | Hits | Sustained misses | First hit after burst | Hits after burst |
| --- | ---: | ---: | ---: | ---: |
| Multiply, frozen | 100 [90–110] | 1,162 [1,152–2,084] | 120 [110–190] | 90 [90–90] |
| Multiply, compatible | 90 [90–100] | 1,182 [1,162–1,793] | 120 [120–131] | 90 [90–90] |
| Loop, frozen | 933 [932–942] | 13,526 [13,386–28,343] | 982 [962–1,002] | 942 [942–952] |
| Loop, compatible | 942 [932–942] | 13,606 [13,465–13,796] | 982 [972–1,092] | 942 [932–962] |
| Helper, frozen | 90 [90–90] | 1,093 [1,082–1,123] | 140 [120–180] | 90 [90–90] |
| Helper, compatible | 90 [90–100] | 1,132 [1,112–1,162] | 131 [120–151] | 90 [90–90] |

**Measurement check.** Reading per-call counters through a Node pipe
affected short calls even though the runner prints them outside the timer.
In 18 alternating pairs using one frozen multiplication image and CPU,
the process medians for hits were 101–270 ns with a pipe and 90–100 ns
with a file. Sustained misses took 2,034–2,815 ns and 1,152–1,543 ns
respectively. The driver now opens a temporary file before launch and
reads it after exit. In a separate ten-pair comparison on the milestone 3
image, the saved timing-only runner and the new `--timing` mode measured
1,137 and 1,142 ns per sustained miss.

## Runtime controls

Three rounds of [run.py](run.py) used both `--previous-host` and
`--previous-runner`. All ten workloads agreed across Turbolight, Go,
Node, Bun and scriptc. The two hosts produced the same image sizes.
Young-generation allocation probes matched across both hosts and runners.

A follow-up alternated runners on the same image on one CPU for 14 rounds.
The first seven workloads used saved milestone 3 images. The last three
used fresh images. All steady ranges overlapped. For example, the initial
three rounds suggested a 16% gain on maps, which fell to 0.2% here.
Each cell gives milliseconds per steady call, the median and observed range.

| Workload | Milestone 3 | Milestone 3.5 |
| --- | ---: | ---: |
| trees | 0.352 [0.343–0.483] | 0.352 [0.340–0.371] |
| numeric | 13.660 [13.595–14.241] | 13.672 [13.593–13.886] |
| matrix-kernel | 0.162 [0.157–0.210] | 0.162 [0.157–0.171] |
| array-private-reverse | 0.241 [0.237–0.295] | 0.240 [0.237–0.298] |
| chain-single | 11.484 [11.241–11.936] | 11.347 [11.260–11.892] |
| chain-direct | 11.548 [11.441–12.007] | 11.515 [11.470–11.759] |
| chain-barrel | 11.535 [11.456–11.678] | 11.559 [11.421–11.817] |
| arrays | 0.259 [0.243–0.301] | 0.250 [0.242–0.302] |
| maps | 1.550 [1.518–1.657] | 1.547 [1.498–1.654] |
| matrix | 0.219 [0.213–0.254] | 0.215 [0.210–0.250] |

The runner shrank by eight bytes to 23,254,024 bytes. Executable mappings
sampled after loading totaled 540,272 KiB for both runners. Median peak
RSS differences ranged from −656 to +306 KiB. Median image loading
differences ranged from −35 to +71 µs. These runs establish no consistent
memory or loading improvement.

## Build scaling

The standard [build benchmark](build_times.py) passed one round. A paired
sweep reused its multiplication generator, disabled inlining and alternated
hosts for three rounds. Each fresh-cache build was followed by another
process with the same user caches and a new output directory. The direct
import layout puts each helper in its own module. All image sizes matched.

![Cold and warm build medians and ranges by helper count](../../docs/observability-builds.svg)

Cold single-file compilation on 3.5 averaged 13.04, 4.06 and 2.21 ms per
helper at 32, 128 and 512 helpers. Marginal costs rose from 0.74 to 1.07
to 1.59 ms per additional helper across successive intervals starting at
one helper. Imports cost 9.01 and 10.10 ms per additional helper up to 128.
Single-file median image loading grew from 4.13 to 47.79 ms between 128
and 512 helpers. Loading remains a [separate scaling problem](../../ROADMAP.md#compilation-and-image-loading).

At 512 helpers the first three warm builds suggested a slowdown from
1,148 to 1,210 ms. A five-round confirmation with the opposite starting
order measured 1,149 [1,113–1,196] and 1,127 [1,086–1,163] ms. Cold
medians were both 1,145 ms. The warm compiler peak RSS medians were
120.4 and 119.6 MiB, versus 14.5 and 14.7 MiB for the runners.

## Environment

Linux x64, Ryzen 9 5950X, V8 `085d36ab1dac`, Node 26.15.0, Bun 1.4.5,
Go 1.26.8 and scriptc 0.6.0. The saved milestone 3 binaries implement
`a69b64a`. The milestone 3.5 working tree is based on `c1ce8ea` and
includes the frozen global lookup fix. SHA-256 prefixes identify the
host and deployment runner used for each comparison.

| Revision | Host | Runner |
| --- | --- | --- |
| 3 | `9b2066e93b36` | `9536f2b78660` |
| 3.5 | `32ed8bea2b80` | `b33554b76772` |
