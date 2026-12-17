# Turbolight

Turbolight is an experimental ahead-of-time (AOT) compiler for TypeScript.
The goal is to match the speed of optimized JavaScript on the first call.

Turbolight converts TypeScript to strict JavaScript. It uses types to predict
values and object layouts. V8's TurboFan and Turboshaft produce machine code
before the program starts. The compiler needs no test runs.

The compiler puts machine code and JavaScript bytecode in one file, `app.tli`.
The Turbolight runtime checks predictions when necessary. If a check fails,
the code can use a general operation or resume in Ignition, V8's interpreter.
The runtime has no just-in-time (JIT) compiler.

## Try the example

Follow the [build instructions](ARCHITECTURE.md#engine-checkout-and-patches).
Install the [frontend dependencies](ARCHITECTURE.md#checking-the-compiler-frontend).
Run these commands from the repository root. Use a new directory for `demo`.

```sh
python3 scripts/build_runtime.py
tools/node-v26.15.0-linux-x64/bin/node compiler/compile.mjs \
  benchmarks/trees/fixture.ts --module run '[]' demo
scripts/run_image.sh demo/app.tli '[2,0.25]'
```

The runner calls `run(2, 0.25)`. It builds a binary tree of depth 2 with
a root value of 0.25, sums the seven node values and prints `16.75`.

## Current limits

- The runner requires Linux x64 and a compatible Turbolight runtime.
- Use one module. The compiler rejects static imports and top-level `await`.
- The runner supports promises. It has no timers, host event loop, or module resolver.
- Turbolight freezes standard built-ins by default. Use `--compat` if your code changes methods such as `Array.prototype.map`.
- The runner has no WebAssembly support.

For some nested objects, Turbolight passes only the fields that a function reads.
In the [distance example](benchmarks/paths/fixture.ts), two numbers replace the object at the call.
This optimization requires a fixed layout and a simple numeric expression.

Turbolight also supports [chains of functions](benchmarks/composition/fixture.ts)
and [numeric field updates](benchmarks/mutation/fixture.ts).
If two variables refer to the same object, both see the changes.
A getter, a setter, or a change to the object layout can cause a return to the interpreter.

In the [conditional call example](benchmarks/publication/fixture.ts), Turbolight
can delay object allocation until the first call that needs the object.
Both calls receive the same object if both conditions are true.
If a type check fails, affected functions can resume in the interpreter.

## Next steps

1. Support [multiple object layouts and mixed argument types](ARCHITECTURE.md#numeric-representations-across-calls-and-storage) across branches, loops and calls.
2. Compile [recursive functions through Turboshaft](ARCHITECTURE.md#recursive-groups-in-turboshaft) so V8 can optimize their machine code and allocate registers.

The [Turboshaft plan](ARCHITECTURE.md#turboshaft-optimization-plan) also covers
specialized functions and faster loops. For example, one processor instruction
can add several independent pairs of numbers in typed arrays.

The [long-term plan](ARCHITECTURE.md#heap-free-deployment-goal) includes smaller standalone executables for programs that need no managed heap.

## Performance

The [binary tree example](benchmarks/trees/fixture.ts) builds a tree and sums
its values. Turbolight passes numbers in registers across recursive calls.
Each node uses 16 bytes in a [reusable region](ARCHITECTURE.md#reusable-regions)
for a double and two child offsets. We measured
scriptc one day after the other engines on the same machine.

| Engine | First call, 2,047 nodes | Steady state, 32,767 nodes |
| --- | ---: | ---: |
| **Turbolight** | **0.046 ms** | 0.373 ms |
| scriptc 0.6.0 | 0.056 ms | **0.176 ms** |
| Bun 1.4.5 | 0.802 ms | 0.415 ms |
| Node.js 26.15.0 | 4.658 ms | 0.645 ms |
| [Go 1.26.8](benchmarks/trees/fixture.go) | 0.115 ms | 0.809 ms |

The benchmark ran on an AMD Ryzen 9 5950X. Each process made one call at
depth 10, then 24 warm-up calls and seven measured calls at depth 14.
The table reports the median across seven processes, using each process’s
median for steady state. Times exclude compilation, startup and image loading.

In a [five-round depth sweep](benchmarks/optimization/RESULTS.md#reusable-private-regions),
reusable storage reduced depth-15 steady time from 1.562 to 0.760 ms.
Depth 17 still fits. Depth 18 falls back and was slower than the previous build.

With [scriptc on PATH](benchmarks/optimization/README.md#run-the-suite), run
`python3 benchmarks/optimization/run.py trees --scriptc --rounds 7`.
See [the full report](PERFORMANCE.md) for all 13 workloads, diagnostics
and peak RSS, and [historical results](benchmarks/optimization/RESULTS.md)
for earlier compiler revisions.
