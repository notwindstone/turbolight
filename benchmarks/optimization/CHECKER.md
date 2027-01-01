# Strict TypeScript control flow

The [earlier API study](ENGINEERING.md#strict-checking-in-isolation) found
that long functions with repeated updates were expensive even before
Turbolight queried operand types. A standalone native checker experiment
isolated the problem to the flow analysis of **compound assignments to
the same binding**. TypeScript 7.1.2 still exhibits the problem.

## Reproduce

```sh
./tl benchmark checker --resume
./tl benchmark checker --statements 1999,2000 --rounds 1 \
  --json build-measurements/boundary.json
./tl benchmark checker --cases compound expanded local narrowed read \
  --statements 128,512,1024 --json build-measurements/bindings.json
```

The [driver](checker.py) runs the native Linux x64 `tsc` from the pinned
TypeScript package. Pass `--tsc /path/to/lib/tsc` and a fresh `--json` path
to try another build alongside it. Keep the matching `lib*.d.ts` files
beside the executable. The JSON checkpoint records the options, compiler
version, binary and library hashes, and each outcome. The adjacent Markdown
report separates TS2563 rejections from successful checks. A strict null
assignment error in a separate control program must produce TS2322 before
collecting samples. Unexpected diagnostics stop the probe.

Each sample runs a fresh process. We use the check time from
`--extendedDiagnostics` with strict checking of the input and libraries,
an empty list of ambient type packages, ES2023 and ES modules. This excludes
startup, parsing and binding. No JavaScript or native code is emitted.
Compare within this probe, since the API study used a different timer.

## Observations

All three bodies call the same helper once per statement. The compound
case uses `x += f(y)`, the expanded case uses `x = x + f(y)`, and the read
control uses `x + f(y)`. Both inputs are numeric parameters and the
function returns `x`. Here are check times in milliseconds on 7.1.1-rc.
Values show medians and ranges over three rounds in rotating order on
Linux x64 with four CPUs available on a Ryzen 9 5950X. Other builds
shared the machine, so the work counts below are the stronger evidence.

| Statements | Compound | Expanded | Read |
| ---: | ---: | ---: | ---: |
| 512 | 205 [176–273] | 212 [190–291] | 207 [197–208] |
| 1,024 | 386 [366–391] | 228 [210–260] | 221 [215–248] |
| 1,536 | 1,114 [1,034–1,368] | 211 [164–227] | 211 [157–268] |
| 2,048 | TS2563 after 2,421 [2,195–3,187] | 222 [213–288] | 189 [169–265] |

The median cost per extra compound assignment rose from 0.35 ms to
1.42 ms over the two intervals ending at 1,536. At the same three
accepted sizes the total per statement was 0.40, 0.38 and 0.73 ms.

A boundary probe found that the compound case passes with 1,999
statements and fails with 2,000. The
[pinned checker](https://github.com/microsoft/TypeScript/blob/75280642094620aaa7fa01077be1f456d0178655/tsc/internal/checker/flow.go#L117-L127)
signals TS2563 on reaching a recursive depth of 2,000. The final
`return x` forces a lookup through the whole sequence. Other control
flow changes this boundary. The
[7.1.2 flow implementation](https://github.com/microsoft/TypeScript/blob/715a8bf8d11b6ffac48be74167ea8caefa09e7a7/tsc/internal/checker/flow.go)
is byte-identical. Its native package reproduced the same boundary
in all three rounds and took 1,468 [1,093–1,515] ms at 1,536 updates.

## Why the checker revisits work

A CPU profile of the pinned binary at 1,999 updates attributed 61.6%
of samples directly to `isReachableFlowNodeWorker`. To inspect this
path, append `--pprofDir DIR` to an isolated
[tsc invocation](ENGINEERING.md#strict-checking-in-isolation) and run
`go tool pprof -top DIR/*-cpuprofile.pb.gz`. Keep profiling separate
from the timing sweep.

1. Every read of `x` asks for its incoming type. The
   [shared-node cache](https://github.com/microsoft/TypeScript/blob/75280642094620aaa7fa01077be1f456d0178655/tsc/internal/checker/flow.go#L95-L100)
   lasts only through one reference lookup.
2. At each [matching compound assignment](https://github.com/microsoft/TypeScript/blob/75280642094620aaa7fa01077be1f456d0178655/tsc/internal/checker/flow.go#L220-L231)
   the checker asks whether the assignment is reachable, recursively
   obtains the previous type and widens literal types. For a direct
   assignment to a declared number it can stop after one match.
3. The [reachability walk](https://github.com/microsoft/TypeScript/blob/75280642094620aaa7fa01077be1f456d0178655/tsc/internal/checker/flow.go#L2525-L2553)
   also follows the assignments backwards. Its last-node cache helps
   when queries advance one step at a time. Descending through older
   assignments repeatedly misses that cache.

## Counting work in the native checker

The [experimental patch](typescript-compound.patch) adds a shorter
walk to the upstream TypeScript sources. With `COLLAPSE=0` it follows
each compound assignment individually. `COLLAPSE=1` enables the
shortcut. The driver rejects `--resume` when `COLLAPSE` changes. A
[second patch](typescript-counters.patch) adds work counters for a
separate build. Turbolight still uses the pinned unmodified checker.

Use Go 1.27 and a fresh directory outside the repository. The checkout's
Go 1.26.8 installation selected Go 1.27.0 automatically. The following
commands download the pinned sources and use the same standard libraries
as the installed package. Use a disk with several GiB free for Go's build
intermediates.

```sh
work=$(mktemp -d "$HOME/ts-flow.XXXXXXXX")
rev=75280642094620aaa7fa01077be1f456d0178655
curl -fsSL "https://codeload.github.com/microsoft/TypeScript/tar.gz/$rev" \
  -o "$work/source.tar.gz"
tar -xzf "$work/source.tar.gz" -C "$work" --strip-components=1
patches="$PWD/benchmarks/optimization"
git -C "$work" apply "$patches/typescript-compound.patch"
mkdir "$work/tmp"
(cd "$work/tsc" && GOTMPDIR="$work/tmp" GOMAXPROCS=3 go build -tags noembed -o ../uncounted ./cmd/tsc)
git -C "$work" apply "$patches/typescript-counters.patch"
(cd "$work/tsc" && GOTMPDIR="$work/tmp" GOMAXPROCS=2 go build -tags noembed -o ../probe ./cmd/tsc)
cp compiler/node_modules/@typescript/typescript-linux-x64/lib/lib*.d.ts "$work/"

PYTHONPATH=benchmarks/optimization python3 - "$work" <<'PY'
from pathlib import Path
import json, subprocess, sys, os
from checker import OPTIONS, fixture

work = Path(sys.argv[1])
config = dict(compilerOptions=OPTIONS, files=["input.ts"])
(work / "tsconfig.json").write_text(json.dumps(config))
for n in (512, 1024, 1536, 1999):
    (work / "input.ts").write_text(fixture("compound", n))
    for mode in ("0", "1"):
        print(n, mode, flush=True)
        subprocess.run(["./probe", "-p", "tsconfig.json"], cwd=work,
                       env=dict(os.environ, COLLAPSE=mode), check=True)
for n in (2048, 4096, 8192, 16384):
    for case in ("compound", "local", "narrowed", "expanded"):
        (work / "input.ts").write_text(fixture(case, n))
        print(n, case, flush=True)
        subprocess.run(["./probe", "-p", "tsconfig.json"], cwd=work,
                       env=dict(os.environ, COLLAPSE="1"), check=True)
PY
```

For this single source file the four values after `COUNTERS` give
iterations in the reachability worker, matching assignment nodes,
all visits to `getTypeAtFlowAssignment`, and maximum recursive type
lookup depth. Keep the instrumented binary out of wall-time comparisons.

| Statements | Matching assignments | Reachability iterations | Depth | Reachability with prototype | Depth with prototype |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 512 | 131,328 | 22,632,195 | 513 | 1,538 | 2 |
| 1,024 | 524,800 | 180,006,403 | 1,025 | 3,074 | 2 |
| 1,536 | 1,180,416 | 606,340,355 | 1,537 | 4,610 | 2 |
| 1,999 | 1,999,000 | 1,335,332,003 | 2,000 | 5,999 | 2 |

For N accepted updates, matching assignments form a triangular sum
N(N + 1)/2. Each backward scan asks for reachability on successively
longer prefixes. That gives cubic reachability work on this fixture
up to the depth limit. Doubling from 512 to 1,024 increased the count
7.95 times. Replacing `f(y)` with `1`, `y` or `f(0)` at 512 updates
left the reachability count unchanged.

### Experimental shortcut and limits

The prototype recognizes adjacent compound assignments to one resolved
identifier. It stops before shared predecessors, branches, other targets
and other kinds of flow nodes. It remembers the ends and length of only
the last such run. A lookup checks reachability, requests the type
entering the run once and applies the existing literal widening operation
until the type stabilizes or the run ends. It caches no inferred types.

The first prototype left two quadratic walks. Reads of `y` at 4,096
updates to `x` contributed 8,386,560 of 8,390,656 assignment visits.
An initialized local triggered 2,106,373 reachability iterations at 2,048
updates. The revised prototype also skips the recorded assignments when
a write has no effect on a queried identifier and during reachability
checks. These skips rely on every assignment in the run writing the
same binding and having the same reachability. A shared predecessor
still receives its regular cache lookup.

The revised prototype accepted all the following cases. Each pair
reports assignment visits and reachability iterations. Doubling the
number of updates approximately doubled both counts for the three
compound forms. Expanded assignments still have quadratic assignment
visits because the patch only groups compound writes.

| Updates | Parameter | Initialized local | Narrowed union | Expanded |
| ---: | ---: | ---: | ---: | ---: |
| 2,048 | 4,095 / 6,146 | 8,192 / 12,292 | 4,095 / 6,152 | 2,098,176 / 6,146 |
| 4,096 | 8,191 / 12,290 | 16,384 / 24,580 | 8,191 / 12,296 | 8,390,656 / 12,290 |
| 8,192 | 16,383 / 24,578 | 32,768 / 49,156 | 16,383 / 24,584 | 33,558,528 / 24,578 |
| 16,384 | 32,767 / 49,154 | 65,536 / 98,308 | 32,767 / 49,160 | 134,225,920 / 49,154 |

### Check time without counters

Run both modes of the same locally built binary. Use the directory
from the build commands above.

```sh
for mode in 0 1; do
  COLLAPSE=$mode ./tl benchmark checker --tsc "$work/uncounted" \
    --cases compound read --statements 128,512,1024,1536,1999 --rounds 3 \
    --json "$work/times-$mode.json"
done
COLLAPSE=1 ./tl benchmark checker --tsc "$work/uncounted" \
  --cases compound local narrowed --statements 2048,4096,8192,16384 \
  --rounds 3 --json "$work/long.json"
```

![Check times for the two walks and for longer functions with the shortcut](../../docs/checker-scaling.svg)

At 1,999 updates the original walk took 2,485 ms [2,316–2,627] and the
shortcut took 177 ms [156–207]. At 16,384 updates the shortcut took
183 ms [142–192] for the parameter, 164 ms [160–217] for the local and
155 ms [146–158] for the narrowed union. The standard libraries are
included in every measurement. From 1,536 to 1,999 updates the original
walk cost 3.08 ms per extra statement. With the shortcut the medians
at these sizes were 181 and 177 ms, within the observed variation.

The modes ran in successive sweeps. At 1,999 statements the read-only
control moved from 150 ms [150–180] to 188 ms [176–194]. The control
does no compound writes. The measurements support the improvement on
long runs of updates. They cannot resolve small costs on ordinary code.

### Validation

Use the same source directory as above. The upstream compiler tests
need embedded libraries, so use the default build tags for this step.
On a machine with a small memory-backed `/tmp`, put the working
directory on a disk with space for Go's build intermediates.

```sh
(cd "$work/tsc" && GOTMPDIR="$work/tmp" COLLAPSE=1 GOMAXPROCS=3 GOMEMLIMIT=2200MiB \
  go test -count=1 -json ./internal/checker ./internal/testrunner > ../upstream-tests.jsonl)
```

Both packages passed. The upstream runner passed 14,118 compiler
regression and conformance configurations under `TestLocal` and skipped
1,721 for unsupported options. The checker package passed 27 top-level
tests. Ten accepted and eight rejected additional controls yielded the
same 13 diagnostics as the pin. They covered shadowing, loops, narrowing,
property updates, assertion functions and `try/finally`.

In an isolated copy of Turbolight's frontend and dependencies, we used
the probe in place of the native `tsc` behind `typescript/sync`. With
`COLLAPSE=1` all 1,622 differential cases across 133 programs agreed in
both profiles with Node 26.15.0 and Bun 1.4.5 at seed 73041. The pinned
checker and prototype produced identical program IR and encoded sites
across the 51 benchmark fixtures. We also compiled the original 2,048
compound assignments with `--no-inline` in both profiles. All three calls
below dispatched to native code without a deoptimization and agreed
with Node and Bun.

The experiment leaves the shipped checker unchanged. Before considering
adoption, measure a build without counters on ordinary projects and
investigate mixed targets, shared predecessors, incomplete flow types,
unreachable code and reduced flow labels in `finally`. The counters
only establish how these particular walks scale on straight-line inputs.
Raising the depth limit alone leaves the cubic work intact.

### Using the pinned checker

For generators that control a plain numeric parameter, the expanded
assignment offers an immediate option. The 2,048-statement expanded
fixture compiled with `--no-inline` in both Turbolight profiles. Calls
with `[2,0.25]`, `[2,"0.5"]` and `[2,0.25]` returned 1,026, 2,050 and
1,026, matching Node and Bun on the emitted JavaScript. The compound
version still produced TS2563. A general source rewrite could change
diagnostics or duplicate effects such as a computed property key.
Turbolight preserves the original input and diagnostics.
