# Ongoing work

## Interactive Ninja selection

**Status** — Complete. Verified Bash selects Ninja 1.12.1 inside the checkout
and restores the previous PATH on exit. All seven build tests passed.
Gemini 4 Neon found no blockers. Keep using the build driver in scripts.

## Incremental builds

**Status** — Complete. Both graphs rebuilt with Ninja 1.12.1. Repeating
the build did no work. All six build tests, 232 compiler tests and 1,201
differential cases passed. Gemini 4 Neon reviewed the changes and verified
the fix for implicit library dependencies.

**Next step** — Use [the build driver](ARCHITECTURE.md#incremental-builds)
for M2. Recheck Ninja and log versions on the next V8 pin update.

## Unit-step typed-array SIMD

**Status** — Complete. Gemini 4 Neon found no correctness blockers.
All 232 tests and 1,201 differential cases passed. The [measurements](benchmarks/optimization/RESULTS.md#descending-simd-and-float64-counters-64b4)
cover both reverse loops and instruction counts across 26 kernels.

**Follow-up** — Keep affine SIMD separate. Start with contiguous translations
such as `out[base + i]`. Reuse the scalar range proof and derive byte ranges
per access before checking overlap. Interleaved loads need a different
lane schedule. M2 is underway.

## M2 — Cross-module optimization

**Status** — In progress. The [numeric baseline](benchmarks/optimization/RESULTS.md#m2-numeric-chain-baseline)
at `260fca1` shows two inlinees within one file and zero through direct
imports or a barrel. Both graphs take about 16 times as long in steady
state. Confirmed both callers use import index `-1` in V8 bytecode.
All 236 tests and 1,209 differential cases passed, including relocated
graphs and private state updates across a numeric misprediction. Gemini
4 Neon found no blockers in the baseline. Foreign inlining is pending.

**Goal** — Splitting equivalent code into modules should preserve steady-state
throughput and allocation behavior wherever the same optimizations apply.
Extend the existing TurboFan and Turboshaft paths so they can use facts from
the linked program.

**Next step** — Pass the indexed linked graph and per-module sites tables
to target discovery. Track each referring module and signed cell index
separately from the defining function. Use `chain-direct` and `chain-barrel`
to drive M2.1–M2.3 together. Require two entry inlinees once foreign
relocation and deoptimization work, keeping the no-inline controls at zero.

### Starting point

M1 resolves relative synchronous ESM at build time and packages per-module
source, eager bytecode, native initializers and bodies of hoisted exports
in one `TLIMG004` image. V8 links the graph before native installation. The
runner evaluates the root once and reads the live entry for each call.
Graph compilation never evaluates application initializers.

[Existing inlining](ARCHITECTURE.md#inlining-linked-module-functions) follows
linked functions within one script and module context. Imported calls use
ordinary JavaScript dispatch. M1 already relocates imported cells and
namespace slots relative to the compiling function. M2 must also handle
inlined functions that reference state private to a different module.

For example, consider this call chain.

```ts
// scalar.ts
export function square(x: number) { return x * x; }

// math.ts
export { square as sq } from "./scalar";

// geometry.ts
import { sq } from "./math";
export function lengthSquared(x: number, y: number) {
  return sq(x) + sq(y);
}

// main.ts
import { lengthSquared } from "./geometry";
export function run(x: number, y: number) { return lengthSquared(x, y); }
```

The optimized numeric path should be able to compute `x * x + y * y` with
the necessary guards. Both callers can load import slot `-1` and mean
different functions. The barrel should add no call overhead. Its effects
and dependencies still participate in normal ESM evaluation.

### First release — M2.1 through M2.3

Ship these steps together. The first useful result is a standalone image
that actually inlines an imported function and can safely resume in Ignition.

#### M2.1 — Linked program identities and predictions

- [ ] Give the build host and installer access to the indexed module graph.
  Use the image module index for instance identity. Identical source text,
  export names or source offsets can occur in different modules.
- [ ] Distinguish a function declaration from the mutable location used to
  reach it. A proposed `FunctionRef(module, declaration)` identifies a body.
  For hoisted exports, encode the defining module, local export slot and
  source extent. A `BindingRef(module, signedCellIndex)` identifies a load
  in the referring module. Keep runtime closure identity separate.
- [ ] Follow V8's linked cells. Positive indices address local exports and
  negative indices address imports. Named imports, aliases, defaults and
  star re-exports already resolve through V8. Multiple loads can reach one
  defining cell. Retain each load's provenance while deduplicating function
  analysis and terminating cycles. Preserve link errors for ambiguous exports.
- [ ] Resolve predictions using the defining module's validated `.sites`
  table and the function's bytecode. Start sharing plain-object shape
  predictions across modules, including imported interfaces and type aliases.
  Preserve structural matching where appropriate. Qualify declaration keys
  and keep type-only dependencies out of the executable graph.
- [ ] Audit every consumer of the current flat callee list. Keep private
  closed groups, scalar calls and unboxed calls local until each supports
  foreign owners. An imported candidate must never reuse an unrelated
  local specialization with the same slot number or function name.

#### M2.2 — Native references and deoptimization

- [ ] Carry graph ownership through native emission and installation.
  Version changed native encodings explicitly. Keep existing image and
  native body readers compatible where their layouts are unchanged.
- [ ] Relocate foreign module contexts, cells, functions, shared function
  metadata, dispatch handles and namespace objects/maps. Resolve private
  context slots, closure feedback cells, scope information, literal pools
  and nested bytecode relative to their actual owner. Check cold callees
  whose closure feedback arrays have yet to be allocated.
- [ ] Extend protected deoptimization literals, inlinee records and call
  positions. Validate module and slot bounds, declaration extent, bytecode
  identity, parameter count and frame size before installing code. Reject
  corrupt references. Never serialize process-local pointers.
- [ ] Reconstruct every inlined frame with its own context, bytecode,
  arguments, locals, continuation, exception handlers and virtual objects.
  Preserve aliasing, completed effects and pending work. Check ownership dependencies before
  inlining. Retain the ordinary call if a foreign reference cannot be
  represented. Waiting until emission would fail the entire artifact.

#### M2.3 — Guarded inlining

- [ ] Begin with direct loads of linked, hoisted function declarations.
  Follow transitive calls through aliases and barrels. Keep TurboFan's
  standard size and recursion limits. Respect `--no-inline` and the existing
  cold compilation model without training calls.
- [ ] Guard the captured callee at the original call checkpoint. In
  `f(swapF())`, the current call uses the value loaded before `swapF()`.
  A failed guard must resume with that value and the evaluated arguments.
  Subsequent calls must see the replacement.
- [ ] Keep guards for mutable exports, including reassigned function
  declarations. Never treat a TypeScript prediction or an uninitialized
  lexical cell as a constant. Preserve temporal dead zones and cyclic
  initialization. For namespace calls, preserve receiver semantics and
  use ordinary dispatch until the lookup and call are proven safe.
- [ ] Expose enough diagnostics to identify the calling module, defining
  function, successful inline or reason for declining. Verify actual
  inlinees in the installed artifact, including after relocating the image.

### Later milestones

| Step | Work and completion criteria |
| --- | --- |
| M2.4 — Interprocedural analysis | Propagate shape, field representation, parameter, return, mutation and escape summaries across the linked call graph. Handle recursion conservatively. Invalidate facts across effects. Use guards or validated dependencies for speculative predictions. |
| M2.5 — Private specialization | Let inlining expose allocations to escape analysis. Extend private scalar and unboxed calls to eligible non-inlined functions, including aggregate arguments and multiple scalar returns. Preserve generic JavaScript entries and reconstruct objects on fallback. |
| M2.6 — Guard optimization | Measure remaining guard costs. Eliminate or hoist checks only with proofs of initialization, binding stability and effect safety. Account for direct eval, cycles, indirect writes and observable coercions. |

For M2.5, use private image metadata for specialized entries. Graph builds
currently disable synthetic scalar exports because namespace reflection
and `export *` would expose them. Migrate single-module helpers to the
same representation. A useful test is `magnitudeSquared({ x, y })` with
the consumer in another module. Verify allocation elimination for eligible
inlined and non-inlined calls and correct materialization after a failed
guard. Before allowing borrowed representations across modules, generalize
caller reconstruction to track the affected frames across script boundaries.

The design review favored early shape propagation and keeping identity
guards until measurements justify more complex proofs. Guard costs and
the performance targets below remain unmeasured.

### Implementation map

| Area | Starting points |
| --- | --- |
| Frontend and compiler host | [frontend.ts](compiler/frontend.ts) owns per-file shape maps. [sites.ts](compiler/sites.ts) generates predictions and scalar siblings. [compile.ts](compiler/compile.ts) passes one sites path per emission. |
| Linking and target discovery | [source-text-module.cc](v8/src/objects/source-text-module.cc) links imports. [turbolight-binding.cc](v8/src/compiler/turbolight-binding.cc) currently follows positive indices and filters foreign scripts and contexts. [turbolight-hints.cc](v8/src/compiler/turbolight-hints.cc) maps predictions to functions. |
| Guards and specialization | [bytecode-graph-builder.cc](v8/src/compiler/bytecode-graph-builder.cc) matches bare cell indices. Audit [closed groups](v8/src/compiler/turbolight-closed.h) and [native context specialization](v8/src/compiler/js-native-context-specialization.cc) for local ownership assumptions. |
| Image and native code | [image.ts](compiler/image.ts), [graph loader](v8/src/compiler/turbolight-module.h), [AOT interface](v8/src/compiler/turbolight-aot.h), [native format](v8/src/compiler/turbolight-format.h), [emitter](v8/src/compiler/turbolight-emit.cc) and [installer](v8/src/compiler/turbolight-install.cc). Start with `WriteExport` and `ReadExport`. |
| Private call deoptimization | [runtime-compiler.cc](v8/src/runtime/runtime-compiler.cc) currently stops `MarkTurbolightCallers` at a script boundary. Preserve the limits on which activations can borrow state. |

### Verification and release criteria

Extend [module tests](compiler/modules.test.mjs) and the [differential
fixtures](compiler/differential/programs.mjs). Cover both default and
`--compat` profiles. Keep intrinsic assumptions profile-specific.

- [ ] Compare direct, aliased, default and multi-barrel imports. Assert
  transitive inlining with repeated slot numbers, same-named declarations,
  repeated calls and cyclic or recursive graphs.
- [ ] Exercise target replacement before the call, during argument evaluation
  and between calls. Include throwing arguments, early lexical reads,
  initializer failures and diamond dependencies with observable effects.
- [ ] Force a prediction failure inside an inlined foreign function after
  updating its private state. Verify the effect happens once, the correct
  handler runs, and subsequent calls observe the right values. Include
  nested closures, namespace reads, captured locals and a three-frame chain.
- [ ] Test unsupported cases, cold installation, corrupted ownership
  references and relocation with only `app.tli` present. Check the entry
  tier, inlinee count, feedback state and unchanged bytecode.
- [ ] Run the following from the repository root with the patched compiler
  host and runner rebuilt. Follow [AGENTS.md](AGENTS.md) for patch export,
  pinned-revision verification and Gemini 4 Neon implementation review.

```sh
node_bin=tools/node-v26.15.0-linux-x64/bin/node
"$node_bin" compiler/node_modules/typescript/bin/tsc -p compiler --noEmit
"$node_bin" --test compiler/*.test.mjs
"$node_bin" compiler/check-differential.mjs
bash compiler/verify_native_artifact.sh
python3 benchmarks/optimization/run.py
```

### Measurement plan

Compare single-file, direct-import and barrel layouts of equivalent numeric
chains, vector arithmetic, temporary object arguments, aggregate returns,
nested loops, typed arrays, mutable targets and recursion. Extend the
[optimization suite](benchmarks/optimization/) for missing layouts. Include
`--no-inline` controls to separate inlining from private calling conventions.

Compare M1, the previous compiler and the candidate. Run the same emitted
JavaScript on Node and Bun and include equivalent Go implementations.
Pin and report versions for controlled runs. Refresh stable releases for
publication. Report steady-state throughput separately from compilation,
startup and first-call latency. Record native code size, inline counts and
managed allocations. Treat unknown allocation samples as inconclusive.

**Proposed target** — Within 5% of equivalent single-module throughput and
matching allocation behavior for fully optimized hoisted numeric and
plain-object workloads, including barrel variants. Measure mutable targets
separately. Cross-module classes, dynamically initialized function expressions
and non-inlined aggregate calls are outside the first release target.

### Outside M2

Package and application tsconfig resolution, CommonJS, dynamic imports,
top-level await, whole-program tree shaking, lazy initializer execution
and general build-time execution of application code are separate projects.
