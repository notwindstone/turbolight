# Runner residency and repeated comparisons

## Startup block coverage

The [startup order](../../docs/runtime.md#startup-code-layout) now includes
1,490 more text symbols found by tracing translated blocks in QEMU.
The previous 1,330 symbols came from CPU samples and page faults. Short
functions can avoid both kinds of samples and still pull in many pages
after relinking. The full set of 2,820 entry points occupies 243 distinct
4 KiB pages in the ordered executable and 619 in the unordered control.
The trace covered numeric startup in both profiles and a frozen linked
inventory program. Trees and maps were outside the training set.

We ran the same application image on both runners, with unchanged snapshots
and ICU data. The saved runner from `11ccbe7` had hash prefix `3e26ae8d0a22`
and the new runner `87a76ec8949d`. Both were 23,254,312 bytes. These tests
ran natively on CPU 1 of a Ryzen 9 5950X under Linux x64. Other work shared
the machine. Each of 24 rounds rotated the two runners and two additional
copies of each. Every process made one call without tracing under
[measure.c](measure.c), with arguments `[1,0.25]` for numeric and inventory
and `[2,0.25]` for trees and maps.

| Peak RSS in KiB, median [range] | Saved runner | Extended order |
| --- | ---: | ---: |
| Numeric | 13,872 [13,056–14,852] | 9,494 [9,172–9,680] |
| Numeric, compatible | 13,880 [13,492–14,792] | 9,444 [9,188–9,540] |
| Inventory | 14,180 [13,928–15,068] | 9,846 [9,352–10,024] |
| Trees | 14,312 [13,216–14,852] | 10,550 [10,304–10,796] |
| Maps | 14,770 [13,308–15,188] | 10,406 [9,600–10,584] |

The table shows the two original paths. Adding the extra copies kept the
ranges disjoint for each workload. We also took 24 [mapping snapshots](#mapping-the-difference)
per runner and workload during small repeated calls. For numeric, the
median resident file-backed executable pages in `tlrun` fell from 6,184
to 2,214 KiB. Anonymous memory stayed at 2,964 KiB on both runners.
The savings come largely from executable pages which can be shared by
processes using the same file. Applications with large heaps or much
broader code coverage can see smaller percentage changes.

We used the [runtime suite](run.py) with just the two runner variants
and the same saved images to isolate execution effects. Each cell below
gives the median [range] over 12 fresh processes per side. The steady
metric is the process median of seven calls after warmup. All calls had
matching results and native dispatch without deoptimization.

| Workload | Steady ms saved | Steady ms extended | Batch peak KiB saved | Batch peak KiB extended |
| --- | ---: | ---: | ---: | ---: |
| Numeric | 14.714 [14.565–15.231] | 14.753 [14.483–15.358] | 14,078 [13,832–14,940] | 10,004 [9,440–10,104] |
| Inventory | 2.818 [2.622–3.083] | 2.716 [2.656–3.092] | 14,764 [14,320–15,528] | 10,824 [10,700–10,944] |
| Trees | 0.427 [0.389–0.759] | 0.408 [0.358–0.450] | 15,006 [14,080–15,328] | 11,368 [10,532–11,456] |
| Maps | 1.793 [1.596–2.239] | 1.841 [1.655–2.078] | 29,424 [28,952–30,080] | 27,874 [27,108–28,216] |

The maps median rose 2.7% and again by 4.8% in 36 more rounds. We extended
the measured window to 128 calls after 24 warmups and alternated process
order over 20 pairs with all four CPUs available and 20 pairs on CPU 1.
For each pair we divided the new runner's median call time by the saved
runner's. The median ratios were 0.981 with all CPUs and 1.013 on CPU 1.
For mean time per call over those 128
calls, including collection pauses, the median paired ratios were 1.005
and 1.000. The two runs had wide interquartile ranges of 0.878–1.106
and 0.940–1.060 for the mean ratios. A small throughput change remains
possible. To compare layouts on a fresh build, use the
[previous runner option](README.md#comparing-runtime-layouts) with the
saved executable and the same deployment files.

An experimental link using `-z pack-relative-relocs` lowered numeric
peak RSS by about another 0.7 MiB on an earlier layout, but added the
`GLIBC_ABI_DT_RELR` runtime requirement. The deployed runner retains
the existing loader compatibility.

## Controlling for identical copies

A [previous experiment](ENGINEERING.md#runner-memory) found a roughly
500 KiB change in peak RSS between two identical runner copies. We
reproduced the effect and isolated a large difference in the pages
resident from the executable itself. For compatible image comparisons,
the [benchmark drivers](README.md#resume-and-compare) now use a single
runner path when all deployment files match.

## Peak RSS

The control was a checkpoint of `aa5f7bf`. Both builds used host
`1e48b7662384`, runner `3e26ae8d0a22` and matching snapshots and ICU data
on Linux x64 with four CPUs available. The workload built 128 callback
wrappers. The two compilers produced identical JavaScript and 155,410-byte
images. Other work ran on the host, so these measurements illustrate
the controls under load.

Each of three rounds included a cold and warm build per compiler and
eight fresh processes per image. The table shows median peak RSS in KiB
with the observed range from `wait4`. The separate-path comparison
triggered a further seven rounds under the same conditions.

| Runner paths | Processes per side | Saved build | Current build | Change |
| --- | ---: | ---: | ---: | ---: |
| Same | 48 | 17,320 [16,616–17,972] | 17,584 [16,740–20,060] | +1.52% |
| Separate | 48 | 14,076 [13,556–14,456] | 16,490 [15,732–17,868] | +17.15% |
| Separate, fresh rounds | 112 | 14,112 [13,508–14,556] | 17,104 [15,820–19,012] | +21.20% |

Repeating the separate-path comparison retained the difference. Sharing
the executable path brought the ranges into overlap. Minor faults also
changed. The shared-path medians were both 1,182. With separate paths,
the initial medians were 1,223 saved and 1,196.5 current. Fewer faults
can accompany more resident pages.

To compare copies, save a checkpoint before editing and leave the runner
and its data unchanged. Substitute the checkpoint name for `baseline`.

```sh
./tl benchmark scaling --against baseline --cases callbacks --helpers 128 \
  --loads 8 --rounds 3 --recheck --json build-results/shared.json
./tl benchmark scaling --against baseline --cases callbacks --helpers 128 \
  --loads 8 --rounds 3 --recheck --separate-runners --json build-results/separate.json
```

## Mapping the difference

In a separate diagnostic, we ran the same image on both copies, rotating
the process order over 24 rounds. Each process had 48 identical calls
with input `[2]`. We sampled `/proc/PID/smaps` while the runner was
blocked writing its `--timing` output to a 4 KiB pipe, then drained the
pipe and checked that all 48 results were 4. This measures one instant
during execution. The peak RSS measurements above use a single call
and a fresh process for each observation.

| Snapshot, KiB | Saved executable | Current executable |
| --- | ---: | ---: |
| Total RSS | 14,088 [13,700–14,428] | 17,322 [16,672–17,744] |
| File-backed pages in tlrun mappings | 8,254 [7,932–8,544] | 11,474 [10,836–11,928] |
| Other file-backed pages | 2,504 [2,348–2,528] | 2,496 [2,348–2,528] |
| Anonymous pages | 3,364 [3,360–3,368] | 3,364 [3,364–3,368] |

We summed `Rss - Anonymous` for mappings of each file, counting private
copy-on-write pages with anonymous memory. Of the 3,234 KiB difference
in total medians, the difference between executable mapping medians was
3,220 KiB. This explains the large gap in these snapshots. The kernel's
choice of which file pages to bring into each mapping remains unresolved.
Peak RSS alone cannot establish a change in managed allocations.

## A timing signal that disappeared

Three rounds of the numeric workload reported 9.49 ms [9.03–10.62] for
one-call startup against 8.64 ms [8.52–8.94] with the saved host and
current frontend, a 9.92% increase. The two host binaries were identical.
The automatic recheck rebuilt both configurations and observed 10.89 ms
[8.18–21.61] against 11.00 ms [8.57–15.46] over seven new rounds, a
0.94% decrease. Neither observation establishes a startup regression.
The driver checks all call results across Turbolight, Node, Bun, Go and
scriptc and preserves the original and repeat samples independently.

```sh
./tl benchmark runtime numeric --against baseline --rounds 3 --recheck \
  --json build-results/numeric.json
```
