# Turbolight

Turbolight is an experimental ahead-of-time compiler for TypeScript and
strict JavaScript on **Linux x64**. It uses types to predict which native
code to generate before the first call. Its goals are higher steady-state
throughput and lower runtime memory use than Go, Node.js and Bun, with
fast builds as programs grow. [Measurements](PERFORMANCE.md) show where
it leads and where it still trails.

[Try it](#try-the-example) · [Set up a checkout](DEVELOPMENT.md) · [Architecture](ARCHITECTURE.md) · [Roadmap](ROADMAP.md)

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

Start with the [toolchains and patched V8 checkout](DEVELOPMENT.md#tools-and-frontend).
They live outside the tracked sources. From the repository root, build
the compiler and runtime, then compile the [tree example](benchmarks/trees/fixture.ts)
into a **new** directory called `demo`.

```sh
python3 scripts/build.py
tools/node-v26.15.0-linux-x64/bin/node compiler/compile.mjs \
  benchmarks/trees/fixture.ts --module run '[]' demo
scripts/run_image.sh demo/app.tli '[2,0.25]'
```

`--module run` selects the exported function. Module mode requires `[]`
at compile time. The runner receives the actual arguments.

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

A second invocation can use the same module state. This command loads
the image once and prints `16.75` and `54.75`. The [trace](DEVELOPMENT.md#reading-a-trace)
goes to stderr.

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

Relative imports accept explicit extensions, extensionless paths and
directory indices. The entry must be a hoisted function export. It can
be re-exported from another module. V8 links live bindings, including
cycles, and runs each initializer once per image instance. Type-only
imports disappear during emit.

## Execution profiles and limits

- Standard intrinsics are [frozen by default](docs/runtime.md#intrinsics-profiles).
  Pass `--compat` to the compiler if the program changes built-ins such as
  `Array.prototype.map`. A type assertion never guarantees a runtime value.
- Static imports support relative TypeScript and JavaScript ESM files.
  Package imports, application tsconfig aliases, CommonJS, import attributes
  and top-level `await` are unsupported. The compiler rejects runtime
  `import()` expressions. Import types such as `import("./types").Point`
  are supported.
- The [runner](docs/runtime.md) drains Promise microtasks. It has no timers,
  host event loop, filesystem module resolver or WebAssembly.
- Load only trusted images with a compatible runtime. An [image](docs/images.md)
  contains executable code and readable source. Single-module factory mode
  also runs initialization at build time.

## More examples

| Example | What to look for |
| --- | --- |
| [Function composition](benchmarks/composition/fixture.ts) | Three functions create, change and read a nested value. |
| [Mutation](benchmarks/mutation/fixture.ts) | A helper updates a numeric field. The caller sees the update through another reference to the same object. |
| [Conditional calls](benchmarks/publication/fixture.ts) | Allocation can wait until the first call that saves the object. If both calls run, they receive the same object. |

## Explore further

- [Performance](PERFORMANCE.md) compares first calls, steady execution
  and peak memory. [Benchmark instructions](benchmarks/optimization/README.md)
  cover workloads and controls.
- [Architecture](ARCHITECTURE.md) follows a function from source to native
  code and explains what happens when predictions fail.
- [Development](DEVELOPMENT.md) covers builds, traces and testing.
  [Ongoing work](ONGOING.md) tracks immediate tasks and the
  [roadmap](ROADMAP.md) explains proposed optimizations.
