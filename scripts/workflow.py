"""Thin dispatcher for existing tools. Each tool owns its options and exit status."""
import argparse
import os
import sys

from tool_paths import NODE, ROOT

HELP = """Usage: ./tl COMMAND [options]

  checkpoint [NAME]      Save a validated compiler, runner, sources and V8 patch
  diff [NAME]            Show V8 changes since a checkpoint or the committed patch
  patch [--check]        Show V8 edits, export and verify, or only check the patch
  build [TARGET ...]     Update the compiler and runner with the pinned Ninja
  compile ...            Compile with the pinned Node executable
  verify [LEVEL]         Run quick (default), full or release verification
  benchmark [SUITE]      Measure runtime (default), scaling, builds, checker or recovery
  profile                Attribute compilation time to checker, queries and V8

Run ./tl COMMAND --help for details. See DEVELOPMENT.md for setup.
"""
MEASURE = """Usage: ./tl benchmark [SUITE] [--against NAME] [--resume] [--json FILE] [options]

  runtime [FIXTURE ...]  Compare execution, first call, memory and image size
  scaling                Measure cold and warm builds and image loading
  builds                 Compare application builds with Go and scriptc
  checker                Measure strict TypeScript flow analysis in isolation
  recovery               Probe recovery paths with repeated calls

Runtime and scaling accept --against NAME. Use previous for the latest checkpoint.
All suites and ./tl profile save resumable reports in build-measurements/
by default. Use --json FILE to choose a different path. See ./tl benchmark SUITE --help.
"""
BENCH = ROOT / "benchmarks/optimization"
DRIVERS = {"runtime": "run.py", "scaling": "scaling.py", "builds": "build_times.py",
           "profile": "profile_build.py", "recovery": "recovery_suite.py", "checker": "checker.py"}


def measurement(suite, args):
    parser = argparse.ArgumentParser(prog=f"./tl {suite}", add_help=False, allow_abbrev=False)
    parser.add_argument("--against", action="append")
    opts, rest = parser.parse_known_args(args)
    if opts.against:
        if suite not in ("runtime", "scaling"):
            parser.error("--against requires benchmark runtime or scaling")
        if len(opts.against) != 1 or any(arg.startswith("--previous-") for arg in rest):
            parser.error("choose a single checkpoint or explicit --previous-* paths")
        from checkpoint import resolve
        root = resolve(opts.against[0])
        rest.extend(["--previous-driver", root / "compiler/compile.mjs",
                     "--previous-host", root / "tlcompile", "--previous-runner", root / "dist/tlrun"])
    if not any(str(arg).partition("=")[0] == "--json" for arg in rest):
        rest.extend(["--json", ROOT / "build-measurements" / f"{suite}.json"])
    return [sys.executable, BENCH / DRIVERS[suite], *rest]


def command(argv):
    if not argv or argv[0] in ("--help", "-h", "help"):
        print(HELP, end="")
        return
    name, *args = argv
    if name == "patch":
        parser = argparse.ArgumentParser(prog="./tl patch", allow_abbrev=False,
            description="Show changes since the last export and replace patches/v8.patch after verifying it.")
        parser.add_argument("--check", action="store_true", help="check the current patch without writing it")
        return [ROOT / "scripts/export_v8_patch.sh", "--check" if parser.parse_args(args).check else "--review"]
    if name == "compile":
        return [NODE, ROOT / "compiler/compile.mjs", *args]
    if name in ("build", "verify", "checkpoint", "diff"):
        if name == "diff":
            name, args = "checkpoint", ["--diff", *args]
        return [sys.executable, ROOT / f"scripts/{name}.py", *args]
    if name == "profile":
        return measurement(name, args)
    if name == "benchmark":
        if args in (["--help"], ["-h"]):
            print(MEASURE, end="")
            return
        suite = args.pop(0) if args and not args[0].startswith("-") else "runtime"
        if suite == "profile" or suite not in DRIVERS:
            sys.exit(f"Unknown benchmark suite {suite!r}. See ./tl benchmark --help.")
        return measurement(suite, args)
    sys.exit(f"Unknown command {name!r}. See ./tl --help.")


def main(argv):
    try:
        cmd = command(argv)
        if cmd:
            os.execv(cmd[0], list(map(str, cmd)))
    except OSError as error:
        sys.exit(f"Cannot run Turbolight tool: {error}. See DEVELOPMENT.md for setup.")
