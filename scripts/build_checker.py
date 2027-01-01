#!/usr/bin/env python3
"""Build the optional Linux x64 TypeScript checker from a local source archive."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from tool_paths import NODE, ROOT

REVISION = "75280642094620aaa7fa01077be1f456d0178655"
ARCHIVE_SHA256 = "f728ab0fc14cc595be56fa03785b8be8a2277cc8e4fe631282cd9a9da043495a"
VERSION = "7.1.1-rc"
PATCH = ROOT / "patches/typescript.patch"


def library_directory():
    # Follow TypeScript's own dependency lookup, even for nested packages.
    package = subprocess.check_output([NODE, "--input-type=module", "-e", """
        import { createRequire } from "node:module";
        const ts = createRequire(import.meta.resolve("typescript/package.json"));
        console.log(ts.resolve("@typescript/typescript-linux-x64/package.json"));
    """], cwd=ROOT / "compiler", text=True).strip()
    return Path(package).parent / "lib"


def validate(candidate, lib):
    """Compare strict diagnostics before replacing an installed checker."""
    # The noembed build discovers declarations beside its executable.
    directory = candidate.parent
    for library in lib.glob("lib*.d.ts"):
        (directory / library.name).symlink_to(library)
    if subprocess.check_output([candidate, "--version"], text=True).strip() != f"Version {VERSION}":
        raise SystemExit("Unexpected TypeScript checker version")
    cases = {
        "limit": "export function run(x: number) {\n" + "x += 1;\n" * 2000 + "return x; }",
        "valid": "export function run(x: number) {\n" + "x += 1;\n" * 1999 + "return x; }",
        "mixed": """export function run(x: number | undefined, y: number) {
            if (x === undefined) return 0;
            x++; y += x; x -= y;
            { let x = ""; x += "a"; x += "b"; }
            try { x++; y += x; } finally { y++; x -= y; }
            const invalid: 1 = x;
        }""",
    }
    for name, source in cases.items():
        (directory / f"{name}.ts").write_text(source)
    config = dict(compilerOptions=dict(target="ES2023", module="ESNext", strict=True,
                                       types=[], noEmit=True, skipLibCheck=False),
                  files=[f"{name}.ts" for name in cases])
    (directory / "tsconfig.json").write_text(json.dumps(config))

    def diagnostics(compiler):
        proc = subprocess.run([compiler, "-p", "tsconfig.json", "--pretty", "false", "--locale", "en"],
                              cwd=directory, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if proc.returncode != 2 or proc.stdout.count("error TS") != 2 or \
                "error TS2563:" not in proc.stdout or "error TS2322:" not in proc.stdout:
            raise SystemExit(f"Unexpected diagnostics from {compiler}\n{proc.stdout}")
        return proc.stdout

    if diagnostics(lib / "tsc") != diagnostics(candidate):
        raise SystemExit("Checker diagnostics differ from the pinned compiler")


def build(archive, go, allow_downloads):
    # Hash and extract the same bytes. Only the pinned GitHub archive is
    # accepted, including the revision prefix on every selected path.
    data = archive.read_bytes()
    if hashlib.sha256(data).hexdigest() != ARCHIVE_SHA256:
        raise SystemExit(f"Expected TypeScript {REVISION} source archive, SHA-256 {ARCHIVE_SHA256}")
    lib = library_directory()
    if not (lib / "tsc").is_file() or not (lib / "lib.es2023.d.ts").is_file():
        raise SystemExit(f"Missing native TypeScript package in {lib}. Install compiler dependencies first.")
    if json.loads((lib.parent / "package.json").read_text())["version"] != VERSION:
        raise SystemExit(f"Expected native TypeScript {VERSION}")
    env = dict(os.environ, GOMAXPROCS="2", GOOS="linux", GOARCH="amd64", GOFLAGS="")
    if not allow_downloads:
        # Still verify Go modules against the pinned go.sum files. Disable
        # toolchain downloads, proxies, direct VCS and online sumdb queries.
        env.update(GOTOOLCHAIN="local", GOPROXY="off", GONOPROXY="none",
                   GOVCS="*:off", GOSUMDB="off")
    # Keep all staging out of the installed packages so that verification
    # and checkpoints cannot see temporary files or validation symlinks.
    with tempfile.TemporaryDirectory(prefix="build-checker-", dir=ROOT) as scratch:
        dest = Path(scratch) / "tl-tsc"
        prefix = f"TypeScript-{REVISION}/"
        subprocess.run(["tar", "-xzf", "-", "--strip-components=1", "--exclude=*/tsc/testdata",
                        prefix + "tsc", prefix + "tools", prefix + "go.work"],
                       cwd=scratch, input=data, check=True)
        subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "-i", PATCH], cwd=scratch, check=True)
        env.update(GOTMPDIR=scratch, GOWORK=str(Path(scratch) / "go.work"))
        subprocess.run([go, "build", "-buildvcs=false", "-trimpath", "-mod=readonly",
                        "-tags=noembed", "-o", dest, "./cmd/tsc"],
                       cwd=Path(scratch) / "tsc", env=env, check=True)
        validate(dest, lib)
        dest.replace(lib / "tl-tsc")
    print(lib / "tl-tsc")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help=f"https://codeload.github.com/microsoft/TypeScript/tar.gz/{REVISION}")
    parser.add_argument("--go", default="go", help="Go 1.27 or later executable")
    parser.add_argument("--allow-downloads", action="store_true", help="Permit Go toolchain and module downloads")
    args = parser.parse_args()
    executable = shutil.which(args.go)
    if executable is None:
        parser.error(f"Go executable not found: {args.go}")
    build(args.archive, Path(executable).resolve(), args.allow_downloads)
