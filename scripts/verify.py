#!/usr/bin/env python3
"""Build and verify Turbolight with the pinned checkout tools."""

import argparse
from contextlib import nullcontext
import os
from pathlib import Path
import shlex
import subprocess
import sys

from tool_paths import BUN, NODE, ROOT
from verification_state import results


QUICK_TESTS = ("compile", "diagnostics", "recovery", "runtime", "source-identity")
SHARDS = 8
QUICK_CASES = ("inventory-ledger", "inventory-ledger-no-inline")
BENCHMARKS = {
    "runtime": ["numeric", "--rounds", "1"],
    "scaling": ["--cases", "single", "--helpers", "1,4", "--rounds", "1", "--loads", "1"],
    "builds": ["--scaling-only", "--helpers", "1,4", "--rounds", "1"],
}


def parse(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("level", nargs="?", choices=("quick", "full", "release"), default="quick")
    parser.add_argument("--dry-run", action="store_true", help="print commands without running them")
    parser.add_argument("-j", "--jobs", type=int, default=2, help="build and Node test concurrency (default 2)")
    focus = parser.add_argument_group("quick only, replaces the default tests and cases")
    focus.add_argument("--test", action="append", default=[], metavar="SUITE",
                       help="compiler suite or its path, e.g. invocation (repeatable)")
    focus.add_argument("--case", action="append", default=[], metavar="NAME",
                       help="differential program, e.g. inventory-ledger (repeatable)")
    full = parser.add_argument_group("full and release")
    full.add_argument("--output", type=Path, metavar="DIR", help="result directory (default build-verification)")
    full.add_argument("--resume", action="store_true", help="reuse matching test results and benchmark samples")
    release = parser.add_argument_group("release only")
    release.add_argument("--against", metavar="NAME", help="checkpoint for runtime and scaling (default previous)")
    release.add_argument("--smoke", action="store_true", help="shorten benchmarks, keeping full correctness checks")
    args = parser.parse_args(argv)
    if args.jobs < 1:
        parser.error("--jobs must be positive")
    if args.level != "release" and (args.against is not None or args.smoke):
        parser.error("--against and --smoke require release")
    if args.level == "quick" and (args.output or args.resume):
        parser.error("--output and --resume require full or release")
    if args.level != "quick" and (args.test or args.case):
        parser.error("--test and --case require quick")
    if args.against is None:
        args.against = "previous"
    if args.output is None:
        args.output = Path("build-verification")
    args.reports = args.output / "smoke" if args.smoke else args.output

    suites = {p.name.removesuffix(".test.mjs"): p.relative_to(ROOT)
              for p in sorted((ROOT / "compiler").glob("*.test.mjs"))}
    if args.level != "quick":
        args.test = list(suites)
    elif not args.test and not args.case:
        args.test, args.case = QUICK_TESTS, QUICK_CASES
    else:
        args.test = [str(Path(name)).removeprefix("compiler/").removesuffix(".test.mjs")
                     for name in args.test]
    if not args.test and not args.case:
        parser.error("no compiler test suites found")
    for name in args.test:
        if name not in suites:
            parser.error(f"unknown suite {name!r}, choose from {', '.join(suites)}")
    args.files = [suites[name] for name in args.test]
    return args


def verify(args, execute):
    full = args.level != "quick"
    targets = ["tlcompile", "tlrun", "tlrun-plain"] if full else ["tlcompile", "tlrun"]
    execute([sys.executable, "scripts/build.py", "-j", str(args.jobs), *targets])
    tests = [str(NODE), "--test", f"--test-concurrency={args.jobs}"]
    differential = [str(NODE), "compiler/check-differential.mjs"]
    if not full:
        if args.files:
            execute([*tests, *args.files])
        for name in args.case:
            execute([*differential, "--case", name])
        return

    execute([sys.executable, "scripts/profile_runtime.py"])
    execute(["bash", "scripts/export_v8_patch.sh", "--check"])
    for directory in ("scripts", "benchmarks/optimization"):
        execute([sys.executable, "-m", "unittest", "discover", "-s", directory])
    execute([NODE, "compiler/node_modules/typescript/bin/tsc", "-p", "compiler", "--noEmit"])

    # External host binaries and injected code can change behind a stable path.
    overrides = any(key.startswith("TURBOLIGHT_") or key in (
        "NODE_OPTIONS", "BUN_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_PATH")
        for key, value in os.environ.items() if value)
    if overrides and not args.dry_run:
        print("External overrides set. Running without correctness reuse.", flush=True)
    cache = nullcontext() if args.dry_run or overrides else results(ROOT / args.output, args.resume, args.files)
    with cache as state:
        if state:
            state.run(execute, tests, state.suites, suites=True)
        else:
            execute([*tests, *args.files])
        execute(["bash", "compiler/verify_native_artifact.sh"])
        for index in range(1, SHARDS + 1):
            shard = f"{index}/{SHARDS}"
            command = [*differential, "--shard", shard]
            if state:
                state.run(execute, command, {"differential " + shard: state.differential})
            else:
                execute(command)
    if args.level == "release":
        for suite, smoke in BENCHMARKS.items():
            command = ["./tl", "benchmark", suite]
            if args.smoke:
                command.extend(smoke)
            if suite != "builds":
                command.extend(["--against", args.against])
            command.extend(["--json", args.reports / f"{suite}.json"])
            if args.resume:
                command.append("--resume")
            execute(command)


def main(argv=None):
    args = parse(argv)
    if not args.dry_run:
        tools = [NODE]
        if args.level != "quick" or args.case or "differential" in args.test:
            tools.append(BUN)
        for tool in tools:
            if not tool.is_file() or not os.access(tool, os.X_OK):
                sys.exit(f"Missing executable {tool}. See DEVELOPMENT.md for setup.")
        if args.level == "release":
            # Resolve the moving alias once so both comparisons use the same build.
            from checkpoint import resolve
            args.against = resolve(args.against).name

    def execute(command):
        print("+", shlex.join(map(str, command)), flush=True)
        if args.dry_run:
            return
        try:
            status = subprocess.run(command, cwd=ROOT).returncode
        except OSError as error:
            sys.exit(f"Cannot run {command[0]}: {error}")
        if status:
            sys.exit(status if status > 0 else 128 - status)

    try:
        verify(args, execute)
    except OSError as error:
        sys.exit(f"Verification failed: {error}")


if __name__ == "__main__":
    main()
