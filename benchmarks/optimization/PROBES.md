# Focused compiler probes

[Experiment index](README.md#experiment-reports) · [Current measurements](../../PERFORMANCE.md)

## Predictions and recovery

These probes describe `024365c` before [local recovery](RECOVERY.md).
The first probe passed `1`, `"4"` and `2` to `(x as number) + 1` with
`x: unknown`, returning `2`, `"41"` and `3` on one instance.

On Linux x64, single-module probes in both profiles agreed with Node.js
26.15.0 and Bun 1.4.5 on the emitted JS results. These are focused
observations from `--trace`. The native flag describes the entry after
each call. Young bytes measure allocation within one allocation area.
An unknown sample gives no byte count.

| Probe | Observed behavior in both profiles |
| --- | --- |
| Three calls to the addition probe | `native=1,0,0`. The `any` and plain JS controls stayed native. |
| `const x = "4" as unknown as number` followed by `x + 1` | Returned `"41"` and retired the entry on the first call. |
| Indirect eval of `typeof` on a caller-local name | Returned `"undefined"` for the lookup and kept the caller native. The no-argument JS call also stayed native. TypeScript rejected `(0, eval)()` with TS2554. |
| `as const` table written through a mutable alias | TypeScript accepted the write. A subsequent comparison observed the changed string. |
| `x + 1` with `x: number` for `1`, `2147483647`, `2.5` and `1` | Stayed native with 0, 12, 12 and 0 young bytes per call. This does not isolate arithmetic from return boxing. |

## Literal unions

For [large string literal unions](../../ROADMAP.md#type-analysis-and-finite-values),
generate `type HugeUnion` with `"string1"` through `"stringN"` and export
`function run(x: HugeUnion) { return x === "string42"; }`. At both 100
and 10,000 members the frontend predicted String and each `app.tli` was
2,389 bytes. The sequence `"string42"`, `"string99"`, `"outside"`,
`"string42"`, `42`, `"string42"` gave `true, false, false, true, false, true`
and `native=1,1,1,1,0,0`. The out-of-union string stayed native. The
non-string retired the entry. Equal image sizes say nothing about build
time. Single-run compiler peak RSS was 96,640–96,720 KiB at 100 members
and 113,708–113,776 KiB at 10,000. Runner peaks were 14,564–14,712 KiB
and 15,736 KiB respectively.

## Allocation probes

For the loops below, start `i` and the sum at zero, increment `i` by one
and return the sum. All stayed native. The scalar tuple control and the
constant-count control each used zero young bytes.

| Work per iteration | Young bytes at 1,000 iterations | Observed growth |
| --- | ---: | ---: |
| Create `t: [number] = [i]` and add `t[0]` | 28,000 | 28 B/iteration |
| Create `t: [number, string, [{ hi: any }]] = [i, "a", [{ hi: i }]]` and add `t[0] + t[1].length + t[2][0].hi` | 92,000 | 92 B/iteration |
| Add `Object.keys(obj).length` for `obj = { a: 1, b: 2 }` created once before the loop | 32,044 | 32 B/iteration plus 44 B fixed |

## Generic operations

The following local timing was recorded separately from the probes above.
The original notes do not identify a compiler revision for it.

An entry can stay native while calling generic V8 builtins or runtime
helpers. Object spread, computed keys, RegExp literals and tagged templates
can pay this cost on every evaluation. The generic `instanceof` path also
forgoes constructor specialization. In a local test of 100,000 iterations
of `{ ...source, [key]: i }` with `source = { x: 2, y: 1 }`, `key = "x"`
and both fields summed, Turbolight took 7.49 ms, Node 26.15.0 took 1.34 ms
and Bun 1.4.5 took 1.60 ms. These are medians across five processes, each
using the median of 15 calls after five warmups. This measures the combined
loop and does not isolate the cost of each operation.

## Allocation and first touch

Both [`array-alloc`](../array-alloc/fixture.ts)
and [`array-touch`](../array-touch/fixture.ts) publish a fresh
2 MiB `Float64Array` in a module variable, so the buffer escapes.
`array-alloc` reads only the length and last element. `array-touch` also
writes one double every 4 KiB. In the [December measurements](COMPARISON.md#array-allocation-and-reuse),
Node.js 26.15.0 took 6 µs per call without those writes and 1,016 µs
with them. Turbolight took 396 µs and 995 µs respectively.

Node's median process-wide minor page fault count rose from 4,027 to
19,899. The difference of 15,872 matches 512 pages per array across
24 warm-up and seven measured calls. This is consistent with Linux
deferring the cost of providing writable pages until the first write.
The 6 µs measurement says little about the cost of filling the array.

When evaluating changes to the managed backing-store allocator, run
both tests and compare minor faults alongside timings. Check where each
allocator initializes memory before attributing the gap to eager zeroing.
Any deferred initialization must still let JavaScript read zeros from
every unwritten element, including through the published reference.

## Typed-array graph investigation

On the pinned AOT host,
`arrays`, `array-mirror`, `array-alloc`, `array-touch` and `matrix` all
use `LoadGlobalNoFeedback` followed by the generic `Construct` builtin
in both profiles. Looking only for `CreateTypedArray` would miss them.
To reproduce, use `compiler/compile.mjs --host` with a wrapper that runs
`tlcompile --trace-turbo --trace-turbo-filter=run --trace-turbo-path=DIR`
followed by the original arguments. Use a separate directory per build.
Inspect `V8.TFTurboshaftBuildGraph` and its Properties before loop versioning.

In `arrays` the global lookup result supplies both target and new target.
The construct call's `DidntThrow` result feeds frame states, map checks,
metadata loads and typed element operations. Both loops have a peeled first
iteration with its own element access and interrupt check. Both residual
loops qualify for scalar versioning. The empty and nonempty paths have
separate returns, and the latter boxes the sum after the loop.

For the resulting eligibility and safety checks see [private buffers](../../docs/loops.md#private-buffers).
