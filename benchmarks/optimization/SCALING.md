# Binding and image loading

[Benchmark guide](README.md#binding-and-image-loading) · [Host architecture](../../docs/frontend.md#linked-bindings) · [Images](../../docs/images.md)

On 1 January 2027 we compared the release build at `624931b` with the
revised frontend, host and runner on Linux x64. Both used V8 `085d36ab1dac`,
Node 26.15.0 and Bun 1.4.5 on an AMD Ryzen 9 5950X.
The runtime comparisons used Go 1.26.8 and scriptc 0.6.0. The revised host and
runner SHA-256 prefixes are `177413bf72d0` and `3e26ae8d0a22`. The saved
pair is `32ed8bea2b80` and `b33554b76772`.

## What repeated

**Source checks.** Each native body used to convert its entire script
to UTF-8 and use UTF-16 offsets to select bytes. The new check selects
the function's UTF-16 range first and encodes it in bounded chunks.
The initializer still covers the module. Both versions retain the
same wire layout. Rebuild older images whose Unicode or embedded-zero
source now fails the more precise check.

A separate repeat of the original review probe kept 256 declarations
and a constant entry. Only the native selection and trailing comment
changed. Each cell shows median load in ms [minimum–maximum] across
nine fresh processes on CPU 2, shuffled after one discarded round.
All returned 43.

| Native helpers | Saved | Saved + 64 KiB | Revised | Revised + 64 KiB |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0.894 [0.820–0.977] | 1.506 [1.420–1.605] | 0.751 [0.690–0.814] | 0.976 [0.941–1.270] |
| 64 | 2.863 [2.705–3.768] | 12.857 [12.529–15.517] | 1.023 [0.964–1.138] | 1.224 [1.198–1.297] |
| 128 | 4.690 [4.358–4.868] | 24.094 [23.084–25.959] | 1.265 [1.147–1.327] | 1.511 [1.398–1.650] |
| 256 | 8.285 [8.003–9.103] | 46.228 [45.019–51.214] | 1.584 [1.484–1.717] | 1.888 [1.793–2.870] |

The extra comment now costs 0.20–0.30 ms across the four selections.
Previously its cost rose from 0.61 to 37.94 ms. On the unpadded
512-helper multiplication fixture, five whole-process profiles put
`ComputeSourceHash` on a median 88.77% [87.91–91.28%] of user-cycle
sample stacks before and 3.13% [2.22–4.35%] after. The latter runs
had only 90–96 samples each. These are inclusive samples in short-lived
runners. They say little about long-running throughput.

**Binding.** Both graphs contain one exported function per module.
With inlining disabled, each imported load now needs one candidate visit.
The new counters cover the entire build, including every initializer.

| Modules | Saved chain | Saved star | Revised, either shape | Table decodes | Bytecode bindings |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 16 | 120 | 15 | 15 | 16 | 32 |
| 32 | 496 | 31 | 31 | 32 | 64 |
| 64 | 2,016 | 63 | 63 | 64 | 128 |
| 128 | 8,128 | 127 | 127 | 128 | 256 |

The saved host had no separate decode or binding counters. The visit
count alone cannot attribute wall time. A separate 16-module check using
TypeScript's `TS_API_TIMING_DIR` showed 17 spawned clients before and two
after. All emitted JavaScript, maps and diagnostic JSON were identical.
Sharing one parser helps both shapes.

The bound on candidate preparation matters when inlining is enabled.
Direct calls remain eligible. Further exploration spends at most the
configured cumulative bytecode budget per emission (920 bytes by default),
plus separate limits for local closed groups. A caller can still specialize
several transitive callees. With default inlining the 128-module chain
recorded 6,237 candidate visits, 128 decodes and 256 bytecode bindings.
The entry installed 50 inlinees. The [module tests](../../compiler/modules.test.mjs)
exercise a chain longer than the budget, independent field masks, cycles,
mutable bindings and identical sources in different modules.

## Paired builds

The [scaling driver](scaling.py) rotates version and case order. Each of
three rounds starts a fresh process with empty user caches, then a second
process reusing those caches. Both builds use new output directories.
Filesystem pages may stay cached. Every image runs in three new runner
processes, giving 18 loads per point. The separate diagnostic build stays
outside the timings. Node and Bun check the emitted JS. Each pair must
emit identical JS and return the expected result.

Build wall time includes frontend startup, checking, both host processes
and packaging. The runner's `load_us` includes reading the image, restoring
bytecode, installing native bodies and evaluating modules. It excludes
process launch, isolate setup and the first application call.
All scaling cases use `--no-inline`.

![Cold and warm build time and image loading, with median and observed range](../../docs/binding-scaling.svg)

With 1,024 helpers the growing caller loads **24× faster** and the cold
build takes **38% less time**. Small builds can move either way. With 32
helpers the warm median increased from 407 to 425 ms and the ranges
overlap. The 128-module chain and star both roughly halve cold wall time.
Their load ranges still overlap the saved runner's.

<details>
<summary>Build and load times in ms, median [minimum–maximum]</summary>

| Case and size | Cold saved | Cold revised | Warm saved | Warm revised | Load saved | Load revised |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| single 0 | 388 [357–406] | 363 [361–372] | 373 [361–380] | 363 [358–404] | 0.374 [0.312–0.495] | 0.337 [0.289–0.393] |
| single 32 | 418 [406–420] | 416 [409–424] | 407 [395–425] | 425 [395–432] | 0.837 [0.741–0.939] | 0.598 [0.512–0.778] |
| single 128 | 513 [502–524] | 480 [470–504] | 517 [506–533] | 495 [467–496] | 3.924 [3.636–4.465] | 1.260 [1.112–1.554] |
| single 512 | 1106 [1080–1465] | 870 [868–904] | 1104 [1080–1257] | 860 [850–1028] | 46.383 [43.539–55.100] | 3.833 [3.512–4.705] |
| single 1024 | 2770 [2660–2773] | 1717 [1665–1725] | 2660 [2594–2789] | 1614 [1590–1639] | 178.221 [169.433–206.780] | 7.434 [7.008–8.085] |
| exports 0 | 609 [596–673] | 618 [602–621] | 646 [614–684] | 618 [613–629] | 2.620 [2.290–4.139] | 2.332 [2.081–2.638] |
| exports 32 | 663 [630–664] | 634 [626–653] | 641 [631–666] | 638 [611–645] | 6.142 [5.858–10.928] | 2.553 [2.387–3.413] |
| exports 128 | 753 [736–822] | 676 [669–681] | 730 [722–998] | 654 [654–662] | 16.511 [15.424–29.350] | 2.933 [2.719–4.235] |
| exports 512 | 1091 [1080–1213] | 781 [769–814] | 1144 [1129–1334] | 791 [762–813] | 58.806 [54.193–77.774] | 4.433 [3.971–7.002] |
| exports 1024 | 1712 [1618–1764] | 894 [885–915] | 1625 [1609–1650] | 905 [881–914] | 115.038 [109.296–135.200] | 6.019 [5.571–8.229] |
| chain 16 | 518 [506–556] | 442 [423–442] | 520 [507–526] | 436 [415–445] | 0.679 [0.611–0.883] | 0.714 [0.605–1.020] |
| chain 64 | 964 [892–1030] | 563 [555–585] | 941 [896–982] | 562 [552–608] | 1.767 [1.557–2.416] | 1.639 [1.526–2.069] |
| chain 128 | 1490 [1483–1605] | 742 [721–785] | 1590 [1532–1631] | 754 [738–774] | 3.063 [2.888–4.226] | 2.943 [2.743–3.481] |
| star 16 | 514 [501–529] | 430 [421–430] | 501 [494–544] | 443 [415–445] | 0.615 [0.552–0.867] | 0.623 [0.519–0.817] |
| star 64 | 926 [863–928] | 572 [563–626] | 906 [882–1039] | 539 [538–602] | 1.353 [1.165–1.654] | 1.310 [1.137–1.518] |
| star 128 | 1460 [1432–1547] | 723 [711–765] | 1475 [1375–1569] | 728 [724–762] | 2.340 [2.120–2.885] | 2.221 [2.078–3.072] |
| padding 0 | 557 [546–573] | 553 [538–562] | 576 [571–630] | 538 [533–543] | 8.341 [7.849–10.114] | 1.784 [1.597–2.404] |
| padding 16 | 599 [588–612] | 508 [507–537] | 588 [571–610] | 513 [506–535] | 18.207 [17.005–24.117] | 1.788 [1.661–2.245] |
| padding 64 | 677 [674–709] | 521 [512–538] | 713 [681–714] | 508 [499–517] | 47.062 [44.520–62.083] | 1.999 [1.822–2.576] |

`single` grows the caller and its helpers. `exports` selects more native
helpers with the same entry and 1,024 declarations. Chain and star sizes
count modules. Padding sizes count KiB appended after 256 helpers.

</details>

### Marginal work

The new growing caller loads in 7.49 µs per helper at 512 and 7.26 µs
at 1,024. The incremental load cost between those points is 7.03 µs per
helper, down from 258 µs. Cold build cost per helper including startup
is 1.70 and 1.68 ms respectively. That normalization hides an increasing
slope. From 128 to 512 the marginal cold cost is 1.02 ms per helper,
then 1.65 ms from 512 to 1,024. Warm costs rise from 0.95 to 1.47 ms.

Holding the source fixed reduces the last marginal cold and warm build
costs to 0.22 ms per additional native helper. For linked builds going
from 64 to 128 modules the marginal cold costs are 2.81 ms per module
for the chain and 2.37 ms for the star. At 128 modules, including startup,
they average 5.80 and 5.65 ms per module.

### Growing the caller

The [follow-up measurements](ENGINEERING.md) separate checker work,
operand type queries, formatting and V8 compilation. They also cover
higher-order calls and the export index introduced after this study.

A diagnostic run selected the same 1,024 exported helpers in every build.
The entry called either one helper repeatedly or a different helper on
each line. All names had the same length. Both series used `--no-inline`.
A Node preload timed the two synchronous V8 child processes. Subtracting
those intervals leaves the frontend, Node startup, file I/O and packaging.
The three-round medians and ranges below are in ms. The cache process
took about 21 ms throughout. Each row's medians are independent.

| Targets | Calls | Total | Optimizing host | Outside both hosts |
| --- | ---: | ---: | ---: | ---: |
| Same | 128 | 942 [923–953] | 293 [285–300] | 627 [620–633] |
| Same | 512 | 1,085 [1,082–1,149] | 348 [338–361] | 723 [715–768] |
| Same | 1,024 | 1,655 [1,651–1,688] | 469 [461–487] | 1,163 [1,142–1,205] |
| Distinct | 128 | 968 [949–981] | 307 [289–307] | 639 [639–655] |
| Distinct | 512 | 1,103 [1,092–1,128] | 357 [352–365] | 719 [717–749] |
| Distinct | 1,024 | 1,669 [1,641–1,679] | 464 [455–510] | 1,164 [1,137–1,193] |

Both series show most of the extra time outside the host. In a separate
Node CPU profile of the growing 1,024-helper fixture, 349 samples were in
synchronous reads under `checkProgram` and 228 in reads under the batched
`getTypeAtLocation` query. The main TypeScript client recorded 823 ms
of round trips including 713 ms on the server. This points to the next
measurement. Time the checker and operand queries separately at increasing
sizes before changing target lookup or the set of predictions.

### Image size and peak memory

Image size matched the saved build at every point. The Linux measurement
helper records peak RSS for the build and runner separately. The build
figure is the largest reported process peak in the compiler tree. It
does not sum concurrent processes or measure managed heap. The runner
peak includes loading, execution and process overhead.

| Case | Image bytes | Compiler MiB saved → revised | Runner MiB saved → revised |
| --- | ---: | ---: | ---: |
| Growing caller, 0 helpers | 2,106 | 92.9 → 92.4 | 13.3 → 13.2 |
| Growing caller, 512 | 666,983 | 124.9 → 124.5 | 14.6 → 14.6 |
| Growing caller, 1,024 | 1,334,502 | 153.0 → 153.1 | 16.2 → 16.0 |
| Fixed source, 1,024 | 919,507 | 135.1 → 135.4 | 15.4 → 15.3 |
| Chain, 128 | 344,099 | 107.4 → 105.2 | 14.3 → 14.2 |
| Star, 128 | 327,156 | 109.5 → 106.2 | 14.0 → 13.9 |

### Startup layout

An initial build had higher runner peak RSS. Four install and relocation
symbols in the saved order file were stale in both binaries. A successful
link had hidden that drift. We compared the following layouts using the
same images, CPU 2, 12 fresh processes after one warmup and randomized
order within each round. The table shows median peak KiB. Each process
loaded an image and made one small call.

| Workload | Saved runner | Revised, stale order | Four names fixed | Extended | Fresh profile | Unordered |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,024 helpers | 16,576 | 17,796 | 16,306 | 16,120 | 16,658 | 17,916 |
| Chain, 128 | 14,708 | 16,162 | 14,550 | 14,532 | 14,990 | 16,386 |
| Star, 128 | 14,390 | 15,806 | 14,284 | 14,128 | 14,698 | 15,754 |
| Inventory | 13,882 | 15,500 | 13,730 | 13,648 | 14,140 | 15,284 |
| Numeric | 13,656 | 15,114 | 13,580 | 13,378 | 13,856 | 14,880 |

We kept the extended order. It preserves the 1,143 positions with corrected
names and appends 187 additional symbols from a new [startup profile](../../DEVELOPMENT.md#startup-code-layout).
All 1,330 names resolve. Entry points span 162 pages versus 545 in the
unordered executable. The median one-call wall time for inventory went
from 5.78 ms with the stale order to 6.34 ms with the extended order
and 6.37 ms on the saved runner. The runner file grew by 288 bytes
relative to the saved build.

## Mixed workload

The [inventory workload](README.md#inventory) combines typed arrays,
linked helpers, discounts and conditional updates. The steady input covers
156,566 sales, 38,904 rejected orders, 32,858 refunds, 32,802 replenishments
and 1,014 write-offs. All engines returned 686,327,508. Turbolight installed
three inlinees in the default entry and reported zero deoptimizations.
Disabling inlining gave 5.178 ms [5.126–5.445] with private calls.

Five fresh processes per engine each made one smaller first call, 24
warmups and seven measured steady calls. The steady column gives the
median [range] of process medians. Startup is a separate one-call process.

| Engine | First ms | Steady ms | Startup ms | Peak MiB |
| --- | ---: | ---: | ---: | ---: |
| Turbolight | 0.393 | 2.608 [2.520–2.626] | 6.68 | 13.8 |
| Saved host with revised runner | 0.400 | 2.558 [2.534–2.580] | 6.86 | 13.9 |
| Revised image with saved runner | 0.417 | 2.611 [2.598–2.632] | 7.80 | 13.7 |
| Go | 0.247 | 1.533 [1.510–1.587] | 1.81 | 2.2 |
| Node | 1.375 | 2.646 [2.595–3.047] | 33.00 | 59.6 |
| Bun | 2.105 | 3.435 [3.410–3.473] | 8.69 | 36.2 |
| scriptc | 0.190 | 1.242 [1.224–1.393] | 0.96 | 1.7 |

The Node and Turbolight steady ranges overlap. Go and scriptc are faster
and use much less resident memory. The results support an improvement
in compilation and image loading. They do not establish a general
throughput advantage.

## Runtime and recovery controls

We reran the 16 default workloads with [run.py](run.py), three rounds
per workload. The saved host used the current frontend and runner.
The saved runner used the new default image. All engines agreed,
the expected inlinee counts held and image sizes matched across hosts.
Steady time ranges overlapped the saved runner on all 16 workloads.
Against the saved host, only trees had disjoint ranges. In an 11-round
repeat, trees measured 0.356 ms [0.347–0.376] versus the saved host's
0.365 [0.352–0.507]. The initial difference did not reproduce.

<details>
<summary>Steady time in ms, median [minimum–maximum] across three processes</summary>

| Workload | Saved host | Revised | Saved runner |
| --- | ---: | ---: | ---: |
| chain-single | 11.314 [11.257–11.380] | 11.546 [11.304–11.589] | 11.366 [11.365–11.431] |
| chain-direct | 11.500 [11.444–11.710] | 11.364 [11.278–11.598] | 11.514 [11.460–11.643] |
| chain-barrel | 11.462 [11.213–11.888] | 11.455 [11.206–12.793] | 11.458 [11.326–12.419] |
| numeric | 13.667 [13.570–13.803] | 13.643 [13.617–13.681] | 13.677 [13.584–13.717] |
| arrays | 0.244 [0.244–0.246] | 0.249 [0.243–0.252] | 0.247 [0.244–0.250] |
| trees | 0.342 [0.340–0.348] | 0.358 [0.356–0.379] | 0.352 [0.351–0.357] |
| maps | 1.605 [1.558–1.636] | 1.583 [1.582–1.591] | 1.587 [1.560–1.637] |
| matrix | 0.229 [0.224–0.358] | 0.230 [0.220–0.257] | 0.236 [0.216–0.380] |
| publication | 32.706 [32.254–32.999] | 32.793 [32.211–32.923] | 32.325 [32.291–32.829] |
| mutation | 14.123 [13.925–14.150] | 14.092 [13.942–14.219] | 14.141 [14.013–14.143] |
| composition | 13.988 [13.774–14.110] | 13.800 [13.735–14.187] | 13.768 [13.667–14.277] |
| paths | 67.803 [67.353–69.051] | 67.923 [67.692–68.024] | 67.847 [67.666–68.099] |
| nested | 13.727 [13.517–13.849] | 13.638 [13.621–13.835] | 13.677 [13.604–13.815] |
| wide | 13.611 [13.591–13.683] | 13.638 [13.528–13.670] | 13.758 [13.625–13.772] |
| escape | 13.956 [13.739–13.969] | 13.752 [13.733–13.870] | 13.831 [13.661–13.844] |
| returns | 13.863 [13.836–14.053] | 13.850 [13.732–13.939] | 14.100 [13.839–14.270] |

</details>

The [recovery probes](README.md#recovery-probes) tested both execution
profiles in three rounds. Alternating which multiply input was a string
gave 512 exits per formal. Sustained string misses cost 1,193 ns in the
frozen profile and 1,183 ns in compatibility mode versus 90 ns for
numeric hits in both. The first numeric hit after 64 misses still ran
natively. The loop probe then supplied the same bad operand for 1,024
zero-iteration calls. All stayed native without an exit. A future
entry guard must account for unused arguments.
