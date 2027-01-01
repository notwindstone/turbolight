# Runtime and execution profiles

[Architecture](../ARCHITECTURE.md) · [Development](../DEVELOPMENT.md) · [V8 patch](../patches/v8.patch)

Deploy only `v8/out/x64.release/runtime/dist/` and the application image.
Keep `tlrun`, `snapshot_frozen.bin`, `snapshot_blob.bin` and `icudtl.dat`
together to support both profiles. Only the selected blob is loaded.
The executable does not accept arbitrary V8 flags. The distribution currently targets
Linux x64 with the same system library and CPU requirements as the build.
The runner drains V8 microtasks for Promise results before printing the
fulfilled value or reporting rejection. A still-pending Promise is an error.
There is no host event loop, timer service or module resolver.

After each successful call the runner converts the result to a string and
writes its UTF-8 bytes to stdout followed by one newline. Embedded NULs
and line breaks are preserved. Applications that need one physical line
per call can return `JSON.stringify(value)`. An uncaught exception,
including a throw during conversion, stops later calls and goes to stderr.
The runner checks stdout for write errors and flushes it once at the end
of the batch. A failed write or flush gives an unsuccessful exit status.

## Intrinsics profiles

**Frozen** is the default for new builds. A dedicated V8 snapshot generator
runs the [freezing script](../runtime/freeze-intrinsics.js) once at build time.
The compiler host and standalone runner restore the resulting realm from
`snapshot_frozen.bin`. The script locks the listed standard
global bindings as non-writable and non-configurable. It recursively freezes
their constructors, prototypes, methods, getters, setters and symbol-keyed
properties. It also visits generator and iterator prototypes. The runner
has one realm. Dynamic `eval` and `Function` code share its restrictions.
Application globals and ordinary objects remain extensible.

This profile changes observable behavior. Strict writes to frozen properties
throw, including assignments shadowing inherited non-writable methods.
Objects may still define their own properties with `Object.defineProperty`.
Freezing property descriptors does not make internal slots immutable, remove
accessor side effects or provide a security sandbox. Only load trusted code.

**Compatibility** (`--compat`) uses the ordinary `snapshot_blob.bin` and
keeps mutable intrinsics. Use it for programs that replace built-ins.
Both profiles use feedback-free operations for generic property loads
and stores where ordinary IC trampolines require a feedback vector.

In the frozen profile, `kIntrinsics` in `turbolight-format.h` identifies
`Math`, `Array`, `Map`, `Set`, `String`, `Number`, `Object` and selected
data properties. The graph builder can fold a global load followed by a
known property read. A local parameter named `Math` gives no such proof.
The loader resolves remaining references by stable table index in the
destination realm. Only entries marked `kGlobal` can replace a global
load. Table entry 53 resolves the array iterator prototype from the
native context. Its label `ArrayIteratorPrototype` has no special meaning
in JavaScript. An unbound read throws `ReferenceError` in both profiles.

For `Math.sqrt`, `abs`, `ceil`, `floor`, `round` and `trunc` with at least
one argument, the builder emits a Number guard and a TurboFan numeric
operator. Guard failure resumes at the call so Ignition performs ordinary
coercion after argument evaluation. Other recognized calls go through
V8's reducers. For example, `Array.isArray` preserves proxy behavior.

## Deployment build

