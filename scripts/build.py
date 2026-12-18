#!/usr/bin/env python3
"""Build the patched V8 shell and Turbolight's host and deployment graphs."""

import argparse
import fcntl
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "v8/out/x64.release"
NINJA = ROOT / "v8/third_party/ninja/ninja"
# Keep these together when updating the CIPD package pinned in v8/DEPS.
VERSION = "1.12.1"
LOG_HEADER = b"# ninja log v6\n"
DEPS_HEADER = b"# ninjadeps\n\x04\x00\x00\x00"


def check_toolchain(runtime):
    if not NINJA.is_file() or not os.access(NINJA, os.X_OK):
        sys.exit(f"Missing executable {NINJA}. Sync the pinned V8 dependencies.")
    version = subprocess.check_output([NINJA, "--version"], text=True).strip()
    if version != VERSION:
        sys.exit(f"{NINJA} reported {version}, expected {VERSION}. Check v8/DEPS and resync.")
    # Even ninja -n can unlink a foreign log. Preflight *both* graphs
    # before building anything, including before querying command templates.
    for directory in ([OUT, OUT / "runtime"] if runtime else [OUT]):
        for name, header in [(".ninja_log", LOG_HEADER), (".ninja_deps", DEPS_HEADER)]:
            path = directory / name
            if path.exists():
                with path.open("rb") as stream:
                    actual = stream.read(len(header))
                if actual != header:
                    recovery = ("regenerate with GN" if directory == OUT else
                                "rerun scripts/build.py to rebuild just the runtime graph")
                    sys.exit(f"Incompatible {path} (found {actual!r}, expected {header!r}). "
                             f"Logs untouched. Restore a matching {directory} or move that "
                             f"directory aside and {recovery}.")


def run(args):
    targets = args.targets or ["tlcompile", "tlrun"]
    runtime = [t for t in targets if t != "d8"]
    check_toolchain(runtime)
    flags = ["-j", str(args.jobs)]
    if args.verbose:
        flags.append("-v")
    if args.explain:
        flags.extend(["-d", "explain"])
    if args.dry_run:
        flags.append("-n")
    # The second graph consumes generated headers and objects from d8.
    # A dry run can't predict their new contents, timestamps or GN commands.
    result = subprocess.run([NINJA, *flags, "d8"], text=True,
                            stdout=subprocess.PIPE if args.dry_run else None)
    if result.stdout:
        print(result.stdout, end="", flush=True)
    result.check_returncode()
    if args.dry_run and runtime and result.stdout.strip() != "ninja: no work to do.":
        print("Runtime plan deferred until the V8 build is up to date.")
        return
    if runtime:
        from build_runtime import generate
        manifest = generate(NINJA, args.dry_run)
        if args.dry_run:
            subprocess.run([NINJA, "-f", "/dev/stdin", *flags, *runtime],
                           input=manifest, text=True, check=True)
        else:
            subprocess.run([NINJA, "-f", "runtime/build.ninja", *flags, *runtime], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", nargs="*", metavar="TARGET",
                        help="d8, tlcompile, tlrun, tlrun-plain or a runtime/... target (default: all except plain)")
    parser.add_argument("-j", "--jobs", type=int, default=2)
    parser.add_argument("-n", "--dry-run", action="store_true", help="show planned work without building")
    parser.add_argument("--explain", action="store_true", help="ask Ninja why targets need rebuilding")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()
    for target in args.targets:
        if target not in ("d8", "tlcompile", "tlrun", "tlrun-plain") and not target.startswith("runtime/"):
            parser.error(f"unknown target {target!r}")
    if args.jobs < 1:
        parser.error("jobs must be positive")
    if not (OUT / "build.ninja").is_file():
        parser.error(f"Generate {OUT}/build.ninja with GN first (see ARCHITECTURE.md).")
    os.chdir(OUT)
    # Serialize graph generation, response-file updates and both Ninja runs.
    lock = os.open(".", os.O_RDONLY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"Waiting for another build in {OUT}", file=sys.stderr, flush=True)
            fcntl.flock(lock, fcntl.LOCK_EX)
        run(args)
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    finally:
        os.close(lock)


if __name__ == "__main__":
    main()
