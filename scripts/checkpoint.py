#!/usr/bin/env python3
"""Save a runnable comparison build or review V8 edits against a saved patch."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

import build
from build_runtime import RUNTIME_DATA
from tool_paths import BUN, NINJA, NODE, OUT, ROOT

SAVED = ROOT / "build-checkpoints"
EXPORT = ROOT / "scripts/export_v8_patch.sh"
RUNTIME = ("tlcompile", *RUNTIME_DATA, "dist/tlrun", *("dist/" + f for f in RUNTIME_DATA))
INPUTS = ("tl", "compiler", "runtime", "scripts", "patches", "benchmarks", "v8-pin.json")


def git(*args, root=ROOT, **kwargs):
    return subprocess.check_output(["git", *args], cwd=root, **kwargs)


def pin():
    return json.loads((ROOT / "v8-pin.json").read_text())["commit"]


def versions():
    tools = dict(node=NODE, bun=BUN, ninja=NINJA, gn=ROOT / "v8/buildtools/linux64/gn",
                 clang=ROOT / "v8/third_party/llvm-build/Release+Asserts/bin/clang")
    return {key: subprocess.check_output([tool, "--version"], text=True).splitlines()[0]
            for key, tool in tools.items() if tool.is_file()}


def directory(name):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name) or name == "previous":
        sys.exit(f"Invalid checkpoint name {name!r}. Use a simple name other than 'previous'.")
    return SAVED / name


def inventory(root):
    files = {}
    for path in root.rglob("*"):
        if path.is_symlink():
            sys.exit(f"Unexpected link in checkpoint: {path}")
        if path == root / "manifest.json" or path.is_dir():
            continue
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1 << 20), b""):
                digest.update(chunk)
        files[str(path.relative_to(root))] = digest.hexdigest()
    required = (*RUNTIME, "compiler/compile.mjs", "compiler/node_modules/typescript/package.json",
                "args.gn", "project.patch", "v8.patch")
    for name in required:
        if name not in files:
            sys.exit(f"Missing checkpoint file {root / name}")
    for name in ("tlcompile", "dist/tlrun"):
        if not os.access(root / name, os.X_OK):
            sys.exit(f"Expected executable {root / name}")
    for name in RUNTIME_DATA:
        if files[name] != files["dist/" + name]:
            sys.exit(f"Host and runner have different {name}. Build both before saving.")
    return files


def warn(path, current):
    if not current:
        print(f"Warning: {path.name} had pending build work. Saved sources may differ "
              "from the binaries. Use python3 scripts/build.py --dry-run --explain to inspect.",
              file=sys.stderr)


def load(name):
    try:
        if name == "previous":
            alias = SAVED / "previous"
            if not alias.is_symlink():
                sys.exit("No previous checkpoint. Save a build first with ./tl checkpoint.")
            name = os.readlink(alias)
        root = directory(name)
        if root.is_symlink() or (root / "manifest.json").is_symlink():
            sys.exit(f"Unexpected checkpoint link: {root}")
        if not root.is_dir():
            sys.exit(f"No checkpoint {name!r} under {SAVED}. Use ./tl checkpoint to save one.")
        manifest = json.loads((root / "manifest.json").read_text())
        expected = manifest["sha256"]
        if manifest["name"] != name or not isinstance(expected, dict):
            sys.exit(f"Invalid manifest for checkpoint {name!r}")
        actual = inventory(root)
        if actual != expected:
            changed = sorted(path for path in actual.keys() | expected.keys()
                             if actual.get(path) != expected.get(path))
            sys.exit(f"Checkpoint {name!r} failed integrity verification: {', '.join(changed)}")
        warn(root, manifest["build_current"])
        return root, manifest["v8_pin"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Cannot open checkpoint {name!r}: {error}")


def resolve(name):
    """Validate a named checkpoint or pin 'previous' to its current target."""
    return load(name)[0]


def copy_project(stage):
    """Capture working files and new build inputs without touching the real index."""
    revision = git("rev-parse", "HEAD", text=True).strip()
    env = dict(os.environ, GIT_INDEX_FILE=str(stage.parent / "index"))
    git("read-tree", revision, env=env)
    git("add", "-u", env=env)
    extra = git("ls-files", "-z", "--others", "--exclude-standard", "--", *INPUTS, env=env)
    if extra:
        git("--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul",
            env=env, input=extra)
    patch = git("diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color",
                "--src-prefix=a/", "--dst-prefix=b/", revision, env=env)
    (stage / "project.patch").write_bytes(patch)
    # Use the same snapshot as the patch, even if an editor saves another change.
    sources = git("ls-files", "-z", "--", "compiler", env=env)
    git("checkout-index", "--stdin", "-z", f"--prefix={stage}/", input=sources, env=env)
    # Bun's .bin can have dangling command aliases. The driver imports packages directly.
    modules = "compiler/node_modules"
    shutil.copytree(ROOT / modules, stage / modules, ignore=shutil.ignore_patterns(".bin"))
    bundle = ROOT / "compiler/driver.mjs"
    if bundle.is_file():
        shutil.copy2(bundle, stage / "compiler")
    return revision


def publish(stage, target, **metadata):
    manifest = dict(name=target.name, tools=versions(), sha256=inventory(stage), **metadata)
    (stage / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    latest = stage.parent / "previous"
    latest.symlink_to(target.name)
    stage.rename(target)
    latest.replace(SAVED / "previous")
    warn(target, manifest["build_current"])
    return target


def save(name):
    SAVED.mkdir(exist_ok=True)
    with build.locked(), tempfile.TemporaryDirectory(dir=SAVED) as scratch:
        now = datetime.now(timezone.utc)
        target = directory(name or now.strftime("%Y%m%dT%H%M%S.%fZ"))
        if target.exists() or target.is_symlink():
            sys.exit(f"Checkpoint already exists: {target}")
        latest = SAVED / "previous"
        if latest.exists() and not latest.is_symlink():
            sys.exit(f"Refusing to overwrite {latest}")
        stage = Path(scratch) / "payload"
        (stage / "dist").mkdir(parents=True)
        current = build.run(dry_run=True, quiet=True)
        for path in RUNTIME:
            shutil.copy2(OUT / "runtime" / path, stage / path)
        shutil.copy2(OUT / "args.gn", stage)
        revision = copy_project(stage)
        with (stage / "v8.patch").open("wb") as patch:
            subprocess.run(["bash", EXPORT, "--snapshot"], stdout=patch, check=True)
        return publish(stage, target, created=now.isoformat(), revision=revision, v8_pin=pin(),
                       v8_revision=git("rev-parse", "HEAD", root=ROOT / "v8", text=True).strip(),
                       build_current=current)


def diff(name):
    with tempfile.TemporaryDirectory() as temp:
        if name:
            root, baseline = load(name)
            patch = root / "v8.patch"
        else:
            baseline = json.loads(git("show", "HEAD:v8-pin.json"))["commit"]
            patch = Path(temp) / "v8.patch"
            patch.write_bytes(git("show", "HEAD:patches/v8.patch"))
        if baseline != pin():
            sys.exit(f"Baseline V8 pin {baseline} differs from the current pin {pin()}")
        subprocess.run(["bash", EXPORT, "--diff", patch], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("name", nargs="?", help="new checkpoint name (default UTC timestamp), "
                        "or an existing name or 'previous' with --diff")
    parser.add_argument("--diff", action="store_true",
                        help="show V8 changes since NAME or HEAD:patches/v8.patch")
    args = parser.parse_args()
    try:
        if args.diff:
            diff(args.name)
        else:
            print(save(args.name))
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Checkpoint failed: {error}")


if __name__ == "__main__":
    main()
