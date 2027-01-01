# Invocation-only deoptimization

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

An unexpected string in a 1,000-iteration loop used to retire the
entry. With [invocation-only recovery](../../docs/recovery.md#invocation-only-deoptimization),
later numeric calls take about **0.95 µs** in the frozen profile,
down from 11.20 µs. A stream of strings pays for deoptimization on every
call. A single multiplication took 1.14 µs per sustained miss
compared with 0.11 µs after retirement.

Measurements used Linux x64 on a Ryzen 9 5950X with V8 `085d36ab1dac`,
Node 26.15.0, Bun 1.4.5 and Go 1.26.8. The baseline is `3c630fc`,
M2 is `e379cec` and M3 includes the peer review changes. Pairs compare
M2 → M3 and triples compare baseline → M2 → M3. Values are medians,
with observed ranges in brackets. Compiler host sizes in bytes were
52,796,600 → 52,811,040 → 52,824,296. Runner sizes were
23,249,144 → 23,249,144 → 23,254,032.

## Evidence from installed images

For `run(x, y)` returning `x * y`, the sequence `[2,3]`, `[2,"4"]`,
`[3,4]` gave `6`, `8` and `12` on one instance. All three builds used
the same input and ran on the M3 runner.

| Build | Image bytes | Installed exit and reason | Argument | Native after each call |
| --- | ---: | --- | ---: | --- |
| M2 release | 2,412 | −1, unknown | −1 | 1, 0, 0 |
| M2 with source positions | 2,538 | 1, not a Number or Oddball | −1 | 1, 0, 0 |
| M3 release | 2,443 | 1, not a Number or Oddball | 1 | 1, 1, 1 |

The diagnostic M2 build used `--trace-turbo-graph`. Its relocation
survived installation, but it gave no provenance for the operand.
In M3 both checks resume at bytecode offset 2. Passing a string on the
left instead identifies exit 0 and argument 0. Both release builds emitted
344 x64 instruction bytes. Only relocated operands differed in disassembly.
The M3 image grew by 18 relocation bytes and a 13-byte table.
The [invocation tests](../../compiler/invocation.test.mjs) used a frame observer to verify
the actual Ignition resume and TurboFan re-entry, including after a
throwing coercion and garbage collection.

## Miss cost and recovery

- **mul** multiplies its arguments. The hit is `[2,3]` and the miss is `[2,"4"]`.
- **loop** starts at zero and sums `x * i` for `0 <= i < n`. Inputs
  are `[1000,2]` and `[1000,"2"]`.
- **helper** calls a separate `times(x)` returning `x * 2` with
  `--no-inline`. The inputs are `[1]` and `["4"]`. In M2 the caller
  already stays native, but the public helper retires on a miss.

Nine rounds on one CPU rotated the three builds. Node and Bun checked
the same emitted JavaScript. Each process loaded a fresh instance.
The isolated miss immediately followed the first hit. A further 1,024
hits measured recovery. Separate 1,024-call sequences measured all hits,
alternating hits and misses, and all misses. Steady samples exclude
the first 64 calls of each sequence. Alternating columns separate
the two kinds of calls. To exclude diagnostic I/O from the call timer,
the M3 timing runner was relinked with only `TurbolightAot::trace_deopt`
set to `false`. The normal runner supplied the exit traces above.

| Probe | First hit ns | M2 isolated miss µs | M3 isolated miss µs | Hits ns | Recovered ns | Alternating hits ns | Alternating misses ns | Sustained misses ns |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| mul-frozen | 1022 → 1042 | 52.2 [47.3–76.9] | 68.5 [53.8–134.4] | 90 → 90 | 100 → 100 → 90 | 101 → 101 | 120 → 1162 | 110 → 1143 |
| mul-compat | 1072 → 1042 | 50.5 [45.1–62.0] | 61.1 [52.4–92.3] | 90 → 90 | 91 → 91 → 90 | 110 → 110 | 120 → 1212 | 110 → 1152 |
| loop-frozen | 2004 → 2054 | 87.8 [65.4–120.6] | 93.4 [76.8–113.0] | 942 → 942 | 11011 → 11201 → 952 | 10174 → 1117 | 14322 → 17723 | 14307 → 16121 |
| loop-compat | 1884 → 1963 | 72.6 [68.5–90.4] | 85.6 [77.8–107.8] | 951 → 952 | 11141 → 11041 → 952 | 10530 → 1122 | 14593 → 16946 | 16360 → 17508 |
| helper-frozen | 1022 → 1503 | 58.4 [53.0–70.6] | 66.1 [58.1–87.5] | 81 → 90 | 120 → 90 → 90 | 91 → 100 | 120 → 1132 | 110 → 1103 |
| helper-compat | 942 → 1001 | 51.5 [46.0–73.4] | 62.8 [57.9–86.7] | 90 → 90 | 120 → 81 → 90 | 90 → 101 | 111 → 1162 | 110 → 1132 |

The first miss was slower in M3 in all six nine-round comparisons,
with overlapping ranges. To check for a repeatable regression, a
second run rotated fresh copies of the runners over 27 rounds, with a
hit, a miss and a hit per process. The middle column of timings holds
the image constant while switching runners. The last two columns hold
the runner constant while switching images. The first-miss differences
were smaller or reversed, so these runs cannot establish a consistent
first-miss cost for the new metadata.

| Probe | M2 image and runner µs | M2 image on M3 runner µs | M3 image and runner µs |
| --- | --- | --- | --- |
| mul-frozen | 53.7 [41.8–70.0] | 64.8 [51.2–185.2] | 58.0 [37.9–177.4] |
| mul-compat | 56.7 [41.2–103.5] | 58.0 [46.9–138.1] | 55.9 [39.5–97.8] |
| loop-frozen | 92.1 [70.5–140.1] | 94.6 [75.2–136.5] | 86.6 [63.8–223.7] |
| loop-compat | 84.2 [62.8–118.0] | 93.2 [67.1–153.4] | 86.5 [63.7–570.3] |
| helper-frozen | 58.3 [43.7–137.8] | 63.4 [49.1–133.0] | 55.9 [41.5–92.4] |
| helper-compat | 54.2 [39.0–78.4] | 59.4 [42.1–97.3] | 51.0 [34.2–141.0] |

Launch is a single one-call process wall time including startup,
load, execution and shutdown. Load is the runner's image read,
validation, installation and initialization timer. Compiler and runner
peak RSS are separate. Young bytes are for the last recovered call.

| Probe | Image bytes | Compiler MiB | Runner MiB | Load µs | Launch ms | Young bytes |
| --- | --- | --- | --- | --- | --- | --- |
| mul-frozen | 2412 → 2412 → 2443 | 93.6 → 94.1 | 14.3 → 13.7 | 395 → 439 | 19.09 → 7.54 | 0 → 0 |
| mul-compat | 2412 → 2412 → 2443 | 94.6 → 91.8 | 14.3 → 13.7 | 394 → 426 | 6.30 → 6.75 | 0 → 0 |
| loop-frozen | 3011 → 3011 → 3042 | 93.3 → 92.7 | 14.5 → 13.8 | 439 → 456 | 6.47 → 6.50 | 0 → 0 |
| loop-compat | 3011 → 3011 → 3042 | 94.2 → 94.1 | 14.3 → 13.8 | 435 → 457 | 6.32 → 8.40 | 0 → 0 |
| helper-frozen | 3316 → 3353 → 3370 | 94.5 → 93.3 | 14.3 → 13.9 | 417 → 519 | 6.41 → 7.16 | 0 → 0 |
| helper-compat | 3316 → 3353 → 3370 | 94.0 → 91.8 | 14.2 → 13.8 | 402 → 453 | 6.41 → 8.53 | 0 → 0 |

## Throughput controls

[run.py](run.py) measured three rounds with `--previous-host`. Both
Turbolight images used the current runner. The harness now rejects
reported deoptimizations in throughput samples, even if the native entry
survives. Each engine cell lists first call / steady call in milliseconds.
The [workload sizes](run.py) can differ for these calls.

| Workload | Launch ms | M2 | M3 | Node | Bun | Go |
| --- | --- | --- | --- | --- | --- | --- |
| trees | 8.57 → 9.45 | 0.055 / 0.379 | 0.069 / 0.388 | 0.589 / 0.713 | 0.944 / 0.841 | 0.160 / 1.297 |
| numeric | 7.90 → 7.46 | 1.484 / 14.621 | 1.422 / 14.300 | 2.770 / 14.550 | 3.345 / 14.358 | 1.497 / 14.391 |
| matrix-kernel | 7.06 → 7.11 | 0.014 / 0.168 | 0.015 / 0.164 | 1.041 / 0.365 | 1.169 / 0.657 | 0.044 / 0.277 |
| array-private-reverse | 7.38 → 7.37 | 0.209 / 0.256 | 0.193 / 0.262 | 2.540 / 1.718 | 1.147 / 0.612 | 0.218 / 0.486 |
| chain-single | 7.39 → 7.93 | 1.263 / 11.853 | 1.207 / 11.876 | 2.835 / 9.670 | 3.253 / 10.105 | 0.875 / 7.283 |
| chain-direct | 8.52 → 7.95 | 1.202 / 12.158 | 1.195 / 11.789 | 6.893 / 55.304 | 3.291 / 9.862 | 0.725 / 7.683 |
| chain-barrel | 7.15 → 7.88 | 1.195 / 11.617 | 1.157 / 11.638 | 8.541 / 55.968 | 3.378 / 10.222 | 0.831 / 7.370 |

A second comparison used each host's matching runner, with CPU
affinity and nine interleaved rounds. All seven retained their young
allocation counts. The ranges overlap for each pair of steady times.

| Workload | Image bytes | Compiler MiB | Runner MiB | Young bytes | Load µs | Baseline steady ms | M2 steady ms | M3 steady ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| trees | 12397 → 8847 → 8942 | 94.4 → 94.2 | 14.8 → 14.9 | 12 | 464 → 452 | 0.358 [0.351–0.366] | 0.356 [0.348–0.456] | 0.366 [0.352–0.562] |
| numeric | 3120 → 3120 → 3151 | 93.1 → 93.2 | 14.8 → 14.8 | 12 | 405 → 410 | 13.925 [13.774–14.286] | 13.902 [13.777–14.151] | 13.971 [13.769–14.338] |
| matrix-kernel | 11801 → 11801 → 11820 | 94.2 → 94.9 | 15.2 → 15.4 | 0 | 570 → 574 | 0.168 [0.162–0.187] | 0.180 [0.163–0.199] | 0.171 [0.161–0.181] |
| array-private-reverse | 7596 → 7459 → 7542 | 92.2 → 94.8 | 16.4 → 16.5 | 12 | 415 → 407 | 0.251 [0.242–0.283] | 0.248 [0.238–0.281] | 0.247 [0.243–0.294] |
| chain-single | 5892 → 5892 → 5926 | 92.7 → 94.6 | 14.7 → 14.9 | 12 | 429 → 466 | 11.786 [11.559–13.767] | 11.689 [11.464–12.811] | 11.836 [11.510–12.215] |
| chain-direct | 8893 → 8893 → 8927 | 93.8 → 94.7 | 15.0 → 15.0 | 12 | 493 → 520 | 11.708 [11.400–12.136] | 11.703 [11.449–11.919] | 11.703 [11.454–12.069] |
| chain-barrel | 10396 → 10396 → 10430 | 94.7 → 94.5 | 14.9 → 15.0 | 12 | 637 → 571 | 12.060 [11.872–12.724] | 12.112 [11.682–12.462] | 12.073 [11.562–12.394] |

Early runs showed about 1 MiB higher peak RSS on M3. With the same
numeric image on both runners, the largest difference in
`/proc/PID/smaps` was in resident executable pages. Copying the M2
binary alone raised its executable residency by about 0.7 MiB.
The table reports peak RSS using fresh copies of **both** runners.
The largest difference between medians was 0.16 MiB in that comparison.
Executable mappings after load totaled 540,272 KiB including virtual
reservations. The reverse array workload used 2,097,152 temporary bytes
in a 4,194,304-byte reservation, with 2,101,248 resident bytes. At depth
14 the tree used 524,272 temporary bytes, with 524,288 resident. Young
allocation samples measure bump-pointer changes within one allocation
area. They do not measure total managed heap residency.

## Build scaling

[build_times.py](build_times.py) supplied the helper generator, fresh
cache directories and cold and warm build procedure. Each helper
multiplies one parameter by its own constant. The paired runs disabled
inlining, rotated sizes and hosts for three rounds, and kept either
one module or a separate imported module per helper. Both modes use
a new process. Warm builds reuse the directory after removing the
image. Node and Bun checked the results of the emitted modules.
The RSS columns show the maximum observed peaks across both modes.

![Build time against helper count for single and linked modules](../../docs/invocation-builds.svg)

| Helpers / modules | Source bytes | Cold ms | Warm ms | Image bytes | Compiler MiB | Runner MiB | Load µs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 / 1 | 140 | 463 [447–482] → 445 [435–478] | 441 [418–481] → 441 [418–445] | 3457 → 3474 | 94.0 → 94.0 | 15.1 → 15.1 | 435 → 433 |
| 32 / 1 | 2379 | 468 [454–513] → 505 [452–517] | 463 [454–521] → 494 [491–507] | 42954 → 43529 | 96.1 → 96.3 | 15.1 → 15.1 | 955 → 902 |
| 128 / 1 | 9474 | 640 [584–658] → 617 [577–659] | 626 [605–675] → 627 [626–681] | 164853 → 167060 | 103.4 → 104.1 | 15.3 → 15.3 | 4749 → 5046 |
| 512 / 1 | 38658 | 1371 [1243–1495] → 1315 [1279–1363] | 1289 [1248–1420] → 1275 [1227–1379] | 658247 → 666983 | 126.4 → 120.5 | 16.1 → 16.2 | 54277 → 51852 |
| 1 / 2 | 165 | 429 [419–462] → 436 [424–451] | 418 [416–442] → 461 [428–468] | 5082 → 5099 | 94.0 → 93.8 | 15.2 → 15.4 | 488 → 479 |
| 32 / 33 | 3225 | 813 [787–816] → 800 [794–808] | 757 [743–861] → 788 [741–852] | 91179 → 91754 | 99.8 → 100.8 | 15.3 → 15.5 | 1076 → 1035 |
| 128 / 129 | 12970 | 1850 [1712–1885] → 1802 [1680–1957] | 1824 [1720–1995] → 1827 [1686–1923] | 356099 → 358306 | 113.2 → 111.9 | 15.8 → 15.9 | 2893 → 2819 |

For the last two single-module intervals, cold build costs per additional
helper were 1.80 and 1.90 ms in M2 and 1.16 and 1.82 ms in M3. For direct
imports the corresponding costs per extra module were 12.39 and 10.81 ms
in M2 and 11.74 and 10.43 ms in M3. The last single-module interval
cost more per helper than the previous one in M3, though it remained
within the M2 cost for that interval. Image growth was 1.33% for 512 helpers
and 0.62% for 129 modules. The single-module load timer rises much
faster than compilation at the largest sizes in both versions. That
pre-existing scaling issue deserves separate investigation.

The stock script also ran once with default inlining, Go and scriptc
0.6.0. Turbolight's cold builds for 1, 32, 128 and 512 helpers took
416, 464, 544 and 1,234 ms. These single observations serve as a cross-check.
