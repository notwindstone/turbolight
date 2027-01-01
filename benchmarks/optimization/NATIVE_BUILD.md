# Native host scaling

Compiling 2,048 callback wrappers used to spend 57.6 ms just serializing
the entry that calls them. Looking up the linked declarations already
known to the binder reduced that median to 7.5 ms. The median for the
entire native host fell from 918 to 785 ms. TurboFan and Turboshaft
still took 555 ms of that time.

## Repeated work

The [binder](../../docs/frontend.md#linked-bindings) already indexes
declarations by shared function identity. The serializer independently
searched every exported constructor for a possible class method and
then searched the export cells again for a function. On Linux x64,
`perf record -g -e cycles:u` on one 2,048-wrapper build attributed
11.0% of user cycles directly to `SerializeObjectRef` and 4.7% to
`WriteExport`. Both the number of references in the caller and the
number of slots scanned per reference grew with the wrapper count.

The [host](../../patches/v8.patch) now reuses the declaration index for
linked function references and local export cells. It checks the actual
closure, defining module and current slot contents before writing a
reference. A cell reference also has to match the exact cell. Evaluated
modules, unrecognized targets and imported cells retain the general
lookup. The runtime still guards the function captured at the call site.

In the frozen profile, resolving all 70 intrinsics for every body also
repeated work. A batch now roots the frozen references once in V8
persistent handles. It checks that subsequent emissions share the same
isolate and native context. The table dies with that batch. Compatibility
mode retains dynamic lookup.

## Native process times

We alternated the saved host at `11ccbe7` (`1e48b7662384`) and the
revised one (`376174b7767a`) for five rounds on a four-CPU Linux x64
guest on a Ryzen 9 5950X. The deployment snapshots matched. We replayed
the native process with identical JavaScript, site tables and entry
lists from the saved frontend, with inlining disabled, frozen intrinsics,
diagnostics and V8 seed 7351. Each sample started a new process and wrote
fresh files. The machine also ran other builds.

Values are median milliseconds [minimum–maximum]. Process time includes
host startup and writing diagnostics. It excludes the frontend, the
separate bytecode process and packaging. Binding and serialization are
sums over all emitted bodies, including the initializer.

| Case | Binding before | Binding after | Serialization before | Serialization after |
| --- | ---: | ---: | ---: | ---: |
| 512 wrappers | 16.6 [14.5–19.6] | 8.8 [8.3–10.5] | 37.9 [34.7–41.4] | 32.2 [29.1–34.3] |
| 2,048 wrappers | 65.0 [61.1–89.0] | 35.2 [33.9–39.7] | 236.8 [225.8–299.7] | 133.1 [115.1–134.7] |
| 3,072 exports | 65.4 [60.7–71.1] | 24.2 [22.2–34.0] | 171.0 [162.6–178.9] | 176.7 [168.6–183.5] |
| 1,536 arithmetic helpers | 34.4 [33.2–38.8] | 11.6 [10.2–12.8] | 94.3 [87.9–106.7] | 86.3 [84.1–94.7] |

| Case | Process before | Process after | Image bytes, both |
| --- | ---: | ---: | ---: |
| 512 wrappers | 204 [182–228] | 190 [178–210] | 619,906 |
| 2,048 wrappers | 918 [837–1,193] | 785 [750–825] | 2,488,720 |
| 3,072 exports | 1,010 [968–1,130] | 1,021 [949–1,067] | 2,773,491 |
| 1,536 arithmetic helpers | 1,104 [977–1,128] | 988 [944–1,157] | 2,006,939 |

At 512 and 2,048 wrappers, entry serialization alone took 4.7 [3.9–5.9]
and 57.6 [44.3–77.4] ms before, then 1.5 [1.1–1.7] and 7.5 [7.2–10.9] ms
after. The marginal cost fell from 34 to 4 µs per additional wrapper.
Only the larger wrapper case has disjoint whole-process ranges.
The export-only case saved 41 ms in binding but saw similar variation
in optimizer time.

## Verification

Complete builds with the same frontend emitted identical JavaScript,
maps and IR for each pair. Both images produced the expected values on
the saved runner, matching Node 26.15.0 and Bun 1.4.5. Independent native
builds differed in binary hashes. A separate 256-helper probe forced
collection every eighth export and observed 34 mark-compacts per profile.
Both profiles produced 257, 258 and 259 for `4`, `"9"` and `16` using
`Math.sqrt(x) + Math.abs(-255)` in the last helper. The
[regression test](../../compiler/diagnostics.test.mjs) forces GC between
two emissions and checks that the second call still specializes.

For end-to-end cold and warm comparisons, use the [scaling driver](scaling.py)
with the saved checkpoint name. These runs include all compiler stages
and collect diagnostics separately from build timings.

```sh
./tl benchmark scaling --against speed-base --cases callbacks \
  --helpers 128,512,2048 --rounds 5 --json build-results/wrappers.json
```
