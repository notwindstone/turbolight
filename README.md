# Turbolight

Turbolight is an experimental ahead-of-time compiler for strict JavaScript.
It uses TypeScript types to predict what values and objects will look like
at runtime. The goal is to get the speed of warmed-up JavaScript **on the
first call**, without a training run or a just-in-time compiler.

[Run the example](#try-the-example) · [See the benchmarks](PERFORMANCE.md) · [Explore the compiler](ARCHITECTURE.md)

## How it works

The compiler packages native code and bytecode in one file, `app.tli`.
The runtime can start with optimized code and still handle values that
don't match their TypeScript declarations.

```mermaid
flowchart TD
    TS["TypeScript modules"] --> JS["Strict JavaScript + type predictions"]
    JS --> V8["V8 · TurboFan and Turboshaft"]
    V8 --> Image["app.tli · native code + bytecode"]
    Image --> Check{"Does the runtime check pass?"}
    Check -->|Yes| Fast["Continue in optimized code"]
    Check -->|No| Slow["Use a generic operation or resume in Ignition"]
```

For example, [`distance(p)`](benchmarks/paths/fixture.ts) reads only
`p.position.x` and `p.position.y`. When the layout is known and the
calculation is simple enough, the caller can pass those two numbers
directly. If a property turns out to be a getter, JavaScript still has
to call it. Turbolight can resume in Ignition, V8's interpreter, without
repeating work that already had observable effects.

## Try the example

On **Linux x64**, [configure the patched V8 checkout](ARCHITECTURE.md#engine-checkout-and-patches)
and [install the frontend dependencies](ARCHITECTURE.md#checking-the-compiler-frontend).
The frontend pins TypeScript 7.1.1-rc. Keep optional dependencies enabled
so Bun installs the native compiler for your platform. The toolchains
under `tools/` and the V8 checkout are separate from this repository.

From the repository root, build V8, the compiler host and the runner, then compile the
[tree example](benchmarks/trees/fixture.ts) into a new directory named `demo`.

```sh
python3 scripts/build.py
tools/node-v26.15.0-linux-x64/bin/node compiler/compile.mjs \
  benchmarks/trees/fixture.ts --module run '[]' demo
```

Use `python3 scripts/build.py` again after source changes. The driver
[checks Ninja and both build logs](ARCHITECTURE.md#incremental-builds) before
building. Preview work with `python3 scripts/build.py --dry-run --explain`.

`--module run` selects the exported function. Module mode requires the
empty array `[]` at compile time. Pass the actual arguments to the runner.

```sh
scripts/run_image.sh demo/app.tli '[2,0.25]'
```

This calls `run(2, 0.25)` and prints **`16.75`**. Each left child adds 1
to its parent's value and each right child adds 2. The function sums all
seven values.

```mermaid
graph TD
    A((0.25)) --> B((1.25))
    A --> C((2.25))
    B --> D((2.25))
    B --> E((3.25))
    C --> F((3.25))
    C --> G((4.25))
```

To see which code runs, [trace two calls](ARCHITECTURE.md#running-the-current-compiler)
on the same instance. The runner prints `16.75` and `54.75` to stdout and
writes diagnostics to stderr.

```sh
scripts/run_image.sh --trace demo/app.tli '[2,0.25]' '[3,0.25]'
```

## Static imports

In `--module` mode, pass the entry file to the same command as above.
The compiler follows relative imports and re-exports and packages the
entire synchronous graph in `app.tli`.

```ts
// math.ts
export function square(x: number) { return x * x; }
```

```ts
// main.ts
import { square } from "./math";
export function run(x: number) { return square(x) + 1; }
```

```sh
tools/node-v26.15.0-linux-x64/bin/node compiler/compile.mjs main.ts --module run '[]' math-demo
scripts/run_image.sh math-demo/app.tli '[4]'
# 17
```

Relative imports can use explicit extensions, extensionless paths, or directory
indices, including `.` and `..`. The entry must be a hoisted function export. It can be re-exported from
another module. V8 links live bindings, including cycles, and runs each
initializer once per image instance. Type-only imports disappear during emit.

## Current limits

- Images require a compatible Turbolight runtime on Linux x64.
- Static imports support relative TypeScript and JavaScript ESM files.
  Factory mode still requires one module. Package imports, application
  tsconfig aliases, CommonJS, import attributes and top-level `await` are unsupported.
  The compiler rejects runtime `import()` expressions. TypeScript import types
  such as `import("./types").Point` are supported.
- The runner supports promises but has no timers, host event loop, filesystem module resolver or WebAssembly.
- Standard built-ins are frozen by default. Pass `--compat` to `compiler/compile.mjs` if your code changes methods such as `Array.prototype.map`.

## Performance

On the tree benchmark, Turbolight had the shortest first call. After
warm-up, scriptc was fastest. **Compare engines within each panel.**
The steady-state test builds a tree about 16 times as large.

![Tree timings in milliseconds. Turbolight took 0.046 ms on the first call and 0.373 ms after warm-up.](docs/trees.svg)

<details>
<summary>Exact timings and measurement conditions</summary>

| Engine | First call, 2,047 nodes | Steady state, 32,767 nodes |
| --- | ---: | ---: |
| **Turbolight** | **0.046 ms** | 0.373 ms |
| scriptc 0.6.0 | 0.056 ms | **0.176 ms** |
| Bun 1.4.5 | 0.802 ms | 0.415 ms |
| Node.js 26.15.0 | 4.658 ms | 0.645 ms |
| [Go 1.26.8](benchmarks/trees/fixture.go) | 0.115 ms | 0.809 ms |

Each process made one call at depth 10, then 24 warm-up calls and seven
measured calls at depth 14. We report medians across seven processes,
using each process's median for steady state. Times exclude compilation,
startup and image loading. We measured scriptc one day after the other
engines on the same AMD Ryzen 9 5950X.

</details>

Why does tree size matter? Turbolight passes numbers in registers across
recursive calls and stores each node in 16 bytes in a
[reusable region](ARCHITECTURE.md#reusable-regions). A depth-17 tree fits
in the 4 MiB region. At depth 18 the runtime falls back, and the
[earlier comparison](benchmarks/optimization/RESULTS.md#reusable-private-regions)
found it slower than the previous build.

See [all 13 workloads and 34 diagnostics](PERFORMANCE.md) for timings,
peak memory and reproduction instructions. To repeat just the tree test,
[set up the benchmark tools](benchmarks/optimization/README.md#run-the-suite) and use the following command.

```sh
python3 benchmarks/optimization/run.py trees --scriptc --rounds 7
```

## More examples

| Example | What to look for |
| --- | --- |
| [Function composition](benchmarks/composition/fixture.ts) | Three functions create, change and read a nested value. |
| [Mutation](benchmarks/mutation/fixture.ts) | A helper updates a numeric field. The caller sees the update through another reference to the same object. |
| [Conditional calls](benchmarks/publication/fixture.ts) | Allocation can wait until the first call that saves the object. If both calls run, they receive the same object. |

## Next steps

The next compiler work targets [mixed types and object layouts](ARCHITECTURE.md#numeric-representations-across-calls-and-storage)
across branches, loops and calls. [Moving recursive functions into Turboshaft](ARCHITECTURE.md#recursive-groups-in-turboshaft)
would let V8 optimize their machine code and allocate registers.

The [Turboshaft plan](ARCHITECTURE.md#turboshaft-optimization-plan) also
covers specialized functions and processing multiple typed-array elements
per instruction. [Standalone executables without a managed heap](ARCHITECTURE.md#heap-free-deployment-goal)
are a longer-term goal for programs that can avoid it even on exceptions
and fallback paths.
