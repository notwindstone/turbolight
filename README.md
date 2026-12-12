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
tools/node-v26.15.0-linux-x64/bin/node compiler/ts-hints/compile.mjs \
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

## Next steps

1. Optimize nested objects and omit unused fields.
2. Extend these optimizations across several function calls.
3. Track changes to an object when several variables refer to it.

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
| Turbolight with inlining | 1.44 ms | 14.26 ms |
| Node.js 26.15.0 | 9.82 ms | 14.44 ms |
| Bun 1.4.5 | 10.18 ms | 14.28 ms |
| Turbolight without inlining, separate field values | 3.33 ms | 34.16 ms |
| Turbolight without inlining, ordinary object | 38.34 ms | 373.33 ms |

The [benchmark](benchmarks/milestone1/compare_native.sh) ran on an AMD Ryzen 9 5950X.
Each process made one initial call and seven later calls.
The benchmark used the median time for the seven later calls.
The table shows the median of three processes for each measurement.

Times exclude the AOT build, process startup, and image load.
These results apply only to this loop.
