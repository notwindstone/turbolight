"""Measure standalone application builds separately from runtime benchmarks."""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter

from run import DRIVER, HERE, NODE, ROOT, RUNNER, execute


def compile_app(tool, directory):
    if tool == "Turbolight":
        command = [NODE, DRIVER, "fixture.ts", "--module", "run", "[]", "image"]
        launch = [RUNNER, "image/app.tli", "[2,0.25]"]
    elif tool == "Go":
        command = ["go", "build", "-o", "app", "driver.go", "fixture.go"]
        launch = ["./app", "2", "0.25"]
    else:
        command = ["scriptc", "build", "driver.ts", "-o", "app"]
        launch = ["./app", "2", "0.25"]

    env = {k: v for k, v in os.environ.items() if not k.startswith("TURBOLIGHT_")}
    env.update(HOME=str(directory), XDG_CACHE_HOME=str(directory / "cache"),
               GOCACHE=str(directory / "go-cache"))
    start = perf_counter()
    subprocess.run(command, cwd=directory, env=env, check=True, stdout=subprocess.DEVNULL)
    elapsed = (perf_counter() - start) * 1000
    output = execute(*launch, cwd=directory).stdout
    value = json.loads(output)[0][1] if tool == "scriptc" else float(output.split()[-1])
    return elapsed, value


TOOLS = ["Turbolight", "Go", "scriptc"]


def rotated(items, index):
    offset = index % len(items)
    return items[offset:] + items[:offset]


def trees(rounds):
    samples = {tool: {"cold": [], "warm": []} for tool in TOOLS}
    for i in range(rounds):
        for tool in rotated(TOOLS, i):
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
    return samples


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


def scaling(rounds):
    sizes = [1, 32, 128, 512]
    samples = {tool: {n: [] for n in sizes} for tool in TOOLS}
    for i in range(rounds):
        for n in rotated(sizes, i):
            for tool in rotated(TOOLS, i + sizes.index(n)):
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
                    samples[tool][n].append(elapsed)
                    print(i + 1, n, "helpers", tool, round(elapsed, 2), flush=True)
    return samples


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=7)
    parser.add_argument("--scaling-only", action="store_true", help="Skip the tree builds")
    parser.add_argument("--json", type=Path, required=True)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("Expected positive --rounds")
    host = RUNNER.parent.parent / "tlcompile"
    results = dict(revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                   host_sha256=hashlib.sha256(host.read_bytes()).hexdigest(),
                   os=platform.platform(), node=execute(NODE, "-v").stdout.strip(),
                   go=execute("go", "version").stdout.strip(),
                   scriptc=execute("scriptc", "--version").stdout.strip())
    if not args.scaling_only:
        results["trees_ms"] = trees(args.rounds)
    results["scaling_ms"] = scaling(args.rounds)
    for tool, modes in results.get("trees_ms", {}).items():
        print(tool, {mode: median(times) for mode, times in modes.items()})
    for tool, sizes in results["scaling_ms"].items():
        print(tool, "by helper count", {n: median(t) for n, t in sizes.items()})
    args.json.write_text(json.dumps(results, indent=2) + "\n")
