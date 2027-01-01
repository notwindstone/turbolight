# Turbolight

Turbolight is an experimental compiler for **TypeScript and strict
JavaScript on Linux x64**. It gives V8's optimizer the types you already
write, so it can generate native code at build time. Your program can
use that code on its very first call.

[Try it](#try-the-example) · [See the timings](#performance) · [Set up a checkout](DEVELOPMENT.md) · [Explore the compiler](ARCHITECTURE.md)

## What happens when a type is wrong?

Suppose a TypeScript function adds one to a number.

```ts
export function addOne(x: number) {
  return x + 1;
}
```

Turbolight can generate a fast numeric addition for `addOne(4)`. But
JavaScript can also call `addOne("4")`. The string changes what `+`
means, so the correct answer is `"41"`.

Turbolight checks the value when the function runs. Here it can use
ordinary JavaScript addition for the string, then take the fast path
again on the next number. For more complicated cases it can
[resume in V8's interpreter](docs/recovery.md) without repeating work
the program already did.

## Try the example

The [tree example](benchmarks/trees/fixture.ts) builds a binary tree and
adds up its values. Start the root at `0.25`. Each left child adds `1` to
its parent's value and each right child adds `2`. At depth two you get
seven numbers.

```mermaid
graph TD
    A((0.25)) --> B((1.25))
    A --> C((2.25))
    B --> D((2.25))
    B --> E((3.25))
    C --> F((3.25))
    C --> G((4.25))
```

On a fresh checkout, [install the tools and set up V8](DEVELOPMENT.md#tools-and-frontend)
first. From the repository root, build Turbolight and compile the example
into a new directory called `demo`.

```sh
./tl build
./tl compile \
  benchmarks/trees/fixture.ts --module run '[]' demo
```

`--module run` selects the exported function. The next argument is for
[factory functions](DEVELOPMENT.md#compile-an-application), so use `[]`
for a plain module. Pass the depth and root value when you run the program.

```sh
scripts/run_image.sh demo/app.tli '[2,0.25]'
# 16.75
```

To try a bigger tree, reuse the same file. This command loads the program
once and calls `run` twice, printing `16.75` and `54.75`.

```sh
scripts/run_image.sh demo/app.tli '[2,0.25]' '[3,0.25]'
```

For compiler development, `./tl verify` builds the checkout and runs a
short correctness check. See the [development workflow](DEVELOPMENT.md#development-workflow)
for checkpoints, profiling and comparisons against a saved release.

## Performance

We timed the tree example on 1 January 2027 with Turbolight at
`16a7857`, Node.js, Bun, Go and scriptc, another ahead-of-time
TypeScript compiler.

- **First call** at depth 10 (2,047 nodes) took 0.070 ms in Turbolight
  and 0.063 ms in scriptc. Their ranges overlapped and the order
  reversed in a [repeat run](PERFORMANCE.md#first-call-and-launch).
- **After warm-up** at depth 14 (32,767 nodes), scriptc had the lowest
  median at 0.224 ms, followed by Turbolight at 0.405 ms.

Compare engines within each panel because the tree sizes differ.

![Time to build and sum a tree on the first call and after warm-up, in milliseconds](docs/tree-comparison.svg)

These are medians from five runs on an AMD Ryzen 9 5950X. Each run
measured the first call after loading, then made 24 warm-up calls and
timed seven more. For a short-lived program, [launch time](PERFORMANCE.md#first-call-and-launch)
can matter more than the calculation itself.

Both trees fit in Turbolight's [4 MiB buffer](docs/runtime.md#reusable-regions).
The compiler can see that no code outside the calculation gets a reference
to a node. It packs each node into 16 bytes for the number and two child
offsets. That's enough space for 262,143 nodes at depth 17. At depth 18
the buffer runs out and Turbolight starts over with ordinary JavaScript
objects. You can see the cost in the [depth experiment](benchmarks/optimization/COMPARISON.md#binary-trees-by-depth).

See the [full comparison](PERFORMANCE.md) for all 16 workloads and peak
memory use. For the tree test with the checkout's tools, [install the
benchmark dependencies](benchmarks/optimization/README.md#run-the-suite)
and run the command below. The [report](PERFORMANCE.md#reproduction)
lists the exact versions used for the chart.

```sh
./tl benchmark runtime trees --rounds 5 --json build-results/trees.json
```

## Try your own code

Save these two files side by side. Turbolight follows relative imports,
so you only need to name the entry file.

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
./tl compile main.ts --module run '[]' math-demo
scripts/run_image.sh math-demo/app.tli '[4]'
# 17
```

The resulting `app.tli` contains the modules, native code and bytecode.
To run it on a compatible machine, copy the file and the
[runtime distribution](docs/runtime.md) together. Only load images you
trust. They contain executable code and readable source.

## What works today?

- **Modules.** Use an exported function declaration as the entry point.
  Relative imports, re-exports and cycles work. Package imports, tsconfig
  aliases, CommonJS, import attributes, runtime `import()` and top-level
  `await` are unsupported.
- **Built-ins.** Turbolight [freezes standard built-ins](docs/runtime.md#intrinsics-profiles)
  by default. If your program changes a method such as `Array.prototype.map`,
  pass `--compat` to the compiler.
- **Async code.** The runner handles Promise microtasks. It has no host
  event loop, timers, filesystem module loader or WebAssembly.

For more examples, see how [three helpers share a calculation](benchmarks/composition/fixture.ts),
[one helper updates an object](benchmarks/mutation/fixture.ts) or
[two calls save the same object](benchmarks/publication/fixture.ts).

[How the compiler works](ARCHITECTURE.md) · [Build, trace and test](DEVELOPMENT.md) · [Ongoing work](ONGOING.md) · [Roadmap](ROADMAP.md)
