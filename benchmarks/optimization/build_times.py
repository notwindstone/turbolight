"""Measure standalone application builds separately from runtime benchmarks."""
import argparse
import json
import platform
import shutil
import subprocess
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter

from comparison import build_report
from measurements import Inputs, checkpoint, environment
from run import (DRIVER, HERE, HOST, NODE, ROOT, RUNNER, SCRIPTC, application_inputs,
                 execute, fixture_inputs, scriptc_version)


def compile_app(tool, directory):
    if tool == "Turbolight":
        command = [NODE, DRIVER, "fixture.ts", "--module", "run", "[]", "image"]
        launch = [RUNNER, "image/app.tli", "[2,0.25]"]
    elif tool == "Go":
        command = ["go", "build", "-o", "app", "driver.go", "fixture.go"]
        launch = ["./app", "2", "0.25"]
    else:
        command = [SCRIPTC, "build", "driver.ts", "-o", "app"]
        launch = ["./app", "2", "0.25"]

    env = environment(directory)
    start = perf_counter()
    subprocess.run(command, cwd=directory, env=env, check=True, stdout=subprocess.DEVNULL)
    elapsed = (perf_counter() - start) * 1000
    output = execute(*launch, cwd=directory).stdout
    value = json.loads(output)[0][1] if tool == "scriptc" else float(output.split()[-1])
    return elapsed, value


TOOLS = ["Turbolight", "Go", "scriptc"]


def sizes(value):
    numbers = [int(n) for n in value.split(",")]
    if len(set(numbers)) != len(numbers) or min(numbers) < 0:
        raise argparse.ArgumentTypeError("Choose distinct nonnegative sizes")
    return sorted(numbers)


def rotated(items, index):
    offset = index % len(items)
    return items[offset:] + items[:offset]


def complete(groups, index, rounds):
    counts = {len(group) for group in groups}
    if len(counts) != 1 or not index <= min(counts) <= rounds:
        raise SystemExit("Incomplete comparison in build checkpoint")
    return min(counts) > index


def trees(samples, rounds, save):
    for i in range(rounds):
        for tool in rotated(TOOLS, i):
            if complete(samples[tool].values(), i, rounds):
                continue
            with TemporaryDirectory() as temp:
                directory = Path(temp)
                for suffix in ("ts", "go"):
                    shutil.copy(ROOT / "benchmarks/trees" / f"fixture.{suffix}", directory)
                    shutil.copy(HERE / f"driver.{suffix}", directory)
                for mode in ("cold", "warm"):
                    elapsed, value = compile_app(tool, directory)
                    if value != 16.75:
                        raise ValueError(f"{tool} returned {value}")
                    samples[tool][mode].append(elapsed)
                    print(i + 1, tool, mode, round(elapsed, 2), flush=True)
                    if tool == "Turbolight":
                        shutil.rmtree(directory / "image")
                    else:
                        (directory / "app").unlink()
            save()


def write_module(directory, tool, n):
    indices = range(1, n + 1)
    calls = [f"  total += f{j}(delta);" for j in indices]
    if tool == "Go":
        suffix = "go"
        helpers = [f"func f{j}(x float64) float64 {{ return x * {j} }}" for j in indices]
        source = ["package main", *helpers, "func run(start int, delta float64) float64 {",
                  "  total := float64(start)", *calls, "  return total", "}"]
    else:
        suffix = "ts"
        helpers = [f"export function f{j}(x: number) {{ return x * {j}; }}" for j in indices]
        source = [*helpers, "export function run(total: number, delta: number) {",
                  *calls, "  return total;", "}"]
    (directory / f"fixture.{suffix}").write_text("\n".join(source) + "\n")
    if tool != "Turbolight":
        shutil.copy(HERE / f"driver.{suffix}", directory)


def scaling(samples, helpers, rounds, save):
    for i in range(rounds):
        for n in rotated(helpers, i):
            if complete([samples[tool][str(n)] for tool in TOOLS], i, rounds):
                continue
            for tool in rotated(TOOLS, i + helpers.index(n)):
                with TemporaryDirectory() as temp:
                    directory = Path(temp)
                    write_module(directory, tool, n)
                    elapsed, value = compile_app(tool, directory)
                    if value != 2 + n * (n + 1) / 8:
                        raise ValueError(f"{tool} returned {value} for {n} helpers")
                    if tool == "Turbolight":
                        ir = json.loads((directory / "image/module.ir.json").read_text())
                        if len(ir["nativeEntries"]) != n + 1:
                            raise ValueError(f"Unexpected image for {n} helpers")
                    samples[tool][str(n)].append(elapsed)
                    print(i + 1, n, "helpers", tool, round(elapsed, 2), flush=True)
            save()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=7)
    parser.add_argument("--helpers", type=sizes, default="1,32,128,512", help="Generated module helper counts")
    parser.add_argument("--scaling-only", action="store_true", help="Skip the tree builds")
    parser.add_argument("--json", type=Path, required=True, help="Write JSON and an adjacent Markdown report")
    parser.add_argument("--resume", action="store_true", help="Reuse complete build comparisons from --json")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("Expected positive --rounds")
    inputs = Inputs()
    inputs.file(HERE / "build_times.py")
    application_inputs(inputs)
    versions = dict(revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    host_sha256=inputs.native(HOST), runner_sha256=inputs.native(RUNNER),
                    os=platform.platform(), node=execute(NODE, "-v").stdout.strip(),
                    go=execute("go", "version").stdout.strip(), scriptc=scriptc_version())
    initial = dict(versions, scaling_ms={tool: {str(n): [] for n in args.helpers} for tool in TOOLS})
    if not args.scaling_only:
        fixture_inputs(inputs, ["trees"])
        initial["trees_ms"] = {tool: {"cold": [], "warm": []} for tool in TOOLS}
    with checkpoint(args, inputs, versions, initial) as (results, save):
        if not args.scaling_only:
            trees(results["trees_ms"], args.rounds, save)
        scaling(results["scaling_ms"], args.helpers, args.rounds, save)
        build_report(args.json, results)
    for tool, modes in results.get("trees_ms", {}).items():
        print(tool, {mode: median(times) for mode, times in modes.items()})
    for tool, observations in results["scaling_ms"].items():
        print(tool, "by helper count", {n: median(t) for n, t in observations.items()})


if __name__ == "__main__":
    main()
