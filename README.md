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
  benchmarks/wide/fixture.ts --module run '[]' demo
scripts/run_image.sh demo/app.tli '[1,0.25]'
```

The runner calls `run(1, 0.25)` and prints `45.49955`.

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

1. Use stack memory for objects with a known lifetime.
2. Let a caller reserve this memory for an object that a function returns.
3. Extend this method to earlier callers when the compiler can prove the lifetime.

The [Turboshaft plan](ARCHITECTURE.md#turboshaft-optimization-plan) also covers
specialized functions and faster loops. For example, one processor instruction
can add several independent pairs of numbers in typed arrays.

The [long-term plan](ARCHITECTURE.md#heap-free-deployment-goal) includes smaller standalone executables for programs that need no managed heap.

## Performance

The [example](benchmarks/wide/fixture.ts) calls `step` once per iteration.
The function returns an object with nine numeric fields. The loop uses two fields.
With inlining, the compiler puts the code for `step` directly in the loop.

| Engine and configuration | First call, 1 million iterations | Later calls, 10 million iterations |
| --- | ---: | ---: |
| Turbolight with inlining | 1.44 ms | 14.40 ms |
| Node.js 26.15.0 | 9.49 ms | 14.65 ms |
| Bun 1.4.5 | 9.97 ms | 14.61 ms |
| Go 1.26.8 with a [nine-field struct](benchmarks/wide/fixture.go) | 10.05 ms | 99.17 ms |
| Turbolight without inlining, separate field values | 3.07 ms | 30.39 ms |
| Turbolight without inlining, ordinary object | 23.12 ms | 243.91 ms |

The [benchmark suite](benchmarks/optimization/) ran on an AMD Ryzen 9 5950X.
Each process made one initial call, two warm-up calls and seven calls for the second measurement.
The benchmark used the median time for the seven later calls.
The table shows the median of three processes for each measurement.

Times exclude the AOT build, process startup, and image load.
These results apply only to this loop. In the matrix test, Go took 0.30 ms
and Turbolight took 0.69 ms. See the [results for all 13 tests](benchmarks/optimization/RESULTS.md).
