# Scaling strict TypeScript checks

The [original investigation](CHECKER.md) found that the pinned checker
can do cubic work on a straight-line sequence of compound assignments.
The [optional checker](../../scripts/build_checker.py) uses the same
TypeScript 7.1.1-rc source and standard libraries. It keeps strict
checking and the original TS2563 depth limit.

## What one flow query can reuse

Each assignment in an uninterrupted sequence has the reachability of
its predecessor. For a reference to a plain identifier, writes to other
identifiers do not narrow it. The last ordinary assignment to that
binding determines where the checker needs to resume. Later matching
compound assignments widen the incoming literal type, preserving the
incomplete-flow bit.

The [patch](../../patches/typescript.patch) keeps the most recent
sequence of non-shared identifier assignments. For each resolved
symbol it records the latest ordinary assignment and the number of
compound writes since then. A query at the same flow node can reuse
the summary. Its immediate successor can extend it. Other assignment
queries start a fresh sequence. No inferred types, diagnostics or
reachability results enter this index.

Only the initial reference lookup can use the summary, and both
identifier symbols must already be resolved. Property writes, flow call nodes,
branches, shared predecessors and reduced labels interrupt the sequence.
The checker processes the incoming flow using the usual implementation,
with the original recursive depth charged for each matching compound
write. It then applies the existing widening operation until reaching
a fixed point or exhausting the count. This also handles alternating
targets and ordinary writes among compound assignments.

This is a locality optimization. Jumping around a graph can discard
the summary. Property updates and repeated nested queries can still
revisit long prefixes. There is no general linear-time bound.

## Measurements

We alternated the installed TypeScript package (`b34bea8d87f3`) with
the patched build (`32e7ad0396f9`) in three rounds on one Linux x64
CPU of a Ryzen 9 5950X. Other jobs ran concurrently. The patched build
used Go 1.27.0, `-tags noembed` and `-trimpath`. Each sample ran a
fresh process with no incremental state. These are strict checker times from
`--extendedDiagnostics`, in milliseconds [minimum–maximum]. They
include standard library checking and exclude parsing, binding,
Turbolight analysis and native code generation.

| Input | Pinned | Patched |
| --- | ---: | ---: |
| 512 compound writes | 332 [327–349] | 273 [253–290] |
| 1,024 compound writes | 584 [578–598] | 212 [196–240] |
| 1,999 compound writes | 2,359 [2,289–2,366] | 248 [244–271] |
| 2,000 compound writes, TS2563 | 2,367 [2,215–2,393] | 206 [202–220] |
| 1,536 alternating writes | 944 [943–984] | 243 [222–331] |
| 2,048 expanded assignments | 296 [272–342] | 251 [216–257] |
| 512 writes to an initialized local | 314 [295–393] | 247 [203–297] |
| 512 writes after narrowing | 313 [301–319] | 285 [235–315] |
| Turbolight compiler project | 858 [793–926] | 785 [729–835] |

The last accepted compound case checked 9.5× faster. Including
launch, parsing, binding and exit, the same `tsc --noEmit` process
took 2,557 [2,470–2,569] ms before and 470 [440–477] ms after.
The original incremental cost rose from 0.49 to 1.82 ms per additional
write. The patched medians stayed between 212 and 273 ms. The compiler
project ranges overlap. An earlier build of the same patch without
`-trimpath` measured 2,267 [2,135–2,878] versus 190 [180–332] ms at
1,999 writes. The variation between runs is large enough to move the
checker result across 10×.

The alternating case repeats `x += z; y += x;` on three numeric
parameters and returns `x + y`. The project case checks
[`compiler/tsconfig.json`](../../compiler/tsconfig.json). Other inputs
come from the [checker driver](checker.py). With the optional checker
installed, repeat the compound sweep with separate reports.

```sh
lib=compiler/node_modules/@typescript/typescript-linux-x64/lib
for checker in tsc tl-tsc; do
  ./tl benchmark checker --tsc "$lib/$checker" --cases compound \
    --statements 512,1024,1999,2000 --rounds 3 \
    --json "build-results/$checker-compound.json"
done
```

## Diagnostic compatibility

An early `return;` for an undefined parameter moved the depth
boundary. Both checkers rejected 1,999 and 2,000 updates at the same
source position. The latter rejection took 218 [215–220] versus
237 [222–260] ms. In a separate nine-round repeat under heavier load
it took 285 [232–366] versus 271 [201–373] ms. The apparent slowdown
did not persist.

A separate comparison covered 152 source files including shadowing,
unreachable calls, assertions, loops,
conditional writes, `try/finally` and generated combinations of
updates. Both emitted identical JavaScript, declarations and source
maps and printed the same 378 diagnostics. The build script compares
the pinned and candidate diagnostics on both sides of the original
depth limit and on a mixed control with an intentional type error
before installing the candidate.

With the same patch applied to the full source archive, both upstream
Go test packages passed. The checker passed 27 top-level tests and the
compiler runner passed 14,118 configurations under `TestLocal`. It skipped
1,721 configurations with unsupported options. The runner needs the
archive's test data and the default embedded libraries. In a fresh
extraction of the pinned archive with its top directory stripped, use
the absolute path to the Turbolight checkout for `$TL`.

```sh
patch --batch --fuzz=0 -p1 -i "$TL/patches/typescript.patch"
GOMAXPROCS=1 GOMEMLIMIT=2000MiB go -C tsc test -count=1 -json \
  ./internal/checker ./internal/testrunner > upstream-tests.jsonl
```
