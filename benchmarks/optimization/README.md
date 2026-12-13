# Optimization benchmarks

Build the compiler and runtime first. Run the suite from the repository root.

```sh
python3 benchmarks/optimization/run.py
python3 benchmarks/optimization/run.py wide nested paths --rounds 1
```

The first command measures all fixtures. The second command checks the three
stages of dead-field elimination in one round.

| Fixture | What the loop tests |
| --- | --- |
| [escape](../escape/fixture.ts) | A helper receives fields of a fresh object. |
| [returns](../returns/fixture.ts) | A helper returns two numbers in separate registers. |
| [wide](../wide/fixture.ts) | The caller reads two of nine result fields. |
| [nested](../nested/fixture.ts) | The caller reads two fields of a nested result. |
| [publication](../publication/fixture.ts) | Two conditional calls can publish the same object. Most iterations skip both calls. |
| [mutation](../mutation/fixture.ts) | A helper writes through a child alias. The caller reads the result through another reference. |
| [composition](../composition/fixture.ts) | A conditional transform connects a producer and a consumer. |
| [paths](../paths/fixture.ts) | A separate helper reads two fields of a nested result. |

Each fixture uses the same JavaScript in all five runs.

- **ordinary** disables inlining and private calls.
- **private** disables inlining and enables private calls with unboxed values.
- **inline** lets TurboFan inline the original helpers. Nested results use object recipes.
- **Node** and **Bun** execute the JavaScript from the ordinary build.

The suite checks the private call diagnostics and the number of inlined functions.
Each AOT call must stay in native code with no feedback vector.
All engines must return the same results.

The first call runs one million iterations. Each of the next seven calls runs
ten million iterations. A final short call checks a different input.
The suite reports the median of the seven later times for each process.
It then reports the median across three fresh processes by default.

Execution times exclude compilation, process startup and image load.
The suite reports build time and image size separately.

The publication regression test uses the runner's `young_bytes` trace.
It checks all four combinations of the two conditions. A second publication
must reuse the same object. The test also checks that the loop allocates
no young objects when it skips both calls.
