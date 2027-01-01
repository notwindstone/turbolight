# Frontend and bytecode binding

[Architecture](../ARCHITECTURE.md) · [Development](../DEVELOPMENT.md) · [V8 patch](../patches/v8.patch)

The [frontend](../compiler/frontend.ts) predicts which operations are worth
specializing. The host checks those predictions against the actual code.
A source span identifies a candidate operation. Only a specific bytecode
body and instruction offset identify where it will execute.

## Program identity

The frontend uses the Go-based TypeScript compiler through the
`typescript/sync` and `typescript/ast` APIs. We pin TypeScript 7.1.1-rc
because the native API is still changing. See [frontend setup](../DEVELOPMENT.md#tools-and-frontend)
for the required platform binary.

The [compiler configuration](../compiler/tsconfig.json) applies to the
frontend. Direct mode uses `compileProgram` and factory mode uses `compileUnit`.
Both create a fresh TypeScript program and check all project files
strictly. The [standard library check](../compiler/standard-library.ts)
recognizes the exact ES2023 full declaration set tested with this pin.
The compiler still reads those declarations for types and checks their
content digest. It can omit their internal semantic checks when all
project files are external TypeScript modules without namespaces or
global augmentations. Scripts, JavaScript, project declaration files,
other library sets and potential global changes use full checks. This
keeps diagnostics whose source location is inside the standard library.

For isolated modules the first program starts with ES2023 and ScriptHost.
ScriptHost augments `Date`. The browser files in the full library
declare 2,071 global names, of which only `ImportMeta` also occurs in the
base declarations. A [test](../compiler/frontend.test.mjs) checks the
index against every top-level declaration in the pinned library AST.
The digest covers all the files, including the omitted declarations.

The compiler walks the decoded project trees, including type-only imports,
before accepting that smaller scope. An identifier matching a browser
global, a reference to `globalThis` or a meta property such as `import.meta`
requests the full library. Property access names such as the `length` in
`xs.length` do not resolve in global scope. A shadowing local declaration
can trigger an unnecessary retry. Any failed isolation check or diagnostic
also retries with the full scope, preserving spelling suggestions and
errors involving browser types. No program survives the invocation.

Direct mode follows only static requests that survive
JavaScript emission. It uses TypeScript bundler resolution with JavaScript
enabled, including extensionless paths, directory indices and TypeScript
sources referenced by JavaScript extensions. Only relative requests resolving
to executable .ts, .mts, .js or .mjs sources are supported. A resolution
to a declaration alone cannot provide runtime code. Both modes reject
dynamic `import()` in emitted code, including inside nested functions.
Type-only queries are erased before this check.

Canonical real paths assign graph indices before traversal. Distinct files
with identical contents keep separate state. The frontend rewrites emitted
requests to explicit relative .mjs filenames and adjusts generated source
map columns before binding optimization sites. Node, Bun and Turbolight
therefore execute the same emitted files. All type and symbol queries use
the same TypeScript program. The frontend resolves
declaration handles while the session is live and closes it even on errors.

[Native queries](../compiler/typescript.ts) cross a process boundary.
Once emit has identified the runtime graph, the frontend batches symbol,
export and operand requests across up to 128 modules, closing a batch
when it reaches 256 Ki UTF-16 code units. A single large module can exceed
that size. Keys are checker symbols and AST nodes from this program.
Site binding uses the local decoded JavaScript tree after closing the
remote parser. Rewritten text needs a new tree.
TypeScript formats distinct operand types in
batches of up to 256. For arithmetic updates to a simple identifier, an
exact `number` or `string` declaration supplies a speculative operand
prediction. The lookup uses symbol identity, including for captured locals.
The operand label can therefore describe the declaration even where a
flow-sensitive query would narrow it to a literal. Union types and other
updates still use location queries. These predictions stay separate from
the location types used by layout and escape analyses. Strict checking
still runs on every input. See [phase measurements](diagnostics.md).

The frontend checks library provenance from the
declaration's file metadata, avoiding a transfer of the entire library
syntax tree. Parsing emitted JavaScript for [site binding](../compiler/sites.ts)
uses the same API session. Each temporary source file releases its server
lease after decoding. The session closes before either V8 process starts.
Source positions remain UTF-16 offsets.

`--module` accepts `.js` and `.mjs` through `allowJs`.
The checker can infer predictions without annotations. Both frontend modes
reject reported semantic errors in [`checkProgram`](../compiler/frontend.ts).
An unpredicted operation can still execute in a native function.

## From source spans to bytecode

TypeScript spans count UTF-16 code units from zero with an exclusive end.
[The site mapper](../compiler/sites.ts)
matches exact TypeScript source-map segments to the emitted JS syntax tree.
The end of a binary expression's left operand identifies its operator even
when the operator has no map segment. The build driver writes a temporary
table per module. The compiler host consumes it during emission and the
driver deletes it. Application images have an independent format.

V8 compiles Ignition bytecode with source positions before any call to the
target. It checks the module, function extent, opcode and keys, then binds
predictions to the live SharedFunctionInfo and instruction offsets for the
current build. An immediate Star instruction links a literal to
its receiver register for positionless field definitions. The reducer
verifies the actual literal producer and ordered boilerplate. Reducers that
only see feedback slots use a unique slot-to-offset mapping. Ambiguous
slots or missing matches lose specialization. No sample values are read
from the slots. Set `TURBOLIGHT_TRACE_HINTS=1` during compilation to inspect
bindings and missed JS positions. The [text adapter](../compiler/legacy/extract_hints.ts)
remains available for the older in-process comparison tests.

An ambiguous prediction can be dropped while keeping generic JS code.
A malformed table fails validation. The host never substitutes training
samples for a missing proof.

## Site table format

All integers are little-endian u32 values.
Strings have a u32 byte count followed by UTF-8 bytes. Positions count
UTF-16 code units in the emitted JavaScript. The four-byte magic is
`TLSC` when call hints are enabled and `TLS1` for operations alone.

| Order | Fields |
| --- | --- |
| Header | Magic, exact module source string, operation count |
| Each operation | Function end, JS position, operation string including any property and layout prediction |
| TLSC only | Mode string (`inline`, `unboxed` or `tagged`), field pruning flag (0 or 1), declaration count |
| Each declaration | Generated function end, parameter prediction string with one `D` for each predicted Number and `T` for each other parameter |

The frontend supplies up to 4,096 exported function declarations with
parameters and matching source positions, independently of native entry
selection. This lets a call through a local alias use the same prediction
as a direct call. Missing predictions keep the ordinary calling convention.

The reader requires an exact source match, valid lengths and no trailing
bytes. It rejects duplicate declaration ends, unknown prediction codes
and retired formats TLS2 through TLSB that carried executable plans.
A declaration with the wrong arity cannot specialize. Rebuild the
frontend and host together when changing this contract.

The wire format stays independent of internal representations. The reader
decodes the mode into `TurbolightCallMode`. After discarding ambiguous
operations the binder splits callback name lists once per verified bytecode
body. Only an emission can resolve these names to live functions.

## Parallel native emission

`--jobs 1` through `--jobs 4` set an upper bound on native isolates.
The default is the available CPU count capped at four. For a standalone
module with at least 255 selected entries the compiler can split the
initializer and functions between isolates. Graphs with at least 128
modules split at module boundaries. The [partitioner](../compiler/parallel.ts)
uses the number of sites and calls to estimate work. A dominant caller
can reduce the number of workers. The thresholds amortize parsing and
linking, which each isolate performs independently.

All isolates use the same input files and link before evaluation. A binary
mask selects the output files owned by each isolate. The host validates
the entire standalone export list even for a partial write, so duplicate
closure aliases still fail. Only the main isolate writes the graph manifest,
after receiving a completion message from every worker. An error terminates
the remaining workers before output cleanup. Packaging keeps the original
entry, function, module and slot order.

Factory discovery and class preparation that needs evaluation use one
isolate. So do older hosts and builds with `--explain`, `--diagnostics`
or hint tracing. These traces describe a single ordered compilation.

## Linked bindings

The build host and installer index the linked modules in image order.
Script IDs support lookup within the current isolate. Each signed, one-based
module load belongs to its referring module. A positive index addresses
a local export and a negative index addresses an import. V8 has already
resolved aliases and re-exports by linking their cells. The host checks
that an imported cell belongs to the target function's defining module
and records its zero-based local export slot and source extent. Several
bindings can reach one declaration. The closure remains a separate runtime
value whose identity the caller must guard or prove.

`TurbolightBindings` lives for one synchronous batch. A linked graph
shares it across modules. A standalone direct module shares it across its
initializer and selected exports. The host reads and verifies each script's
site table on first use. Script ID and SharedFunctionInfo ID identify the
verified bytecode within this isolate. The initializer and last declaration
can share an end position, and identical text can belong to different
scripts. Imported functions use a per-module slot index followed by an
identity check against the actual linked cell.

| Lifetime | Data |
| --- | --- |
| Batch | `TurbolightBytecode` holds verified operations, feedback slots, literal layouts, signed loads and frame eligibility. These records contain no V8 handles. |
| Frozen batch | Persistent handles root the native context and its resolved intrinsics across emissions. Each emission verifies isolate and context identity. |
| One emission | `TurbolightFunction` pairs those facts with rooted closures, binding identities and the caller's private signature. |
| One graph | `TurbolightSites` indexes those functions and owns graph nodes, maps, expansion budgets and backend labels. |

The binder grows local and imported candidate vectors before moving them
into `TurbolightSites::Finalize`. Only then does it index candidate addresses.
The owner cannot be copied or moved and exposes read-only candidate lists.
`ForLoad` serves both graph building and object analysis. `CallTargets`
keeps named callback candidates local to the referring script and preserves
the original first-match order and four-target limit.

The host considers all direct loads. It follows further loads for potential
inlinees within a bytecode budget, charging the full caller body before
queuing its children. Local closed groups have their own size limits.
With `--no-inline`, imported callees do not trigger a transitive walk.
A target beyond the budget can still run through an ordinary JS call.
Factory mode discovers closures individually and uses separate sessions.

In [structured diagnostics](diagnostics.md) and `--explain`,
`decoded-module` and `bound-function` count actual table
decodes and bytecode bindings. Each `root=… binding=…` line records a
candidate visit for one emission. For example, `binding=1:-1 declaration=2:0`
means the first import of module 1 resolves to the first local export of
module 2. These visits can repeat when several graphs inline the same
helper. See the [scaling experiment](../benchmarks/optimization/SCALING.md).

The [call optimizer](calls.md#linked-calls) separately establishes whether
a particular binding can change. The [image](images.md#native-references)
records the defining module for references that cross script boundaries.

## Layout predictions

An interface describes accessible properties. It can admit additional
keys, a different field order or an accessor. Allocation order, prototype,
element kind and property attributes all matter to the physical layout.

The frontend collects plain-object layouts from executable modules before
resolving field predictions. Named interfaces and aliases use the TypeScript
declaration's source file ID and node index within this program. Structural
matching uses field names and representations when no declared producer
is available. A deferred literal materializes with tagged fields. The
frontend predicts both the ordinary and tagged layouts for readers of
escaped aliases. When an inferred literal reaches a parameter whose
summary includes publication, its layouts also contribute to the
parameter's declared type. This works even if a separate producer already
supplies a layout for the same declaration. A type-only import can supply
declaration identity without adding a module to the image. All layouts
remain speculative.

After [escape summaries](../compiler/escape.ts) reach a fixed point,
the [layout pass](../compiler/layouts.ts) indexes producers and resolves
the field accesses recorded during module analysis. The selector requires
a producer for every union arm. It counts distinct layouts across arms
and accepts up to 64. Above four, they must agree on field offset and
representation. Selection uses ordered fields and their representations
directly. Allocation hints and receiver predictions use the same encoder.
A field access still checks the real receiver and descriptor or uses
valid dependencies.
Descriptor changes can invalidate code even when the map identity survives.

## Logical objects in the frontend

The version 2 `virtualObjects` table in `module.ir.json` describes source
sites. Each ID indexes a literal in one module. Ordered keys and prototype
identify a shared shape. Each initializer has a span and a type prediction.
The [source index](../compiler/virtual-objects.ts) records immutable aliases,
loads, stores, returns, direct call arguments and possible escapes for
diagnostics and layout predictions. These records cannot authorize
elision, replay or reconstruction of an initializer.

The host follows the linked function's Ignition registers and accumulator.
Its literal boilerplates supply the property order and static values.
Each dynamic definition supplies a value at its own bytecode offset.
A private call can qualify even when the frontend has no literal hint,
for example when the keys are quoted. TurboFan owns the dynamic identities,
effect chain, frame states and final allocation elimination.

## Built-in effects

The [frontend summaries](../compiler/builtins.ts) record conditional
effects and source spans in `module.ir.json`. A TypeScript library signature identifies a candidate.
The optimizer must independently prove or guard every precondition.
Freezing `Array.prototype.map` still leaves receiver overrides, proxies,
species constructors and callbacks to account for. The callback receives
the array and can retain it. For an ordinary writable array using the
original `push`, inserted objects become reachable through the receiver.
Both summaries remain diagnostic until those receiver checks exist.

See [field demand](calls.md#field-demand) for the separate host analysis
that decides which values a private call actually transfers.
