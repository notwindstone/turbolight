# Compiler diagnostics

[Development](../DEVELOPMENT.md#development-workflow) · [Frontend](frontend.md) · [Benchmark guide](../benchmarks/optimization/README.md#compiler-phase-profile)

Use `--diagnostics` to investigate one build. The driver writes
`diagnostics.json` beside `app.tli` in a new directory. The application
image and deployment files do not depend on that report. Use `--explain`
separately or alongside it for a human-readable optimization trace.

```sh
./tl compile --diagnostics benchmarks/trees/fixture.ts --module run '[]' build-tree-profile
python3 -m json.tool build-tree-profile/diagnostics.json
```

For a reproducible sweep, run `./tl profile --resume`. It keeps the
declarations and native function count fixed while varying the number
of calls to one helper or to distinct helpers. It checks emitted output
against Node and Bun, verifies the requested native entries and checks
the runner's inline count. Use an ordinary [paired scaling run](../benchmarks/optimization/README.md#binding-and-image-loading)
for end-to-end performance. Profiling enables extra TypeScript requests,
clock reads and file writes. Diagnostics, explanations and hint tracing
also disable [parallel native emission](frontend.md#parallel-native-emission).
Use `--jobs 1` on an ordinary build to isolate tracing overhead.

## Reading version 1

`elapsedMs` covers the driver's image build, from the start of the frontend
through packaging. It excludes Node startup and reading and writing the
final report. `modules` counts emitted source files. Each entry in
`phases` gives cumulative `ms`, `calls` and `items`. For a batch of types,
one call can include hundreds of items. A phase with no work can be absent.

| Phase | Includes |
| --- | --- |
| `frontend` | TypeScript program, diagnostics, emit, prediction and escape analysis, graph traversal and rewriting |
| `sites` | Mapping predictions to generated JS and writing compiler inputs |
| `cacheProcess` | Full deployment-compatible bytecode host process |
| `nativeProcess` | Full optimizing host process, including link and all emissions |
| `package` | Reading native sections and encoding the application image |

The nested phases `program`, `check`, `emit`, `symbols`, `types` and
`typeNames` are already included in `frontend`. The first two include any
retries with the [full library](frontend.md#program-identity). The last three cover the
[module query adapter](../compiler/typescript.ts). Other checker requests
such as structural layout analysis also contribute to the TypeScript API
totals. `typescript` reports the main API session's request count,
round-trip time, server processing time, estimated transport overhead,
bytes and AST counts. These overlap with the phase timers.
`reusedUpdates` counts arithmetic update operands for which the planner
reused a primitive declaration prediction instead of requesting another
location type. It measures avoided queries, independent of which bytecode
operations eventually specialize.

`native` breaks work inside the optimizing host into three cumulative
durations. `bindMs` includes bytecode preparation, site binding, owner
verification and feedback preparation. `optimizeMs` covers synchronous
TurboFan compilation. `serializeMs` includes checking the compiled code
and writing its artifact. Process startup, parsing and module linking
remain outside these per-body timers. `bodies` includes module initializers.

## Engine events

The [driver](../compiler/compile.ts) gives only the optimizing host a fresh
event file. The host appends newline-delimited numeric records across
synchronous emissions. The [reader](../compiler/diagnostics.ts) checks
event kinds, exact field sets and the expected body count before publishing
the report and removing the temporary file. A host predating this protocol
can still compile without `--diagnostics`.

The [shared schema](../compiler/diagnostic-schema.json) defines the report
version, phase names and event fields. Each event carries a string `kind`
and the listed integer fields. Both `int` and `uint` must fit the JavaScript
safe integer range. A `uint` must also be nonnegative. TypeScript derives
its event and phase types from these definitions. The [Python reader](../benchmarks/optimization/diagnostic_schema.py)
checks structured events before the scaling and profile tools count them.
The profile tables use the schema's phase labels in declaration order.

When changing `v8/src/compiler/turbolight-diagnostics.h`, update the schema
alongside the writer. Run `./tl verify --test diagnostics` to build the host
and [exercise every declared kind and phase](../compiler/diagnostics.test.mjs).
The test compiles direct calls and named callbacks to cover both inlining
and export indexing. The C++ writer needs no schema file at runtime.

| Event kind | Interpretation |
| --- | --- |
| `decoded-module` | First accepted site table for `module` in this binding session |
| `indexed-exports` | Scan of `slots` local export cells for named callback candidates in `module` |
| `bound-function` | First verified bytecode for `id` in `script` during this session |
| `binding` | Emission rooted at `root` reached the signed load `caller`, `operand`, resolving to `module`, `slot`, `start`, `end` with `predictions` verified offsets |
| `inline` | Native `owner` in `root` includes function `id` in `module` |
| `emission` | Completed native body `id` with `bindNs`, `optimizeNs` and `serializeNs` |

Script and shared function IDs are local to the host process. Module
indices and declaration slots start at zero. A standalone script uses
module zero. [Signed load operands](frontend.md#linked-bindings) start at
one for local exports and minus one for imports. Factory closures can
use separate binding sessions. A binding candidate can be rejected by
the optimizer or fail a guard at runtime. Use the [execution trace](../DEVELOPMENT.md#reading-a-trace)
to establish what ran.
