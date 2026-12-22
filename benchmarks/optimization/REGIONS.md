# Native recovery for private calls and closed groups

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

A string input to `inc(x)` used to retire the caller with `--no-inline`.
With [native fallback](../../docs/recovery.md#native-fallback-for-private-calls),
the caller stayed native for `1`, `"4"` and `2`, returning `2`, `"41"`
and `3`. Both execution profiles kept the entry through alternating
and repeated misses. The closed tree returned to private execution on
the next numeric input. Its image shrank by 3,482 bytes. Scalar call
sites grew, especially in separately compiled wrappers.

The [review measurements](#review-measurements) compare the original
regions build with the revised guard and return lowering. The sections
before that comparison preserve the original milestone 2 results.

Measurements used Linux x64 on an AMD Ryzen 9 5950X with V8
`085d36ab1dac`, Node 26.15.0, Bun 1.4.5 and Go 1.26.8. The three
versions in order are **baseline** (`3c630fc`), **local** (`23a4f08`)
and **regions** (original milestone 2). Arrows follow that order unless the
table compares just local and regions. Values are medians, with
observed ranges in brackets. All hosts used the same frontend. Host
sizes were 52,796,600 → 52,797,224 → 52,811,272 bytes. The deployment
executable (23,249,144 bytes), both snapshots and ICU data matched
byte for byte. All images ran on one copy of the runner.

## Misses and recovery

- **inc** calls a private `x + 1` helper with `1` or `"4"`.
- **chain** nests four private calls to `x * 1.5` with `1.125` or `"4"`.
  Both private probes use `--no-inline`.
- **recur** uses default options for a closed recursive function.
  It returns `x` at `n <= 0` and otherwise calls itself with `n - 1` and
  `x + 1`. Its inputs were `[2,2]` and `[2,"4"]`.

Node and Bun checked the same emitted JS. Each process used a fresh
instance. Nine rounds rotated version order. The first hit and the
immediately following miss exclude launch and load. A public helper
can deoptimize on the miss even if the caller stays native. In particular,
a multiplication miss still pays for generic numeric conversion.

| Entry | First hit ns | Miss baseline ns | Miss local ns | Miss regions ns |
| --- | --- | --- | --- | --- |
| inc-frozen | 491 → 501 → 451 | 47781 [45186–61776] | 41768 [32832–58480] | 5951 [4809–19015] |
| inc-compat | 431 → 471 → 471 | 46217 [37561–56046] | 39645 [37371–54412] | 5400 [4268–7194] |
| chain-frozen | 531 → 551 → 501 | 47970 [37210–66286] | 44003 [39074–54674] | 39414 [34836–52319] |
| chain-compat | 581 → 581 → 621 | 53921 [42060–68309] | 51117 [47319–56997] | 50405 [44915–56637] |
| recur-frozen | 562 → 551 → 581 | 55836 [47380–82055] | 47710 [44073–71425] | 6973 [5501–10870] |
| recur-compat | 531 → 631 → 581 | 52409 [40967–78338] | 47229 [43082–57479] | 7514 [6914–16722] |

Steady nanoseconds per call include the call boundary. Each sequence
used 1,024 calls. The recovery sequence added a hit and a miss at the
start. The median excludes the first 64 calls of each process.
Differences near the timer resolution are noisy.

| Entry | Hits | After one miss | Misses | Alternating |
| --- | --- | --- | --- | --- |
| inc-frozen | 90 → 90 → 90 | 110 → 101 → 90 | 130 → 120 → 110 | 130 → 120 → 100 |
| inc-compat | 90 → 90 → 90 | 111 → 101 → 90 | 130 → 120 → 110 | 140 → 120 → 100 |
| chain-frozen | 91 → 100 → 100 | 170 → 170 → 90 | 180 → 180 → 161 | 181 → 180 → 140 |
| chain-compat | 90 → 90 → 90 | 171 → 180 → 91 | 201 → 180 → 150 | 181 → 180 → 140 |
| recur-frozen | 100 → 100 → 100 | 160 → 161 → 110 | 190 → 181 → 140 | 190 → 181 → 140 |
| recur-compat | 101 → 100 → 110 | 160 → 160 → 110 | 191 → 190 → 140 | 190 → 190 → 140 |

Image size counts `app.tli`. Compiler peak RSS is a single build.
Runner peak RSS and load times are medians from recovery sequences.
The [wait4 wrapper](measure.c) measures the largest individual process
peak separately for compilation and execution.

| Entry | Image B | Compiler MiB | Runner MiB | Load µs |
| --- | --- | --- | --- | --- |
| inc-frozen | 3300 → 3490 → 3555 | 93.2 → 93.3 → 93.2 | 14.8 → 14.7 → 14.4 | 330 → 333 → 303 |
| inc-compat | 3300 → 3490 → 3555 | 93.5 → 93.6 → 93.6 | 14.5 → 14.5 → 14.2 | 337 → 322 → 300 |
| chain-frozen | 3441 → 3441 → 3953 | 94.1 → 93.6 → 93.1 | 14.9 → 14.9 → 14.9 | 325 → 324 → 318 |
| chain-compat | 3441 → 3441 → 3953 | 92.8 → 92.0 → 93.3 | 14.7 → 14.7 → 14.8 | 369 → 365 → 393 |
| recur-frozen | 3643 → 3643 → 3226 | 93.8 → 93.4 → 94.0 | 14.7 → 14.8 → 14.4 | 336 → 334 → 354 |
| recur-compat | 3643 → 3643 → 3226 | 93.4 → 93.6 → 92.3 | 14.6 → 14.6 → 14.3 | 356 → 328 → 344 |

The four-call chain initially allocated 48 young bytes on a numeric
hit. The shared alternative reduced that to 12, the cost of the JS
return value. The earlier hosts allocated 48 bytes per numeric call
after the first miss had retired the caller. The new host kept the
12-byte result cost after the miss.

A 252-argument probe with a string in the last slot returned `2`, `"14"`,
`3` on three calls and stayed native in both profiles. Young allocation
was 0, 16 and 0 bytes. The frozen image went from 17,115 to 15,595
bytes versus local recovery.

A later unrelated guard can still retire the entry. Tests also cover a
throwing conversion, a non-callable replacement, a cross-module binding
changed by argument evaluation, and coordinated recovery when an object
argument is shared with a deoptimizing helper.

## Private calls in a hot helper

The [chain workload](../chain-single/fixture.ts) calls `lengthSquared`
in a loop. With `--no-inline`, each invocation makes two private calls
to `square`. Merging before the addition cost 36,000 young bytes per
1,000 iterations. Extending the region through proven arithmetic
restored the earlier 24,000 bytes in all three layouts. The x64 code
calls the same local leaf twice and adds the results with `vaddsd`.
Separate cold calls and an ordinary `Add` handle misses. The instruction
section of `lengthSquared` grew from 448 to 780 bytes for the single
module and from 416 to 848 bytes for direct and barrel imports.

Twelve rounds rotated host order. Each process made a first call with
100,000 iterations and ten calls with one million. Steady time uses the
last seven calls. Node and Bun checked the same modules and results.

| Layout | First ms | Steady baseline ms | Steady local ms | Steady regions ms |
| --- | --- | --- | --- | --- |
| chain-single | 3.100 → 2.647 → 2.672 | 10.681 [10.117–14.034] | 10.966 [10.151–13.924] | 10.719 [9.534–14.366] |
| chain-direct | 2.604 → 2.555 → 2.594 | 9.599 [9.051–10.718] | 9.699 [9.030–14.152] | 10.114 [9.224–14.381] |
| chain-barrel | 2.286 → 2.619 → 2.268 | 9.388 [8.915–11.066] | 9.153 [8.725–10.706] | 9.386 [8.865–11.543] |

| Layout | Image B | Compiler MiB | Runner MiB | Load µs |
| --- | --- | --- | --- | --- |
| chain-single | 5569 → 5569 → 5943 | 93.2 → 93.4 → 91.8 | 17.1 → 17.1 → 17.1 | 441 → 384 → 428 |
| chain-direct | 8531 → 8531 → 9183 | 94.5 → 93.7 → 93.9 | 17.3 → 17.2 → 17.3 | 420 → 444 → 424 |
| chain-barrel | 10034 → 10034 → 10686 | 95.5 → 92.9 → 94.0 | 17.3 → 17.3 → 17.3 | 442 → 454 → 437 |

A second 12-round run with reversed host order reduced the direct
import difference from 4.3% to 0.6% but put the barrel 4.0% behind
local recovery. With CPU affinity fixed, 24 further rounds measured
the following steady times in ms for one million iterations, discarding
the first three of 13 calls.

| Layout | Baseline | Local | Regions |
| --- | --- | --- | --- |
| Single | 9.826 [9.249–11.238] | 9.821 [9.198–12.084] | 9.505 [9.193–10.861] |
| Direct | 8.591 [8.300–10.582] | 8.694 [8.455–9.342] | 8.943 [8.504–10.416] |
| Barrel | 8.809 [8.256–9.770] | 8.845 [8.285–9.981] | 8.891 [8.513–9.574] |

Both import layouts had slightly slower medians than local recovery
in all three samples. The pinned difference was 2.9% for direct imports
and 0.5% for the barrel. The ranges overlap. The new code checks the
Number tag and can still test for a Smi again when unboxing. The
[revised lowering](#review-measurements) combines those checks. The single-module result shows
that the extra instructions need not slow every layout.

## Build scaling

[build_times.py](build_times.py) ran its standard tree and size checks
for one round with Go and scriptc 0.6.0. The comparison below used its
`write_module`, `rotated` and `compile_app` routines with `--no-inline`.
Each generated wrapper `fJ(x)` returns `scale(x, J)`, where one exported
`scale(x, y)` returns `x * y`. The entry sums all wrappers. The linked
layout uses a separate entry, one shared helper and one module per wrapper.

Each size ran three cold and three warm builds per host, rotating size
and host order. Cold builds started with a fresh home and user caches.
Warm builds removed the output and started a new process. The OS page
cache was shared. Every image ran outside its build timer and returned
the expected sum. Node and Bun verified the emitted JS from the
first warm build of each size and host.

![Cold and warm compilation against wrapper count](../../docs/region-builds.svg)

| Wrappers / modules | Build | Baseline ms | Local ms | Regions ms |
| --- | --- | --- | --- | --- |
| 1 / 1 | cold | 390 [381–437] | 383 [380–468] | 384 [362–409] |
| 1 / 1 | warm | 403 [379–423] | 394 [364–452] | 392 [376–414] |
| 32 / 1 | cold | 432 [416–531] | 418 [412–458] | 427 [410–494] |
| 32 / 1 | warm | 426 [425–468] | 414 [406–507] | 446 [424–481] |
| 128 / 1 | cold | 517 [504–614] | 524 [495–582] | 526 [513–704] |
| 128 / 1 | warm | 502 [492–607] | 521 [509–648] | 522 [522–600] |
| 512 / 1 | cold | 1064 [1057–1229] | 1059 [1041–1245] | 1075 [1036–1275] |
| 512 / 1 | warm | 1094 [1021–1164] | 1039 [1032–1159] | 1066 [1021–1218] |
| 1 / 3 | cold | 436 [386–461] | 415 [411–455] | 430 [398–467] |
| 1 / 3 | warm | 434 [402–445] | 413 [401–497] | 444 [432–469] |
| 32 / 34 | cold | 713 [651–786] | 710 [678–865] | 722 [671–809] |
| 32 / 34 | warm | 692 [661–849] | 709 [706–829] | 707 [675–822] |
| 128 / 130 | cold | 1555 [1543–1704] | 1518 [1436–1562] | 1575 [1463–1642] |
| 128 / 130 | warm | 1649 [1550–1683] | 1504 [1500–1528] | 1527 [1513–1591] |

The cold cost per added wrapper from 32 to 128 in a single module was
1.10 → 1.04 ms comparing local and regions. From 128 to 512 it rose to
1.39 → 1.43 ms. Direct imports cost 8.42 → 8.88 ms per added module
from 32 to 128 wrappers. All local and regions timing ranges overlapped.
The rising single-module cost and much steeper load curve on every host
remain worth investigating. The experiment combines a growing entry
with many small bodies.

| Wrappers / modules | TS bytes | Cold ms/wrapper | Load µs |
| --- | --- | --- | --- |
| 1 / 1 | 208 | 389.50 → 382.62 → 384.27 | 387 → 361 → 375 |
| 32 / 1 | 2633 | 13.49 → 13.06 → 13.33 | 926 → 855 → 863 |
| 128 / 1 | 10304 | 4.04 → 4.09 → 4.11 | 4449 → 4865 → 5481 |
| 512 / 1 | 41792 | 2.08 → 2.07 → 2.10 | 54035 → 52388 → 50694 |
| 1 / 3 | 264 | 435.52 → 415.35 → 429.92 | 422 → 416 → 421 |
| 32 / 34 | 4471 | 22.27 → 22.17 → 22.58 | 1044 → 1002 → 1008 |
| 128 / 130 | 17768 | 12.15 → 11.86 → 12.31 | 2830 → 2816 → 2928 |

Compiler and runner columns show the highest peak RSS across the six
builds and their test runs. Compared with local recovery, the single
module at 512 wrappers grew by 23,544 bytes (3.2%, about 46 bytes per
wrapper). The 130-module build grew by 31,864 bytes (8.2%, about 249
bytes per wrapper). A per-graph limit still lets every emitted wrapper
carry its own alternative.

| Wrappers / modules | Image B | Compiler MiB | Runner MiB |
| --- | --- | --- | --- |
| 1 / 1 | 4422 → 4422 → 4464 | 93.9 → 93.9 → 94.2 | 14.5 → 14.5 → 14.5 |
| 32 / 1 | 47309 → 47309 → 48773 | 96.0 → 96.4 → 96.4 | 14.4 → 14.5 → 14.5 |
| 128 / 1 | 181438 → 181438 → 187318 | 103.9 → 101.9 → 103.0 | 14.9 → 14.8 → 14.9 |
| 512 / 1 | 725549 → 725549 → 749093 | 126.1 → 125.0 → 125.6 | 15.6 → 15.8 → 15.8 |
| 1 / 3 | 7496 → 7496 → 7741 | 94.4 → 94.8 → 94.2 | 14.4 → 14.6 → 14.4 |
| 32 / 34 | 100389 → 100389 → 108349 | 100.0 → 100.4 → 100.1 | 14.8 → 14.8 → 14.8 |
| 128 / 130 | 389707 → 389707 → 421571 | 111.6 → 113.8 → 114.3 | 15.3 → 15.3 → 15.4 |

## Default runtime controls

[run.py](run.py) compared local and regions with `--previous-host`
in three rotated rounds under the frozen profile. First and steady times
are milliseconds, excluding launch and load. Steady samples use seven
calls after warmup. First and steady inputs were depth 10 and 14 for
trees, one and ten million iterations for numeric and chain-single,
sides 24 and 64 for matrix-kernel, and 32,768 and 262,144 elements
for array-private-reverse.

| Workload | First local | First regions | Steady local | Steady regions |
| --- | --- | --- | --- | --- |
| trees | 0.0756 [0.0431–0.0769] | 0.0557 [0.0436–0.0750] | 0.3791 [0.3572–0.6166] | 0.3834 [0.3681–0.4409] |
| numeric | 1.4821 [1.4347–1.5001] | 1.4207 [1.4202–1.4427] | 14.3075 [14.2107–14.4257] | 14.4136 [14.2775–14.4943] |
| matrix-kernel | 0.0200 [0.0149–0.0332] | 0.0171 [0.0141–0.0230] | 0.1663 [0.1624–0.2047] | 0.1688 [0.1673–0.1954] |
| array-private-reverse | 0.1589 [0.1556–0.1770] | 0.1547 [0.1329–0.1813] | 0.2757 [0.2659–0.2758] | 0.2661 [0.2635–0.2799] |
| chain-single | 1.2416 [1.1791–1.2554] | 1.3042 [1.2081–1.3172] | 12.1046 [12.0789–12.2713] | 12.3296 [11.7331–12.4921] |

First / steady milliseconds on the same emitted JavaScript and equivalent Go.

| Workload | Turbolight | Node | Bun | Go |
| --- | --- | --- | --- | --- |
| trees | 0.056 / 0.383 | 0.609 / 1.016 | 0.841 / 0.405 | 0.129 / 1.327 |
| numeric | 1.421 / 14.414 | 2.825 / 14.483 | 3.460 / 14.497 | 1.456 / 14.532 |
| matrix-kernel | 0.017 / 0.169 | 1.009 / 0.385 | 1.283 / 0.681 | 0.028 / 0.298 |
| array-private-reverse | 0.155 / 0.266 | 2.384 / 1.526 | 1.456 / 0.880 | 0.190 / 0.499 |
| chain-single | 1.304 / 12.330 | 2.747 / 10.347 | 3.309 / 10.161 | 1.064 / 7.652 |

Launch measures wall time through exit for a one-iteration process.
Runner RSS is the median peak of the timed processes. Young bytes
measure allocation area movement at depth 8, side 8 or 1,000 iterations
or elements. These counts matched across hosts. Arrows compare local
and regions. The closed tree's fallback now makes ordinary JS calls
and has zero inlinees, down from two. The other four default images
retained their sizes.

| Workload | Launch ms | Image B | Runner MiB | Young B |
| --- | --- | --- | --- | --- |
| trees | 7.07 → 8.01 | 12397 → 8915 | 14.1 → 14.6 | 12 |
| numeric | 6.64 → 6.93 | 3120 → 3120 | 14.3 → 14.3 | 12 |
| matrix-kernel | 7.61 → 6.77 | 11801 → 11801 | 14.7 → 14.7 | 0 |
| array-private-reverse | 6.92 → 7.00 | 7596 → 7596 | 16.0 → 16.0 | 12 |
| chain-single | 6.64 → 6.89 | 5892 → 5892 | 14.2 → 14.1 | 12 |

Nine additional rounds rotated the same inputs across all three hosts.

| Workload | Baseline ms | Local ms | Regions ms |
| --- | --- | --- | --- |
| trees | 0.3548 [0.3451–0.4324] | 0.3583 [0.3431–0.4689] | 0.3859 [0.3592–0.4819] |
| numeric | 13.8492 [13.6828–14.1183] | 13.8373 [13.6903–14.7573] | 13.9198 [13.7268–14.2055] |
| matrix-kernel | 0.1601 [0.1529–0.3956] | 0.1809 [0.1530–0.2804] | 0.1741 [0.1521–0.3469] |
| array-private-reverse | 0.2505 [0.2429–0.2628] | 0.2507 [0.2430–0.2553] | 0.2627 [0.2419–0.2767] |
| chain-single | 11.5006 [11.3475–11.5847] | 11.4591 [11.3724–12.1953] | 11.4569 [11.3682–12.3983] |

Compiler RSS uses a separate build. Runner RSS and load times use the
nine-round sample. Executable mappings include virtual reservations
just after load.

| Workload | Compiler MiB | Runner MiB | Load µs | Executable KiB |
| --- | --- | --- | --- | --- |
| trees | 94.0 → 93.2 → 94.9 | 14.4 → 14.4 → 14.4 | 445 → 432 → 411 | 540272 |
| numeric | 93.5 → 93.0 → 92.5 | 14.3 → 14.2 → 14.2 | 339 → 361 → 362 | 540272 |
| matrix-kernel | 93.8 → 93.8 → 94.5 | 14.7 → 14.7 → 14.6 | 557 → 562 → 610 | 540272 |
| array-private-reverse | 94.5 → 92.5 → 93.8 | 16.0 → 16.0 → 15.8 | 389 → 348 → 418 | 540272 |
| chain-single | 93.4 → 92.7 → 94.1 | 14.2 → 14.2 → 14.2 | 335 → 378 → 349 | 540272 |

The tree's 484 KiB higher median peak in the three-round sample did
not recur. All three hosts used the same temporary storage at steady
size. The tree used 524,272 bytes (524,288 resident) and the reverse
array used 2,097,152 bytes (2,101,248 resident) from 4 MiB reservations.
The matrix used 98,304 bytes of managed ArrayBuffer backing stores.
The traces do not measure total live JS heap.

The nine-round tree median rose 7.7% relative to local recovery.
Thirty more rounds per host with fixed CPU affinity and 40 measured
calls after eight warmups reduced the difference to 1.7% at depth 14
and 0.7% at depth 16. The reverse array difference also narrowed.
These measurements cannot exclude small regressions.

| Workload | Baseline ms | Local ms | Regions ms |
| --- | --- | --- | --- |
| Tree depth 14 | 0.3622 [0.3493–0.4101] | 0.3631 [0.3475–0.3980] | 0.3693 [0.3565–0.4913] |
| Tree depth 16 | 1.4499 [1.4266–1.6209] | 1.4524 [1.4235–1.7548] | 1.4621 [1.4434–1.7765] |
| Reverse array | 0.2457 [0.2436–0.2627] | 0.2464 [0.2430–0.2578] | 0.2460 [0.2434–0.2867] |

Two further controls exercised the shared fallback graph over 12 rounds.
Without a region at depth 14, median steady time was 1.047 → 0.976 →
0.962 ms. At depth 18 private storage filled, the group unwound and
the original graph ran. The corresponding medians were 15.304 → 14.736
→ 15.014 ms. Median runner peak RSS stayed near 104 MiB at depth 18
on every version. In both tests the entry stayed native on every call.

## Review measurements

Arrows here compare the original regions host with the revised host
(52,811,272 → 52,811,040 bytes). The runner, snapshots and ICU data
matched byte for byte. The CPU, pin and engine versions were unchanged.
The benchmark runner now checks the prior inline counts independently.
All 18 recorded workloads agreed with their expectations on each of
the three saved hosts. A deliberately incorrect tree expectation failed
on each host.

The revised guard for tagged entry arguments branches once on the Smi
bit. The other edge checks the HeapNumber map before reading its double.
A first version left Turboshaft free to clone calls and boxing in short
return blocks. The increment image grew to 3,768 bytes. Sharing those blocks
reduced it to 3,388 bytes, down from 3,555 before review. The emitted
`run` contains one tag test, one private call and one cold JS call.
The direct-import `lengthSquared` contains two tag tests and two private
calls. Its instruction section shrank from 848 to 716 bytes.

The default inlining policy exposed a separate cost. Applying the same
guard to the results of `square(x)` and `square(y)` forced two boxes
after inlining. Calling `lengthSquared(1.25, 2.25)` directly raised
young allocation from 12 to 36 bytes even though the loop benchmark
still reported 12. Keeping the type check foldable on computed operands
and inlinee arguments restored 12 bytes and reduced the helper from
696 to its original 384 instruction bytes. A test now checks the
allocation on two successive calls in each profile.

The width, depth, build, private-call and miss measurements below
precede that last adjustment. A rebuild with the final host reproduced
the image sizes, results and allocation counts for all 25 configurations.
The default controls below use the final host.

### Allocation at the budget boundary

The frozen `--no-inline` probe nested calls to `mul(x) = x * 1.5`.
Each image ran on `1.125`, `"4"` and `1.125`. Node and Bun verified
the results. The caller stayed native throughout. Both hosts used the
same young bytes on the first and last calls. With five calls, the
fourth result crosses a tagged join and needs a second 12-byte box.
Later calls did not add more boxes on hits.

| Calls | Hit young B | Miss young B | Image B | Compiler peak MiB | Runner peak MiB |
| --- | --- | --- | --- | --- | --- |
| 3 | 12 | 48 | 3838 → 3607 | 93.5 → 93.2 | 15.0 → 14.9 |
| 4 | 12 | 60 | 3953 → 3722 | 93.4 → 94.4 | 15.2 → 14.9 |
| 5 | 24 | 72 | 4314 → 4091 | 92.1 → 93.8 | 15.1 → 15.3 |
| 8 | 24 | 72 | 4400 → 4173 | 93.1 → 93.2 | 15.4 → 15.0 |
| 16 | 24 | 72 | 4654 → 4427 | 93.8 → 92.2 | 15.3 → 13.8 |

A separate probe made all arguments dynamic, adding the first and
last. At 8, 32, 128 and 252 arguments the revised images were 4,055,
6,603, 17,132 and 31,394 bytes. At 252 the original was 38,257 bytes.
Compiler peak RSS was 100.0 → 98.4 MiB and runner peak RSS was
15.0 → 15.1 MiB. A string in either unused position 128 or 250
cost zero young bytes. First and last position strings cost 16 each.
Every call stayed native and agreed with Node and Bun.

### Revised builds

The same [wrapper experiment](#build-scaling) ran three cold and three
warm builds for each size and host, rotating their order. Each image
returned the expected sum. Both reference engines also ran the first
warm build for each size and host. Build times are medians and ranges
in milliseconds. Memory columns give maximum peak RSS across the six
runs and load times are medians in microseconds.

![Build latency before and after the review](../../docs/region-review-builds.svg)

| Wrappers / modules | TS bytes | Cold ms | Warm ms | Image B | Compiler MiB | Runner MiB | Load µs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 / 1 | 208 | 396 [390–431] → 374 [359–384] | 398 [389–400] → 391 [359–394] | 4464 → 4436 | 93.7 → 94.2 | 14.9 → 14.9 | 350 → 356 |
| 32 / 1 | 2633 | 432 [420–438] → 424 [411–434] | 422 [421–427] → 422 [401–439] | 48773 → 47757 | 96.8 → 96.1 | 15.0 → 15.1 | 895 → 866 |
| 128 / 1 | 10304 | 553 [545–554] → 520 [517–521] | 532 [530–557] → 524 [511–537] | 187318 → 183490 | 103.6 → 103.5 | 15.2 → 15.3 | 4436 → 4445 |
| 512 / 1 | 41792 | 1162 [1091–1202] → 1108 [1105–1131] | 1145 [1093–1174] → 1124 [1114–1259] | 749093 → 734513 | 126.7 → 125.1 | 16.1 → 16.0 | 51899 → 52381 |
| 1 / 3 | 264 | 405 [398–430] → 440 [400–506] | 419 [388–512] → 435 [435–495] | 7741 → 7602 | 94.6 → 94.1 | 15.1 → 15.1 | 449 → 452 |
| 32 / 34 | 4471 | 778 [735–798] → 738 [718–818] | 731 [688–734] → 800 [778–813] | 108349 → 103781 | 99.9 → 100.1 | 15.3 → 15.2 | 1025 → 1132 |
| 128 / 130 | 17768 | 1634 [1632–1663] → 1670 [1650–1719] | 1629 [1570–1713] → 1690 [1646–1691] | 421571 → 403535 | 115.0 → 116.1 | 15.7 → 15.7 | 2889 → 3071 |

At 512 wrappers the revision saved 14,580 bytes. The remaining cost
over local recovery was 17.5 bytes per wrapper (1.24%). At 128 imported
wrappers it saved 18,036 bytes, leaving 108.0 bytes per wrapper (3.55%).
All wrappers still have their own frame states.

In one module, cold marginal time per additional wrapper from 32 to
128 was 1.26 → 1.00 ms. From 128 to 512 it rose to 1.58 → 1.53 ms.
The revision retained the earlier increase in marginal cost. Loading
512 wrappers took over 50 ms on both hosts. In the linked layout
the marginal cost from 32 to 128 was 8.91 → 9.71 ms per wrapper.

The warm 34-module samples did not overlap. Six further rounds
alternated size and host order. The warm difference narrowed from
9.5% to 1.9% at 34 modules and changed direction at 130. The repeat
does not establish a consistent linked-build regression.

| Modules | Cold original ms | Cold revised ms | Warm original ms | Warm revised ms |
| --- | --- | --- | --- | --- |
| 34 | 753 [726–781] | 791 [732–861] | 766 [718–794] | 781 [748–809] |
| 130 | 1730 [1677–1783] | 1724 [1642–1778] | 1733 [1641–1780] | 1676 [1643–2120] |

### Revised hot calls

With inlining disabled, 24 rounds rotated all three hosts on CPU 2.
Each process made 13 calls of one million iterations. The first call
is separate from the steady median of the final ten. Young bytes come
from a separate 1,000-iteration probe. Node and Bun verified results
on the same modules. Only the steady columns include local recovery.

| Layout | Image B | Young B | Compiler MiB | Runner MiB | First ms | Steady local ms | Steady original ms | Steady revised ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chain-direct | 9183 → 9012 | 24000 → 24000 | 94.0 → 94.1 | 17.3 → 17.3 | 10.581 → 10.220 | 9.092 [8.359–10.435] | 9.450 [8.527–14.167] | 8.671 [7.887–13.155] |
| chain-single | 5943 → 5887 | 24000 → 24000 | 94.3 → 93.5 | 17.3 → 17.3 | 11.106 → 10.436 | 10.067 [9.326–11.297] | 9.764 [9.215–15.942] | 9.192 [8.419–10.019] |
| chain-barrel | 10686 → 10515 | 24000 → 24000 | 94.3 → 95.0 | 17.4 → 17.4 | 10.580 → 10.019 | 8.966 [8.454–15.133] | 9.249 [8.725–12.344] | 8.746 [7.899–10.317] |

The revised median fell by 8.2% on direct imports, 5.9% in one module
and 5.4% on the barrel compared with the original regions host.
Ranges overlapped in all three layouts. The guard and return-block
changes were measured together, so this comparison cannot separate
their effects.

### Revised misses

Nine rounds on CPU 2 repeated the [miss sequences](#misses-and-recovery)
with the local, original and revised hosts in rotating order. All
revised entries stayed native, including on repeated and alternating
misses. The table compares the two regions hosts. The first hit
and following miss exclude startup and image loading. The last two
columns give steady hit times in clean instances and after a single miss.

| Entry | Image B | Compiler MiB | Runner MiB | Load µs | First hit ns | First miss µs | Hits ns | After miss ns |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| inc-frozen | 3555 → 3388 | 93.4 → 93.9 | 14.9 → 14.8 | 424 → 429 | 1202 → 1183 | 8.4 [6.6–31.7] → 9.4 [5.4–12.4] | 90 → 90 | 90 → 91 |
| inc-compat | 3555 → 3388 | 93.8 → 93.3 | 14.9 → 14.8 | 380 → 433 | 1042 → 1192 | 8.2 [6.8–11.2] → 9.4 [7.0–49.6] | 90 → 90 | 100 → 90 |
| chain-frozen | 3953 → 3722 | 92.9 → 93.4 | 15.1 → 15.2 | 374 → 384 | 961 → 962 | 47.6 [43.3–67.9] → 46.8 [44.6–65.0] | 91 → 90 | 90 → 100 |
| chain-compat | 3953 → 3722 | 92.8 → 93.9 | 15.1 → 15.1 | 362 → 392 | 1002 → 1011 | 42.1 [38.9–67.4] → 40.7 [39.0–49.1] | 91 → 90 | 91 → 90 |
| recur-frozen | 3226 → 3160 | 92.0 → 93.9 | 15.0 → 15.0 | 423 → 440 | 1142 → 1362 | 9.7 [7.1–22.3] → 8.3 [6.9–12.4] | 110 → 100 | 111 → 101 |
| recur-compat | 3226 → 3160 | 93.9 → 93.4 | 14.7 → 14.8 | 363 → 373 | 1002 → 982 | 7.7 [6.4–9.4] → 7.2 [6.0–20.6] | 110 → 100 | 110 → 100 |

The frozen local host took 48.8 µs [41.9–79.4] for the first increment
miss and 52.8 µs [39.8–63.6] for recursion. The revised medians were
9.4 and 8.3 µs. For the frozen chain the local time was 45.0 µs
[42.0–77.0] against 46.8 µs [44.6–65.0] for the revision. The direction
changed from the earlier measurement. The samples do not establish a
chain miss latency improvement. The next hits stayed native.

### Revised default controls

[run.py](run.py) compared the saved original host and final revision
in three rotated rounds with the [default inputs](#default-runtime-controls).
All chain layouts used one million iterations for the first call and
ten million for steady calls. The table shows first / steady milliseconds
after the compiler and differential tests had finished.

| Workload | Original | Revised | Node | Bun | Go |
| --- | --- | --- | --- | --- | --- |
| trees | 0.055 / 0.387 | 0.048 / 0.385 | 0.578 / 0.646 | 0.768 / 0.476 | 0.125 / 0.951 |
| numeric | 1.412 / 14.284 | 1.443 / 14.294 | 2.362 / 14.356 | 3.333 / 14.479 | 1.434 / 14.423 |
| matrix-kernel | 0.015 / 0.169 | 0.017 / 0.164 | 1.071 / 0.402 | 1.190 / 0.674 | 0.037 / 0.299 |
| array-private-reverse | 0.188 / 0.287 | 0.180 / 0.268 | 5.645 / 1.846 | 1.450 / 0.971 | 0.254 / 0.501 |
| chain-single | 1.217 / 12.119 | 1.245 / 12.031 | 2.640 / 9.680 | 4.018 / 9.931 | 0.766 / 7.256 |
| chain-direct | 1.204 / 12.508 | 1.230 / 12.885 | 10.270 / 62.621 | 3.560 / 10.680 | 1.167 / 9.295 |
| chain-barrel | 1.173 / 11.797 | 1.172 / 11.912 | 9.793 / 54.460 | 3.293 / 10.057 | 0.786 / 7.359 |

Launch includes a one-iteration call and process exit. Runner RSS is
the median peak of the timed processes. A separate build and nine runs
per host supplied compiler peak RSS and median load time. These samples
ran on CPU 2 while tests used the other three CPUs. Both hosts used the
same young bytes on each allocation probe.

| Workload | Image B | Compiler MiB | Runner MiB | Launch ms | Load µs | Young B |
| --- | --- | --- | --- | --- | --- | --- |
| trees | 8915 → 8847 | 94.1 → 93.2 | 14.4 → 14.6 | 7.60 → 6.84 | 441 → 455 | 12 |
| numeric | 3120 → 3120 | 93.8 → 93.4 | 14.6 → 14.5 | 7.85 → 8.22 | 406 → 419 | 12 |
| matrix-kernel | 11801 → 11801 | 94.2 → 94.5 | 15.0 → 15.1 | 7.63 → 8.35 | 580 → 680 | 0 |
| array-private-reverse | 7596 → 7459 | 93.5 → 93.9 | 16.1 → 16.2 | 7.93 → 7.89 | 427 → 432 | 12 |
| chain-single | 5892 → 5892 | 94.0 → 94.3 | 14.5 → 14.4 | 8.43 → 7.49 | 434 → 448 | 12 |
| chain-direct | 8893 → 8893 | 93.8 → 93.0 | 14.7 → 14.6 | 8.92 → 7.51 | 496 → 480 | 12 |
| chain-barrel | 10396 → 10396 | 93.4 → 94.1 | 14.6 → 14.7 | 7.89 → 7.57 | 728 → 641 | 12 |

Executable virtual mappings totaled 540,272 KiB at load on both
hosts, including reservations. At steady input sizes, tree storage
peaked at 524,272 bytes and reverse at 2,097,152, with 524,288 and
2,101,248 resident bytes respectively. Matrix backing storage remained
98,304 bytes. The revised tree image saved 68 bytes and reverse saved
137. All other image sizes matched.

The initial three rounds alongside the tests suggested slower tree
and matrix kernels. A separate comparison on CPU 2 after the tests
rotated the three hosts and reversed their order on alternate rounds.
Trees, reverse and matrix used 30 rounds of 48 calls, discarding eight.
Numeric and the chain layouts used 12 rounds of 11 calls, discarding
three. The table gives steady milliseconds with ranges across rounds.

| Workload and size | Local | Original | Revised |
| --- | --- | --- | --- |
| trees (14) | 0.3766 [0.3569–0.5220] | 0.3837 [0.3639–0.5191] | 0.3805 [0.3517–0.5835] |
| array-private-reverse (262144) | 0.2604 [0.2480–0.3091] | 0.2589 [0.2510–0.4348] | 0.2628 [0.2499–0.2996] |
| trees (16) | 1.5051 [1.4572–1.7299] | 1.5256 [1.4678–1.7649] | 1.4994 [1.4588–1.7698] |
| matrix-kernel (64) | 0.1781 [0.1591–0.2967] | 0.1821 [0.1651–0.3212] | 0.1764 [0.1572–0.3199] |
| numeric (10000000) | 14.0790 [13.9350–14.3594] | 14.1162 [13.9810–14.4192] | 14.0061 [13.9153–14.3661] |
| chain-single (10000000) | 12.4509 [11.9239–13.5267] | 12.3746 [11.9833–13.8753] | 12.2540 [12.0347–13.1910] |
| chain-direct (10000000) | 12.2457 [12.1254–13.0700] | 12.3589 [12.0876–13.0963] | 12.4061 [12.0181–13.2533] |
| chain-barrel (10000000) | 12.3606 [11.9577–13.1053] | 12.1443 [11.9724–12.9614] | 12.2810 [11.9565–12.6798] |

The tree and matrix slowdowns did not reproduce. All steady ranges
overlapped. The largest increase in median time over the original
regions host was 1.5% for reverse. This sample cannot distinguish
small changes from run-to-run variation.