[build_runtime.py](../scripts/build_runtime.py) generates a second Ninja graph
from the pinned Linux x64 release build. It reuses V8's generated headers,
link inputs and compile options to preserve object layout and external
reference indices. It recompiles the sources that need different behavior
into a private build directory. The [build driver](../DEVELOPMENT.md#incremental-builds) updates d8 before
querying the GN graph for runtime compile and link commands.

* The normal `mksnapshot` produces the compatibility snapshot and the
  embedded builtins shared by both profiles. The Ignition handlers omit
  embedded feedback writes.
* `mksnapshot-frozen` installs V8's feature-dependent built-ins and
  `Error.stackTraceLimit` before the freezing script runs. This pins their
  configuration to the generator's settings. Restored frozen contexts skip
  those late installations because the prototypes are already locked.
  Compatibility contexts retain V8's usual initialization order.
  Changes to the freezing script regenerate only the frozen blob and its
  deployment copy.
* `tlcompile` is a d8-based host with the optimizer, emitter and hint reader.
  The driver selects the frozen snapshot with `TURBOLIGHT_FROZEN=1` for
  both bytecode caching and native emission. It unsets that variable in
  compatibility mode. Using the regular d8 snapshot or different
  flags can invalidate an image.
* [tlrun](../runtime/main.cc) is a standalone V8 embedder. Its link omits the
  shell, TurboFan/Turboshaft compiler objects, Maglev, Sparkplug, the native
  regexp backend, Liftoff, the optimizer dispatcher and the tiering manager.
  [Compatibility functions](../runtime/disabled.cc) retain the V8 interfaces
  required by shared engine objects. Interrupts continue to service GC and
  termination without scheduling optimization. Regular expressions run in
  the interpreter. WebAssembly is unavailable.
* The runner keeps closure cells and suppresses normal feedback-vector
  allocation on initialization and tiering ticks. It supports dynamic eval
  and Function through Ignition. Some ABI structures, IC handlers, compiler
  interface stubs and V8 diagnostic code remain. The tests observe feedback
  on the selected entry. They do not prove that every internal builtin or
  exceptional path is free of feedback-related state.

At final lowering, operations whose V8 entry points accept an optional
feedback vector receive `undefined` during AOT compilation. These include
object spread, computed literal properties, RegExp literals and tagged
templates. V8 still creates the RegExp on each evaluation and caches
template objects by site. The generic `instanceof` builtin performs the
runtime lookup of `Symbol.hasInstance`, avoiding dependencies on the
compiler isolate's constructor maps.

## Reusable regions

The standalone Linux x64 runner reserves one 4 MiB anonymous writable
mapping per single-threaded isolate when loading an image. It publishes
its descriptor in isolate embedder slot 3 and clears the slot before
unmapping on exit, including exceptions. No process address is serialized.
A failed reservation, `TURBOLIGHT_NO_REGION=1`, or a host without a region
(such as the d8 test harness) selects the original graph for record groups.
Linux backs the mapping on demand. No growth helper, stack probing or
capacity retry is needed. OS memory pressure after a successful reservation
can still kill the process.

Each recursive record group starts the register cursor at 8. The aligned record
size must fit the capacity, and the unsigned cursor must not exceed
capacity minus record size before each allocation. Recursive producers
and consumers share that cursor. The only exit unwinds all private frames.
The cursor dies on either outcome. No independent owner can enter during
that interval. The group cannot call JS, suspend or reach a safepoint.
Reentry would require separate marks and lifetime checks. Managed pointers
would require tracing and relocation, including partially built records.

The cap fits 262,143 16-byte nodes (depth 17). Depth 18 exhausts capacity
and would also exceed the independent call budget even with more space.
Fallback discards private work and runs the original graph once. This is
safe only under the closed group's existing no-publication proof.
After eight consecutive public calls using at most 512 KiB, the runner
asks Linux to discard pages above that threshold. The delay avoids
repeated faults when alternating large and small calls. See the
[depth sweep](../benchmarks/optimization/RESULTS.md#reusable-private-regions)
for timings and memory measurements.

[Private typed arrays](loops.md#private-buffers) borrow the same mapping
under an exclusive lifetime proof. They cannot overlap a recursive
owner. A missing descriptor selects managed storage.

## Isolate startup

The deployment build omits the V8 file logger's sampling ticker and C++
profiler. Constructing even an idle ticker calls Abseil's
`NominalCPUFrequency()` before signal sampling can begin. On Linux x64
without a kernel-provided TSC frequency, calibration can sleep for several
milliseconds. The compiler host constructs the ticker only for
`--prof-cpp` (also implied by `--prof`). It still calibrates before
delivering sampling signals, which could otherwise repeatedly interrupt
the calibration sleep. The runner's own `--trace` measurements use a
separate monotonic clock.

Abseil can also request the frequency on first lock contention. The
runner and compiler host share two private Abseil objects. The d8 shell
and snapshot generators still use the original objects. The
[spinlock patch](../patches/abseil-spinlock.patch) measures the existing
spin probes directly with `CLOCK_MONOTONIC`. It keeps the fastest positive
duration across four readings, the 500–12,000 iteration bounds and the
minimum fallback on clock failure or no progress.

The [mutex patch](../patches/abseil-mutex.patch) uses the same clock for
the one-second thread priority cache. Otherwise the first queued waiter
can trigger frequency calibration during garbage collection. The existing
per-thread deadline field holds monotonic nanoseconds in both binaries.
If the clock fails, the waiter queries its priority and retries the clock
on the next enqueue. Scheduling policy and cycle-based wait counters
are unchanged.

### Compiler host launch

On a Linux x64 Ryzen 9 5950X, 20 fresh `tlcompile -e 'print(1)'` launches
gave 40 calls to `clock_nanosleep` with host `376174b7767a` at `5a6c21b`.
Applying either the ticker change or the lock changes alone still gave
40 calls. Together they gave zero. The new host `e3de161fea24` produced
sampling ticks under both profiler flags in both profiles. The d8 shell,
runner and snapshots retained their binary hashes.

We rotated all four variants over 16 rounds using the emitted trees
module and the [driver flags](../compiler/flags.ts). Times are median
[range] in milliseconds per fresh host process, including launch and
exit. The cache host wrote bytecode. The native host emitted the
initializer and `run` without site hints. These measurements exclude
TypeScript and packaging.

| Host invocation | Saved | Both changes |
| --- | ---: | ---: |
| Frozen cache | 12.4 [10.0–14.8] | 9.5 [8.1–12.6] |
| Frozen native | 15.0 [13.1–18.6] | 11.1 [9.3–13.1] |
| Compatible cache | 12.7 [10.0–16.6] | 9.5 [8.4–13.9] |
| Compatible native | 14.5 [11.0–18.0] | 10.7 [9.3–13.2] |

Wall time varied under load. A separate 32-round comparison during
concurrent builds had overlapping ranges for every phase. The saved
and revised frozen cache medians rose to 27.4 and 25.6 ms respectively.
To isolate the cause on another host, count the sleep calls with
`perf stat -e syscalls:sys_enter_clock_nanosleep`. Machines that already
provide a clock frequency may see little benefit.

## Startup code layout

LLD uses [runtime/tlrun.order](../runtime/tlrun.order) to place functions
used during initialization near each other in the Linux x64 runner.
The aim is to touch fewer executable pages before the first result.
The order file is a Ninja input to the `tlrun` link only. The compiler host,
snapshot generators and application images keep their existing layouts.
Normal builds need neither profiling access nor additional deployment files.

The [January layout comparison](../benchmarks/optimization/SCALING.md#startup-layout)
tested an updated order against the saved runner, the unordered build
and a fresh profile. Check symbol names even after a local signature
change. A successful link can silently omit stale entries.

Linux can map many neighboring pages on a single fault. A short function
that happens to share an already mapped page can escape both fault and
CPU sampling. Moving only its sampled neighbors can then leave a costly
gap in the layout. The [extended profile](../benchmarks/optimization/RESIDENCY.md#startup-block-coverage)
keeps the sampled functions first and adds text symbols from blocks
translated during a complete startup, small call and exit.

Build the [unordered control](../DEVELOPMENT.md#startup-code-layout)
before profiling. To extend a valid order, use
`python3 scripts/profile_runtime.py --extend-qemu` with
`qemu-x86_64` on PATH (tested with Linux user-mode QEMU 10.2).
To regenerate both parts use `--refresh --extend-qemu`. The first
part uses native perf samples. The extension traces numeric calls in
both profiles and a linked inventory call in the frozen profile. The
script checks the result against native execution before writing the
order. Thread scheduling and CPU features can change the set and order
of symbols. Rebuild and measure the resulting runner natively.
