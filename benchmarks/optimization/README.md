# Optimization benchmarks

Each test has a TypeScript module and a Go program. Both calculate the same
result. The programs use the data structures of each language. For example,
the array test uses a `Float64Array` in TypeScript and a `[]float64` slice in Go.

See the [reference results](RESULTS.md) for measurements on Linux x64.

## Run the suite

1. [Build the compiler and runtime](../../README.md#try-the-example).
2. Install Go 1.22 or later, Python 3 and a C compiler (`cc`).
3. Run one of these commands from the repository root.

```sh
python3 benchmarks/optimization/run.py --json /tmp/turbolight.json
python3 benchmarks/optimization/run.py wide nested paths --rounds 1
```

The first command saves the results after each complete test. The second
command checks the three stages of dead-field elimination in one round.
The runner uses the Node.js and Bun executables in `tools/`.
It builds each program in a temporary directory.

## Workloads

| TypeScript | Go | What the test measures |
| --- | --- | --- |
| [numeric](../numeric/fixture.ts) | [Go](../numeric/fixture.go) | A loop updates one number. This test provides a baseline for object tests. |
| [escape](../escape/fixture.ts) | [Go](../escape/fixture.go) | A helper reads both fields of an object. |
| [returns](../returns/fixture.ts) | [Go](../returns/fixture.go) | A helper returns two numbers in one object. |
| [wide](../wide/fixture.ts) | [Go](../wide/fixture.go) | The caller reads two of nine result fields. |
| [nested](../nested/fixture.ts) | [Go](../nested/fixture.go) | The caller reads two fields of a nested result. |
| [paths](../paths/fixture.ts) | [Go](../paths/fixture.go) | A separate helper reads two fields of a nested result. |
| [composition](../composition/fixture.ts) | [Go](../composition/fixture.go) | Three functions create, change and read a nested value. |
| [mutation](../mutation/fixture.ts) | [Go](../mutation/fixture.go) | A helper changes a nested field. The caller reads the field through an alias. |
| [publication](../publication/fixture.ts) | [Go](../publication/fixture.go) | Two calls can save the same object. Most iterations skip both calls. |
| [arrays](../arrays/fixture.ts) | [Go](../arrays/fixture.go) | The program fills an array and calculates a weighted sum. |
| [trees](../trees/fixture.ts) | [Go](../trees/fixture.go) | The program builds a binary tree and sums its values. |
| [maps](../maps/fixture.ts) | [Go](../maps/fixture.go) | The program inserts integer keys and reads them in reverse order. Go reserves space for the keys. |
| [matrix](../matrix/fixture.ts) | [Go](../matrix/fixture.go) | The program multiplies two square matrices and sums the result. |

## Configurations

| Label | Configuration |
| --- | --- |
| ordinary | Turbolight with `--no-inline --no-scalar-calls` |
| private | Turbolight with `--no-inline`. Helpers can receive separate field values. |
| default | Turbolight with its usual optimizations, including inlining |
| Go | Standard `go build` |
| Go-noinline | `go build -gcflags=-l` disables inlining in the test package. |
| Node, Bun | Both engines execute the JavaScript from the ordinary build. |

The publication test also measures [Go-explicit](../publication/explicit/fixture.go).
This version creates a point only when a call can save it.
Use this control to measure the effect of an explicit change to the algorithm.

The runner checks that each Turbolight build preserves the original JavaScript
functions. The compiler can add private functions. The runner checks the private
call diagnostics and the number of functions that TurboFan inlines.
The initializer and entry must run in native code. The entry must retain
its original bytecode and have no feedback vector.

## Timing

Each round starts a new process for each configuration. The runner changes
the order between rounds. Only one test process runs at a time.

| Test | Unit | First call | Later calls | Extra warm-up calls | Allocation probe |
| --- | --- | ---: | ---: | ---: | ---: |
| Numeric and object tests | Iterations | 1,000,000 | 10,000,000 | 2 | 1,000 |
| arrays | Elements | 32,768 | 262,144 | 24 | 1,000 |
| trees | Depth | 10 | 14 | 24 | 8 |
| maps | Entries | 4,096 | 32,768 | 24 | 256 |
| matrix | Side length | 24 | 64 | 24 | 8 |

Each process measures the first call separately. It then uses the larger
input for the warm-up calls and seven more calls. Only the last seven
times contribute to the median. The suite reports the median of these
medians across three processes. The runner does not check the JIT tier.

Each process also checks three small inputs with different values of
`delta`. All configurations must return identical numeric results for
each input, including the warm-up calls. The JSON file includes the
individual times and results.

## Other measurements

- **Startup** includes process creation, program load, `run(1, 0.25)`,
  output and process exit. This measurement uses a separate process.
- **Peak RSS** measures the maximum resident memory of the process that
  runs the timed calls. It includes the runtime and warm-up calls.
- **Build time** measures one compiler invocation per configuration.
  The Go build can use its existing cache. The test excludes the cost
  to build Turbolight itself.
- **Package size** includes the Turbolight runtime directory and image,
  the Go executable, or the JavaScript engine, module and driver.
  It excludes shared system libraries.
- **Allocations** use a separate process and one call. Go reports the
  changes in `Mallocs` and `TotalAlloc`. Turbolight reports bytes in the
  young generation. A collection or allocation area change can make this
  value unknown. The counter excludes external storage such as array buffers.
  Do not compare it directly with the Go byte count.
