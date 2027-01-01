# Application images

[Architecture](../ARCHITECTURE.md) · [Development](../DEVELOPMENT.md) · [V8 patch](../patches/v8.patch)

The [compiler](../compiler/image.ts) packages a program into `app.tli`.
The runner loads it in a fresh isolate, resolves references and installs
native code. **Only load trusted images.** The image contains executable
code, readable source text and any factory arguments.

The outer `TLIMG` version describes an application. The inner `TLAOT`
version describes one native body. Either is independent of the temporary
[compiler site table](frontend.md#site-table-format).

## Host and installer

The V8 site binder (`turbolight-binding.cc`) reads the
temporary site table and binds predictions to the entry and linked callees.
The emitter (`turbolight-emit.cc`) uses those bindings for
cold compilation, records dependencies and serializes the native section.
Neither translation unit is linked into `tlrun`.

The host and runner share the native format (`turbolight-format.h`),
header validation and symbolic reference definitions. The
installer (`turbolight-install.cc`) resolves references in
the destination isolate and installs code and dependencies. Its layout
cache spans all native sections of a module, or one standalone artifact.
The binary reader (`turbolight-reader.h`) only tracks bytes
and position. Reading a site table or image envelope needs no isolate.

## Application envelope

The writer and reader (`turbolight-aot.cc`) use an eight-byte magic.
The size limit is 256 MiB. The last 32 bytes contain the SHA-256 digest
of all preceding bytes. This detects accidental damage and provides no
authentication.

Single-module images start with `TLIMG001`, `TLIMG002` or `TLIMG003`
followed by six common sections. Each section starts with a little-endian
unsigned 32-bit byte length.

| Section | Contents |
| --- | --- |
| Source | UTF-8 generated module text for source identity, stack traces and function reflection |
| Factory | UTF-8 export name |
| Entry | UTF-8 own data property holding the selected closure |
| Arguments | UTF-8 JSON array passed to the factory |
| Bytecode | V8 eager module code cache including nested functions and constants |
| Native | Existing TLAOT001 code, dependencies, relocations and deoptimization data |

Single-entry compatibility factory images retain v1. Version 2 adds a mode byte (0 for
factory, 1 for direct module), a length-prefixed initializer (empty in
factory mode), a little-endian uint32 helper count and up to 4095 pairs
of length-prefixed UTF-8 names and native bodies. Direct images use
`--module` and `[]` in the factory and arguments sections.

Version 3 has the v2 layout and requires frozen intrinsics. Versions 1 and
2 retain compatibility behavior. Every native section also carries the
profile in bit 3 of its feature flags. Validate the initializer, entry and
helpers against the envelope before application execution. The raw sidecar
loader accepts compatibility bodies only.

Version 4 (`TLIMG004`) stores a synchronous static module graph. The header
contains a profile byte (1 for frozen), the selected UTF-8 entry name and
a module count. Record zero is the entry. Each record contains the generated
filename, source, eager bytecode, a counted vector of target module indices
in V8 request order, the native initializer, and a counted list of local
export slot indices paired with native bodies. Counts and indices are
little-endian uint32. Strings and blobs use the same length prefix as v1.
The limit is 65,535 modules and 4,096 native function bodies per module.

## Loading and initialization

The runner reads and validates the envelope once before isolate creation.
The image selects the snapshot. The loader checks the restored profile
before deserializing bytecode. A missing or mismatched snapshot is an error.
V8 also checks the snapshot checksum and runtime flags in the bytecode
cache. For example, enabling `--expose-gc` can require a different cache.
No external JS, TS, source map or sidecar is needed at runtime.

A separate build process creates the cache with deployment flags. The
loader (`turbolight-module.h`) deserializes it directly.
Incompatible caches fail without a source compilation retry. Each load
creates fresh instances. Graph module origins append the generated filename
to the image path. Single-module images use the image path itself.

* For a graph, the build host and runtime call V8's indexed
  `InstantiateModule` after checking every request against the module table.
  The compiler never evaluates the graph. The runner restores native
  initializers and hoisted functions by local export slot before calling
  `Evaluate` once on the root. V8 determines initialization order, including
  cycles and failures. Re-exports share their defining cells. Imported cells
  relocate through the importing module's regular imports. Namespace objects
  and their maps relocate through immutable module context slots.
  Graph compilation omits the single-module class optimization that
  requires build-time evaluation.

* In single-file direct mode the compiler links the module. V8 creates hoisted functions
  and suspends the initializer before the first application statement.
  The compiler emits that continuation and the selected functions.
  Class specialization can prepare prototypes at build time only when
  the final JavaScript contains exclusively function declarations and
  classes with no executable definition-time expressions. The check
  excludes inheritance, computed names, static members and decorators.
  The runner can defer installation of class-dependent bodies until
  after evaluation.
  TypeScript symbol identities connect direct calls to named declarations.
  The driver follows these edges from the entry and initializer and adds
  reachable exported functions. Private helpers can run in Ignition.
  Indirect calls and aliasing can leave additional functions interpreted.
* For both direct image formats, the runner reads the selected export
  after evaluation and again before each subsequent call. This preserves
  reassignment even when type erasure removes all runtime dependencies.
* Factory mode executes the module and factory both during emission and
  at load. Only use trusted repeatable initialization. The first property
  selects the entry. Additional properties name other closures to install.

## Native references

Relocations refer to closure slots, module cells, bytecode constants and
destination-isolate maps. A captured function's dispatch handle is rebound
using its slot and source extent. A failed helper guard can retire the
helper while its caller stays native. Build-time protector assumptions
are declined so async code can use V8's Promise builtins in the new isolate.

The native header retains the `TLAOT001` magic. Version 1 bodies have no
inlining metadata. Versions 2 and 3 store the distinct inlinee count and
the list of call positions with literal IDs after the literal array.
Repeated calls can refer to the same declaration.

The emitter and installer check each native body's bytecode and source.
V8 supplies a half-open range in UTF-16 code units. Both sides select
that range first, then compute the 64-bit FNV-1a checksum of its UTF-8
bytes, including embedded zeros. The encoder uses a fixed-size buffer
and keeps surrogate pairs together across chunks. A module initializer
covers its full source. Adding a comment outside a helper does not add
work to the helper's source check.

This keeps the existing native layout and ASCII checksums. Recompile
older images that report `Source checksum mismatch` after an upgrade.
Earlier builds applied UTF-16 positions to UTF-8 bytes, which could
select the wrong range after non-ASCII characters. The
[source identity tests](../compiler/source-identity.test.mjs) vary
comments before and inside the selected function while keeping its
bytecode unchanged.

Linked bodies with inlinees or foreign candidates use version 3.
A guard alone can require a foreign reference with zero inlinees. Each export reference stores
the defining image module index before the zero-based export slot and
source extent. This applies to symbolic function and shared metadata
references, closure cells, constant pools and protected deoptimization
literals, including nested bytecode. The loader checks the linked script,
module context, slot and extent before resolving an export. For inlinee
bytecode it also checks the hash, parameter count and frame size. Script
IDs stay local to each isolate. Version 2 references remain relative to
the installing function, including in older graph images. Standalone
bodies with inlinees still use version 2. For a foreign context, function scope,
module cell, namespace slot or map, or captured sibling, an ExportRelative
prefix selects the owning export before decoding the relative reference.
For calls to a private helper in a foreign inlinee, the emitter resolves
the dispatch handle in the defining module's context and encodes the
helper as a sibling of the owning export.
The loader accepts only these inner tags and creates cold closure feedback
arrays on demand.

The loader resolves BigInt literals, tagged template descriptions and
class, block and catch scopes by index in the defining function's bytecode
constant pool. For inlined code the reference also identifies the owning
export. The loader checks the index and expected constant kind, including
the scope type. It resolves context maps in the receiving isolate.

The serializer can resolve an inlined constant only when it can identify
the owning bytecode. Cross-function references use a linked module export.
If the owner cannot be resolved, emission fails.

An installed body also carries the safepoints, exception handling and
deoptimization translations needed for recovery. For the optional
protected literal and relocation records that identify individual argument
checks, see [invocation-only deoptimization](recovery.md#invocation-only-deoptimization).
