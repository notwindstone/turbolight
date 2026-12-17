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


def trees(rounds):
    tools = ["Turbolight", "Go", "scriptc"]
    samples = {tool: {"cold": [], "warm": []} for tool in tools}
    for i in range(rounds):
        offset = i % len(tools)
        for tool in tools[offset:] + tools[:offset]:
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


def scaling(rounds):
    sizes = [1, 32, 128, 512]
    samples = {n: [] for n in sizes}
    for i in range(rounds):
        offset = i % len(sizes)
        for n in sizes[offset:] + sizes[:offset]:
            with TemporaryDirectory() as temp:
                directory = Path(temp)
                helpers = [f"export function f{j}(x: number) {{ return x * {j}; }}"
                           for j in range(1, n + 1)]
                calls = [f"  total += f{j}(delta);" for j in range(1, n + 1)]
                source = [*helpers, "export function run(total: number, delta: number) {",
                          *calls, "  return total;", "}"]
                (directory / "fixture.ts").write_text("\n".join(source) + "\n")
                elapsed, value = compile_app("Turbolight", directory)
                ir = json.loads((directory / "image/module.ir.json").read_text())
                if len(ir["nativeEntries"]) != n + 1 or value != 2 + n * (n + 1) / 8:
                    raise ValueError(f"Unexpected image or result for {n} helpers")
                samples[n].append(elapsed)
                print(i + 1, n, "helpers", round(elapsed, 2), flush=True)
    return samples


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=7)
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
    results["trees_ms"] = trees(args.rounds)
    results["scaling_ms"] = scaling(args.rounds)
    for tool, modes in results["trees_ms"].items():
        print(tool, {mode: median(times) for mode, times in modes.items()})
    print("Turbolight by helper count", {n: median(t) for n, t in results["scaling_ms"].items()})
    args.json.write_text(json.dumps(results, indent=2) + "\n")
