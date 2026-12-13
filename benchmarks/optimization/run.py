"""Compare three AOT configurations and two JS engines on identical modules."""
import argparse
import json
import os
from pathlib import Path
import re
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from time import perf_counter

ROOT = Path(__file__).resolve().parents[2]
NODE = ROOT / "tools/node-v26.15.0-linux-x64/bin/node"
BUN = ROOT / "tools/bun-linux-x64/bun"
RUNNER = ROOT / "v8/out/x64.release/runtime/dist/tlrun"
DRIVER = ROOT / "compiler/ts-hints/compile.mjs"
INLINE_COUNTS = {"publication": 1, "mutation": 2, "paths": 2, "composition": 3}
FIXTURES = {
    "publication": ("materialize-before-call=",),
    "mutation": ("writebacks=1 function=advance", "aggregate-call=advance inputs=DD outputs=D"),
    "composition": ("aggregate-call=particle inputs=DD", "aggregate-call=advance inputs=DD",
                    "aggregate-call=score inputs=DD outputs=D", "field-demand=110 parameters=2 results=2"),
    "paths": ("field-demand=1100 parameters=2 results=2",
              "aggregate-call=distance inputs=DD outputs=D"),
    "nested": ("field-demand=1100 parameters=2 results=2",),
    "wide": ("field-demand=100000001 parameters=2 results=2",),
    "escape": ("unboxed-call=score",),
    "returns": ("unboxed-call=step",),
}
CONFIGS = {
    "ordinary": ["--no-inline", "--no-scalar-calls"],
    "private": ["--no-inline"],
    "inline": ["--no-scalar-calls"],
}
ARGS = ["[1000000,0.01]"] + ["[10000000,0.01]"] * 7 + ["[1,0.25]"]
MEASURE = """
import {run} from "./module.mjs";
const rows = [];
for (const [n, delta] of %s) {
  const start = performance.now();
  const result = run(n, delta);
  rows.push([performance.now() - start, String(result)]);
}
console.log(JSON.stringify(rows));
""" % json.dumps([json.loads(arg) for arg in ARGS])


def execute(*command, cwd=ROOT):
    env = {k: v for k, v in os.environ.items() if not k.startswith("TURBOLIGHT_")}
    process = subprocess.run(command, cwd=cwd, env=env, text=True, capture_output=True)
    if process.returncode:
        raise RuntimeError(f"{command} failed\n{process.stdout}\n{process.stderr}")
    return process


def measure(directory, label, name):
    if label in CONFIGS:
        trace = execute(RUNNER, "--trace", directory / label / "app.tli", *ARGS)
        expected = INLINE_COUNTS.get(name, 1) if label == "inline" else 0
        times = [int(x) / 1e6 for x in re.findall(
            r"call_ns=(\d+) native=1 feedback=0 unchanged=1", trace.stderr)]
        if (len(times) != len(ARGS) or "initializer_native=1\n" not in trace.stderr
                or f"inlinees={expected}\n" not in trace.stderr):
            raise RuntimeError(f"Unexpected execution mode for {label}\n{trace.stderr}")
        values = trace.stdout.splitlines()
    else:
        engine = NODE if label == "Node" else BUN
        rows = execute(engine, "measure.mjs", cwd=directory / "ordinary")
        times, values = zip(*json.loads(rows.stdout))
    return times[0], median(times[1:-1]), list(values)


def benchmark(name, directory, rounds):
    print(f"\n{name}: build_ms  image_bytes")
    source = ROOT / "benchmarks" / name / "fixture.ts"
    for label, flags in CONFIGS.items():
        if label == "inline" and (name == "nested" or name in INLINE_COUNTS):
            flags = []
        dest = directory / label
        start = perf_counter()
        build = execute(NODE, DRIVER, "--explain", *flags, source, "--module", "run", "[]", dest)
        elapsed = (perf_counter() - start) * 1000
        if label == "private" and any(marker not in build.stderr for marker in FIXTURES[name]):
            raise RuntimeError(f"Missing specialization for {name}\n{build.stderr}")
        if (dest / "module.mjs").read_bytes() != (directory / "ordinary/module.mjs").read_bytes():
            raise RuntimeError("The configurations emitted different JavaScript")
        print(f"{label:10} {elapsed:8.1f} {(dest / 'app.tli').stat().st_size:10}")
    (directory / "ordinary/measure.mjs").write_text(MEASURE)
    samples = {label: [] for label in [*CONFIGS, "Node", "Bun"]}
    reference = None
    for _ in range(rounds):
        for label, rows in samples.items():
            first, warm, values = measure(directory, label, name)
            if reference is None:
                reference = values
            if len(values) != len(ARGS) or values != reference:
                raise RuntimeError(f"{label} result mismatch: {values} vs {reference}")
            rows.append((first, warm))
    print("engine     first_ms_1M  steady_ms_10M")
    for label, rows in samples.items():
        first, warm = map(median, zip(*rows))
        print(f"{label:10} {first:11.3f} {warm:14.3f}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", nargs="*", help=", ".join(FIXTURES))
    parser.add_argument("--rounds", type=int, default=3)
    args = parser.parse_args()
    if args.rounds < 1 or any(name not in FIXTURES for name in args.fixtures):
        parser.error("Choose known fixtures and a positive round count")
    print("Node", execute(NODE, "-v").stdout.strip(), "Bun", execute(BUN, "-v").stdout.strip())
    for fixture in args.fixtures or FIXTURES:
        with TemporaryDirectory() as temp:
            benchmark(fixture, Path(temp), args.rounds)
