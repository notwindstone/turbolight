#!/usr/bin/env python3
"""Build the patched V8 shell and Turbolight's host and deployment graphs."""

import argparse
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import subprocess
import sys

from tool_paths import BUN, NINJA, OUT, ROOT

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


def run(*, targets=(), jobs=2, verbose=False, explain=False, dry_run=False, quiet=False):
    """Run under locked(). Return False when a dry run finds pending work."""
    targets = targets or ["tlcompile", "tlrun"]
    runtime = [t for t in targets if t != "d8"]
    check_toolchain(runtime)
    flags = ["-j", str(jobs)]
    if verbose:
        flags.append("-v")
    if explain:
        flags.extend(["-d", "explain"])
    if dry_run:
        flags.append("-n")

    def graph(*command, manifest=None):
        result = subprocess.run([NINJA, *flags, *command], text=True, input=manifest,
                                stdout=subprocess.PIPE if dry_run else None)
        if result.stdout and (not quiet or result.returncode):
            print(result.stdout, end="", flush=True)
        result.check_returncode()
        return not dry_run or result.stdout.strip() == "ninja: no work to do."

    # The second graph consumes generated headers and objects from d8.
    # A dry run can't predict their new contents, timestamps or GN commands.
    if not graph("d8"):
        if runtime and not quiet:
            print("Runtime plan deferred until the V8 build is up to date.")
        return False
    if not runtime:
        return True
    # Frontend packaging is independent of application builds. Source-only
    # checkouts keep working with Node when Bun isn't installed.
    frontend = ROOT / "compiler"
    bundled = True
    if "tlcompile" in targets and BUN.is_file() and (frontend / "node_modules/typescript").is_dir():
        command = [BUN, frontend / "bundle.mjs"]
        if dry_run:
            bundled = subprocess.run([*command, "--check"], cwd=frontend).returncode == 0
            if not quiet and not bundled:
                print("BUILD compiler/driver.mjs")
        else:
            subprocess.run(command, cwd=frontend, check=True)
    from build_runtime import generate
    manifest = generate(NINJA, dry_run)
    if dry_run:
        return graph("-f", "/dev/stdin", *runtime, manifest=manifest) and bundled
    return graph("-f", "runtime/build.ninja", *runtime)


@contextmanager
def locked():
    """Serialize graph generation, both Ninja runs and copies of build outputs."""
    previous = Path.cwd()
    lock = os.open(OUT, os.O_RDONLY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"Waiting for another build in {OUT}", file=sys.stderr, flush=True)
            fcntl.flock(lock, fcntl.LOCK_EX)
        os.chdir(OUT)
        yield
    finally:
        os.close(lock)
        os.chdir(previous)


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
        parser.error(f"Generate {OUT}/build.ninja with GN first (see DEVELOPMENT.md).")
    try:
        with locked():
            run(**vars(args))
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)


if __name__ == "__main__":
    main()
