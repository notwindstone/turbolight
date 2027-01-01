# Runner residency and repeated comparisons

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
