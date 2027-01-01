# Compiler scaling and development workflow

[Benchmark guide](README.md) · [Phase definitions](../../docs/diagnostics.md) · [Previous binding study](SCALING.md)

The earlier [growing caller](SCALING.md#growing-the-caller) experiment
found rising costs even when every call used the same helper. The
follow-up separates work in TypeScript, the binding session and native
optimization. The reference is the saved release at `2f7818e` with
host `177413bf72d0`. The revised host is `1e48b7662384`. Both use runner
`3e26ae8d0a22` and V8 `085d36ab1dac`. We ran on Linux x64 with four
CPUs available on an AMD Ryzen 9 5950X. Times below are milliseconds, with the median and
observed range across three rounds unless stated otherwise.

## Reproduce

Save a [checkpoint](../../docs/checkpoints.md) with the reference build
before editing. In the revised checkout, use its name for `--against`.
These commands assume the checkpoint is named `baseline`.

```sh
./tl profile --resume
./tl benchmark scaling --against baseline --resume
./tl benchmark scaling --against baseline --cases single callbacks \
  --helpers 128,512,1024 --rounds 3 --resume --json build-measurements/growing.json
./tl benchmark scaling --against baseline --cases chain star \
  --modules 64,128 --rounds 7 --loads 1 --resume --json build-measurements/modules.json
./tl benchmark scaling --against baseline --cases callbacks \
  --helpers 128,512,1024 --rounds 7 --resume --json build-measurements/wrappers.json
./tl benchmark runtime --against baseline --resume
./tl benchmark builds --resume
```

All scaling cases compile fresh processes with inlining disabled, in
rotating order. A cold build starts with fresh user caches. A warm build
uses those same caches. The drivers verify emitted JavaScript with Node
26.15.0 and Bun 1.4.5. The runtime and cross-language build suites also
use Go 1.26.8 and scriptc 0.6.0. Compiler and runner peaks cover separate
processes. Profile timers include instrumentation, so the cold and warm
comparisons run without diagnostics.

## Repeated updates

A probe of the pinned TypeScript API checked the source before requesting
types. Asking for the left operands of 1,024 repeated updates to one
parameter took 242 ms. Independent expressions took 3 ms and separate
functions took 5 ms. Repeating the updates on an initialized local
reproduced the cost at 265 ms. These are individual diagnostic observations.
They point to repeated flow analysis in the checker. They do not establish
its internal algorithm.

The [query adapter](../../compiler/typescript.ts) now looks up primitive
declarations by symbol and reuses those predictions only for arithmetic
updates. The normal location query remains available for any other use.
TypeScript itself formats distinct operand labels in bounded batches.
The compiler keeps strict diagnostics and all runtime guards.

Every build in the phase sweep requests 1,024 helpers, the entry and
the initializer. When the caller contains 1,024 updates, it requests
4,098 operand and parameter types, down from 5,122. The same 1,025
type labels take five batches. Overall API requests fall from 1,041 to 21.
The report counts API calls independently of timing.

For the phase comparison we kept the revised host, driver and diagnostics
fixed. We alternated the original query implementation with the revised
one for each input. All 18 pairs emitted byte-identical JavaScript and IR
for these fixtures. Turbolight, Node and Bun produced the expected results.

| Targets | Calls | Type lookup before | Type lookup now | Formatting before | Formatting now |
| --- | ---: | ---: | ---: | ---: | ---: |
| same | 128 | 18.9 [15.6–25.3] | 14.5 [10.1–16.1] | 75.8 [72.0–119.6] | 11.3 [9.1–12.0] |
| same | 512 | 43.8 [42.1–45.6] | 14.9 [10.3–15.2] | 68.7 [67.6–78.1] | 11.0 [8.7–12.0] |
| same | 1,024 | 264.2 [251.2–363.8] | 12.1 [12.0–17.3] | 72.8 [63.8–114.4] | 9.4 [8.9–10.9] |
| distinct | 128 | 22.4 [17.3–23.0] | 15.3 [11.8–18.8] | 87.7 [81.1–135.6] | 8.2 [7.1–25.3] |
| distinct | 512 | 56.6 [43.9–70.7] | 18.0 [10.7–19.2] | 74.7 [72.7–151.2] | 10.4 [9.6–10.9] |
| distinct | 1,024 | 278.9 [268.6–283.0] | 22.2 [11.4–22.9] | 83.7 [66.2–89.0] | 14.3 [7.3–14.4] |

With 1,024 calls to one target, total frontend time fell from 1,054
[1,013–1,443] to 857 [815–886]. With distinct targets it fell from
1,160 [1,121–1,451] to 1,004 [796–1,022]. The strict check alone
still took 500 [436–540] and 540 [436–556], respectively.

### Strict checking in isolation

We timed only `getSemanticDiagnostics()` in TypeScript 7.1.1-rc,
starting a fresh API session for each sample. No Turbolight analysis,
type requests or code generation ran. Each statement calls a numeric
helper. The parameter and local cases update a number with `x += f(y)`.
The union case returns early for `undefined` before the same updates.
The control evaluates `x + f(y)` without changing the parameter.
Five rounds rotated the order of the inputs.

| Statements | Parameter | Initialized local | Narrowed union | Independent reads |
| ---: | ---: | ---: | ---: | ---: |
| 128 | 417 [220–703] | 446 [233–509] | 433 [220–509] | 420 [230–448] |
| 512 | 482 [289–541] | 478 [311–667] | 385 [308–509] | 320 [285–354] |
| 1,024 | 727 [576–804] | 749 [560–862] | 702 [587–921] | 322 [277–401] |
| 1,536 | 1,540 [1,072–2,609] | 1,729 [1,162–2,543] | 1,573 [1,145–2,005] | 340 [281–528] |

The median cost per additional parameter update rose from 0.48 ms
between 512 and 1,024 statements to 1.59 ms between 1,024 and 1,536.
The independent reads stayed close to 0.3 seconds over both intervals.
At 2,048 statements the checker reported TS2563, a body too large for
control-flow analysis, for all three update cases. The read control
still passed. The limit depends on the function's control flow.
Turbolight preserves the diagnostic.

To reproduce this boundary independently, run the pinned TypeScript
compiler on a generated file in a temporary directory. Set `N=1536` to
check the shorter input or replace `+=` with `+` for the read control.

```sh
work=$(mktemp -d)
N=2048
python3 - "$N" > "$work/input.ts" <<'PY'
import sys
print("function f(x: number) { return x * 2; }")
print("export function run(x: number, y: number): number {")
print("x += f(y);\n" * int(sys.argv[1]))
print("return x; }")
PY
tools/node-v26.15.0-linux-x64/bin/node compiler/node_modules/typescript/bin/tsc \
  --ignoreConfig --strict --noEmit --target es2023 --module esnext "$work/input.ts"
```

## Named callbacks

With N wrappers calling one exported callback, the old lookup visited
the whole export list for each wrapper. The binder now builds an index of
candidate slots once per linked script that uses callback hints. It
resolves live cells before use and sorts candidate slots into the original
cell order. Evaluated modules rebuild the index because initialization
can replace the contents of a cell. Runtime guards still compare the
actual function captured before evaluating arguments.

An isolated before-and-after probe with diagnostics enabled recorded
the following total binding times. Each wrapper was emitted separately.
Numeric inputs, a string input and a final numeric call checked execution
after a type miss. Both versions produced the same number of candidate
visits and the same image sizes.

| Wrappers | Before indexing | With indexing | Binding events | Image bytes |
| ---: | ---: | ---: | ---: | ---: |
| 128 | 4.65 [4.30–4.72] | 3.57 [3.49–3.96] | 257 | 154,768 |
| 512 | 32.20 [31.57–38.08] | 15.29 [13.77–17.27] | 1,025 | 619,264 |
| 1,024 | 112.80 [94.96–118.07] | 32.39 [31.39–37.67] | 2,049 | 1,239,616 |

The final 512 wrappers cost 0.033 ms each in the binder, down from
0.157 ms. The permanent `callbacks` case also checks that the engine
scans N + 2 slots once, resolves 2N + 1 candidate edges and visits N + 1
distinct loads for positive N. A regression in the number of scans is
visible even when machine load makes wall times noisy.

## End-to-end comparisons

The release sweep covered 18 sizes in six workload families, with 216
timed builds and 648 fresh image loads. The saved and revised compilers
emitted identical JavaScript and equal image sizes at every point. A
separate sweep extended both growing callers to 1,024 helpers or wrappers.
It selected the shared callback explicitly. The earlier isolated binding
probe selected only the entry and its directly reachable helpers, so its
image sizes differ by one native body.

![Build time and image loading in milliseconds by helper and wrapper count](../../docs/engineering-scaling.svg)

| Case | Cold saved | Cold revised | Warm saved | Warm revised |
| --- | ---: | ---: | ---: | ---: |
| single 128 | 708 [565–986] | 733 [699–985] | 749 [735–774] | 713 [650–788] |
| single 512 | 1,241 [1,203–1,567] | 1,358 [1,038–1,548] | 1,362 [1,188–1,508] | 1,271 [1,038–1,290] |
| single 1,024 | 2,171 [2,144–2,284] | 1,863 [1,763–2,183] | 2,317 [2,176–2,354] | 2,127 [1,890–2,446] |
| callbacks 128 | 762 [565–846] | 1,059 [635–1,065] | 717 [536–904] | 847 [599–852] |
| callbacks 512 | 977 [910–994] | 1,346 [875–1,355] | 1,108 [802–1,115] | 1,170 [922–1,249] |
| callbacks 1,024 | 1,350 [1,342–1,701] | 1,523 [1,233–1,596] | 1,256 [1,187–1,412] | 1,416 [1,142–1,523] |

For the growing arithmetic caller, median build time at 1,024 helpers
fell by 14% cold and 8% warm. The ranges overlap. Revised cold cost per
helper fell from 5.73 to 2.65 to 1.82 ms as fixed startup costs were
spread over more helpers. The marginal cost over the two intervals was
1.63 then 0.99 ms cold and 1.45 then 1.67 ms warm. The last interval
cost 1.81 ms cold and 1.87 ms warm on the saved compiler. These wall
times alone cannot establish linear scaling.

The image grew by about 1,304 bytes per additional helper in the last
interval. At 1,024 helpers it occupied 1,334,502 bytes in both releases.
Over the six builds the compiler's peak RSS in MiB was 151.1
[149.9–154.3] saved and 151.8 [149.8–152.8] revised. Over 18 loads the
runner's peak was 15.5 [15.3–15.6] and 16.1 [15.9–16.3] MiB, respectively.
Peak RSS covers the process, including executable pages. It does not
isolate managed heap use or temporary allocations.

### Repeat measurements

The original three rounds showed slower medians with disjoint ranges for
the cold 128-module chain (+25%) and the 64-module star (+25% cold and
+12% warm). Callback build medians also rose in the extended sweep.
We repeated the graph and callback cases separately for seven rounds.

| Case | Cold saved | Cold revised | Warm saved | Warm revised |
| --- | ---: | ---: | ---: | ---: |
| chain 64 | 721 [639–940] | 777 [646–1,050] | 694 [655–800] | 764 [660–878] |
| chain 128 | 978 [817–1,059] | 1,019 [823–1,206] | 1,020 [832–1,138] | 1,004 [813–1,289] |
| star 64 | 784 [660–993] | 790 [660–1,045] | 817 [695–1,041] | 791 [665–1,065] |
| star 128 | 910 [853–1,369] | 919 [855–1,338] | 958 [790–1,264] | 905 [861–1,211] |

| Case | Cold saved | Cold revised | Warm saved | Warm revised |
| --- | ---: | ---: | ---: | ---: |
| callbacks 128 | 732 [668–830] | 753 [607–938] | 737 [629–873] | 755 [655–870] |
| callbacks 512 | 1,052 [829–1,177] | 1,053 [907–1,240] | 977 [839–1,129] | 1,018 [821–1,175] |
| callbacks 1,024 | 1,523 [1,279–1,703] | 1,432 [1,262–1,797] | 1,472 [1,232–1,858] | 1,470 [1,318–1,822] |

All repeated build ranges overlap. The largest increase in median time
was 10% for the warm 64-module chain. The 1,024-wrapper comparison moved
from +13% to −6% cold and from +13% to essentially unchanged warm.
The improvement in isolated callback binding is clear. A general
end-to-end improvement for callbacks or module graphs remains unproven.

### Runner memory

The three-round sweep flagged a 5.7% increase in peak runner RSS at
128 wrappers. Both runner copies have identical SHA-256 hashes, including
their corresponding snapshots and ICU data. We crossed each image with
each runner copy and rotated the four combinations over 24 rounds.
The table gives peak RSS in KiB.

| Wrappers | Image | Saved runner path | Revised runner path |
| ---: | --- | ---: | ---: |
| 128 | saved | 13,548 [13,368–13,892] | 14,048 [13,400–14,292] |
| 128 | current | 13,528 [13,324–13,812] | 14,032 [13,760–14,220] |
| 1,024 | saved | 16,142 [15,944–16,424] | 16,662 [16,084–16,856] |
| 1,024 | current | 16,174 [15,944–16,404] | 16,678 [16,092–16,960] |

Switching the runner copy moved median peak RSS by roughly 500 KiB for
either image. Switching just the image moved it by at most 32 KiB. The
origin of the difference between the two copies remains uncertain.
Use the same executable path for both sides when isolating the memory
cost of a compatible image change.

## Runtime and application builds

All 16 workloads agreed across the saved and revised compilers, Node,
Bun, Go and scriptc. Each workload's image had the same size on both
versions. Independent builds produced different binary hashes in the
load recheck. The following changes compare each workload's revised
median with its saved median. The range spans the 16 workloads.

| Cost | Median relative change | Range |
| --- | ---: | ---: |
| Steady call | +1.02% | −4.18% to +16.61% |
| First call | +0.38% | −5.43% to +14.87% |
| Image load | +2.21% | −16.87% to +47.04% |
| Process startup with one small call | −4.58% | −19.44% to +16.15% |
| Runner peak RSS | +0.24% | −1.96% to +1.85% |

The largest steady increase was on maps, from 2.426 [1.820–2.565] to
2.829 [2.370–2.993] ms. First call rose most on arrays, from 0.193
[0.180–0.240] to 0.222 [0.197–0.244] ms. These short samples overlap.
There is no clear runtime win.

We repeated startup and loading for six workloads with fresh images and
24 processes per configuration. We rotated the two releases, the saved
host with the revised frontend, and the saved runner with the revised
image. These were the comparisons flagged in the original run. Startup
includes a small call and process exit. The load timer excludes the call.

| Workload | Metric | Control | Control time | Revised time |
| --- | --- | --- | ---: | ---: |
| Barrel imports | Startup ms | Saved host | 8.40 [6.69–12.21] | 8.34 [6.64–10.64] |
| Arrays | Load µs | Saved runner | 398 [340–545] | 401.5 [357–494] |
| Mutation | Load µs | Saved release | 415 [344–602] | 398 [333–2,166] |
| Mutation | Load µs | Saved runner | 422 [342–610] | 398 [333–2,166] |
| Wide object | Load µs | Saved host | 432.5 [357–552] | 405.5 [354–633] |

None retained disjoint ranges. For example, the initial 9.6% load increase
on mutation reversed direction, with one slow observation. The largest
load increase relative to the saved release, on matrix, also reversed
from +47% to −1.8% in the repeat.

Seven rounds of standalone tree application builds gave the following
wall times in milliseconds. The warm run uses the same user caches
and a fresh output.

| Compiler | Cold | Warm |
| --- | ---: | ---: |
| Turbolight | 626 [575–792] | 574 [536–676] |
| Go | 6,876 [5,784–8,129] | 208 [174–287] |
| scriptc | 326 [287–856] | 85 [72–94] |

Turbolight still performs strict checking and native compilation in each
process. The largest avoidable work identified here was in repeated
operand queries and callback lookup. The [checker study](CHECKER.md)
isolates the remaining control-flow costs on long sequences of updates.

## Layout predictions

This follow-up compares the [separate layout pass](../../compiler/layouts.ts)
with the frontend at `aa5f7bf`. Both use the same host and runner. Across
51 fixture entry points, serialized program IR and the encoded sites
matched for all 58 modules, including 650 sites after inline preparation
with pruning enabled. Of those, 76 carried a receiver shape.

To isolate the work of resolving multiple readers, generate functions
that all read `p.x` from a declared point with two possible field orders.
Check both layouts in each reader's IR and run the emitted program on
Turbolight, Node and Bun. Use a checkpoint of the earlier build for
`baseline`. The driver writes the scaling curves beside the JSON.

```sh
./tl benchmark scaling --cases layouts --helpers 32,128,512 --rounds 3 \
  --against baseline --json build-measurements/layouts.json
```

![Build and load times for 32, 128 and 512 field readers](../../docs/layout-scaling.svg)

| Readers | Cold before (ms) | Cold after (ms) | Warm before (ms) | Warm after (ms) | Image bytes, both |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 32 | 679 [675–855] | 635 [570–1,009] | 689 [586–915] | 712 [537–899] | 50,446 |
| 128 | 903 [852–977] | 787 [749–1,135] | 925 [793–965] | 934 [758–1,028] | 193,558 |
| 512 | 1,284 [1,268–1,350] | 1,189 [1,172–1,273] | 1,269 [1,143–1,325] | 1,340 [1,091–1,387] | 771,112 |

Cold time per reader fell from 19.84 to 6.15 to 2.32 ms. Marginal cost
fell from 1.59 to 1.05 ms cold and from 2.31 to 1.06 ms warm. Every
before and after range overlaps. The measurements show no clear change
in build time. Both versions found the two layouts on every reader.
