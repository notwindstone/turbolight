# Turbolight architecture

Turbolight compiles TypeScript and JavaScript modules ahead of time on Linux
x64. The build host uses TypeScript predictions to choose fast paths in V8.
The deployed runtime can run the first call in optimized code. It has no
optimizing compiler to replace code that fails later.

[Build and debug](DEVELOPMENT.md) · [Current work](ONGOING.md) · [Proposals](ROADMAP.md) · [Measurements](PERFORMANCE.md)

## From source to a running function

```text
Build    TypeScript program
           ├─ emitted JS → V8 parser → Ignition bytecode ──┐
           └─ predictions and source maps ─────────────────┤
                                                           ↓
              native code ← Turboshaft ← TurboFan ← bound operations
                   │
Image           app.tli  (native code, JS, bytecode and metadata)
                   │
Runtime          tlrun → validate → restore realm → link → install
                                                             │
                              module initialization and JS calls
                                         ↙              ↘
                                  native code  ⇄  Ignition
                                         ↘              ↙
                                    V8 builtins, heap and GC
```

1. **Check and emit.** The [frontend](compiler/frontend.ts) selects the
   [standard library](docs/frontend.md#program-identity), checks the project
   and uses the same checked program for JavaScript, source maps and predictions.
   The [driver](compiler/compile.ts) passes each module's temporary site table
   to `tlcompile`. The driver also obtains an eager bytecode cache in a
   separate process with [deployment flags](compiler/flags.ts). The host
   reads its profile once from the environment the driver constructs.
2. **Bind.** V8 links module cells. The host checks each prediction against
   the actual function and Ignition instruction. A [binding session](docs/frontend.md#linked-bindings)
   shares verified offsets, feedback slots, literal layouts and module loads
   across the native bodies emitted by one isolate. Large unevaluated
   programs can use [several isolates](docs/frontend.md#parallel-native-emission)
   with disjoint outputs. Once candidates are
   finalized, graph passes can look up declarations by function identity or
   by referring script and signed load. Ambiguous sites keep
   ordinary JavaScript behavior.
3. **Optimize.** TurboFan builds a graph with control, effects and frame
   states. Each emission owns its handles, guards, field demand and private
   calling conventions. Two callers can use different subsets of a helper's
   result. The host can specialize linked calls, fields and arithmetic.
   Turboshaft can prove loop bounds, generate alternative loops and pack
   independent operations into SIMD instructions. V8 emits x64 code.
4. **Package.** The [image writer](compiler/image.ts) combines source,
   bytecode, native bodies, symbolic references and recovery metadata.
   The image can move between processes with compatible builds and CPUs.
   Heap addresses from the build process have no meaning in the destination.
5. **Install and run.** The [runner](runtime/main.cc) selects the image's
   snapshot, checks compatibility, resolves references and registers
   dependencies in the new isolate. For a static graph it installs hoisted
   functions and initializers before V8 evaluates the root. Repeated calls
   on one instance share module state and read the current entry binding.

## How predictions guide optimization

```ts
export function run(x: unknown) {
  return (x as number) + 1;
}
```

The assertion disappears during emit. It suggests a Number fast path for
`+`. On `run(1)` a successful check permits unboxed addition. On `run("4")`
the original operation concatenates and returns `"41"`. On an object it
may invoke user code or throw. This site can [merge the generic result](docs/recovery.md#local-fallback-for-binary-operations)
back into the native graph. A subsequent `run(2)` can still take the fast path.

Three questions govern every specialization.

| Question | Example |
| --- | --- |
| What does the checker predict? | A property has type `number`. |
| What can the optimizer establish here? | A checked map and descriptor identify a data field. A call through an alias can invalidate that fact. |
| How can the value be stored? | A proven Number can live in a Float64 register, a tagged slot or, with sufficient range information, an integer register. |

Constants and control-flow proofs take precedence over conflicting
predictions. A guard must dominate the operations that depend on it.
A dependency must remain valid in the destination isolate. Freezing
intrinsics alone proves neither receiver layout nor absence of side effects.

## Failure and recovery

A **miss** means a particular check failed. A **deoptimization** reconstructs
execution state for a continuation, usually in Ignition. **Retirement**
removes optimized code from future dispatch. These events can occur
independently. The runtime never recompiles or reinstalls retired code.

| Situation | How execution continues |
| --- | --- |
| Eligible addition, comparison or private scalar call misses | Execute ordinary JS with the evaluated operands or captured target and arguments. |
| A loop fails a range or overlap check | Enter the scalar loop with the current counter and accumulator. |
| A closed computation exhausts private storage | Discard unpublished work and run the original graph from the proven restart point. |
| An identified direct numeric argument fails an eligible eager check | Reconstruct this invocation in Ignition. The entry can remain installed. |
| A dependency breaks or recovery requires suspended borrowers | Invalidate affected code and resume at the appropriate eager or lazy continuations. |

**Preserve every observable effect exactly once.** A completed getter,
conversion or store cannot run again on fallback. Aliases must still refer
to one object after materialization, including on exception paths.
The runtime retains the managed heap and GC for initialization, generic
operations, dynamic code and recovery.

## Execution contracts

- The default **frozen** realm locks standard intrinsics. Strict assignments
  to frozen properties can throw. `--compat` selects ordinary mutable
  intrinsics. Both profiles allow own-property overrides where JS permits
  them, accessors, proxies and observable coercion.
- **Module mode** follows synchronous relative imports and re-exports,
  including cycles. Emitted `import()` and top-level `await` are rejected.
  **Factory mode** executes trusted single-module initialization during
  both compilation and loading to discover closures.
- **Deployment** supports mixed native and interpreted calls, dynamic
  `eval` and `Function` through Ignition, and Promise microtasks. It has
  no host event loop. Load only trusted images. Their checksum detects
  accidental damage and provides no authentication.

## Subsystem guides

| Guide | What it explains |
| --- | --- |
| [Compiler diagnostics](docs/diagnostics.md) | Phase boundaries, query counts, binding identities and native emission events |
| [Frontend and binding](docs/frontend.md) | Source identity, checker queries, site tables, layout predictions and live module bindings |
| [Calls and objects](docs/calls.md) | Inlining, private signatures, field demand, aliasing, writeback and deferred publication |
| [Recovery](docs/recovery.md) | Local and regional alternatives, direct argument exits and coordinated deoptimization |
| [Loops and storage](docs/loops.md) | Collection fusion, typed indices, private buffers, overlap proofs and SIMD |
| [Application images](docs/images.md) | Image versions, native sections, relocation, validation and module initialization |
| [Runtime](docs/runtime.md) | Profiles, deployment components, reusable regions and startup layout |

V8 filenames in the guides refer to the [patched checkout](DEVELOPMENT.md#engine-checkout-and-patches).
The parent repository tracks the [patch](patches/v8.patch) and
[revision](v8-pin.json). Search the patch for a filename or symbol when
reading without a local V8 checkout.
