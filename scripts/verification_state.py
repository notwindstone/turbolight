"""Local evidence for the expensive Node test suites and differential shards."""
from contextlib import contextmanager
import fcntl
import json
import os
import platform

from build_runtime import RUNTIME_DATA
from file_state import InputFiles, checksum, signature, write_atomic
from tool_paths import BUN, NODE, OUT, ROOT


def identities(inputs, suites):
    """Fingerprint the files tests execute, including ignored native outputs."""
    compiler = ROOT / "compiler"
    inputs.signatures[compiler] = signature(compiler)
    if sorted(suites) != sorted(p.relative_to(ROOT) for p in compiler.glob("*.test.mjs")):
        raise SystemExit("Compiler test discovery changed during verification. Retry.")
    inputs.dependencies(compiler / "node_modules")
    frontend = [NODE, ROOT / "v8-pin.json", ROOT / "patches/v8.patch", ROOT / "scripts/run_image.sh",
                *(ROOT / "scripts" / name for name in ("verify.py", "verification_state.py", "file_state.py"))]
    for path in sorted(compiler.iterdir()):
        if path.name in ("node_modules", "differential", "test-support.mjs", "check-differential.mjs"):
            continue
        if path.is_dir():
            inputs.dependencies(path)
        elif not path.name.endswith(".test.mjs"):
            frontend.append(path)

    # The checked-in fixtures can import adjacent modules. Exclude the
    # benchmark drivers, which have their own tests and measurement manifests.
    fixtures = ROOT / "benchmarks"
    inputs.signatures[fixtures] = signature(fixtures)
    for directory in sorted(fixtures.iterdir()):
        if directory.is_dir() and directory.name != "optimization":
            inputs.dependencies(directory)
    runtime = OUT / "runtime"
    for directory, names in [(runtime, ("tlcompile", *RUNTIME_DATA)),
                             (runtime / "dist", ("tlrun", *RUNTIME_DATA))]:
        frontend.extend(directory / name for name in names)
    for path in frontend:
        inputs.file(path)

    # Only the digest goes to disk. Include flags affecting either runtime
    # and the native TypeScript process. External overrides bypass reuse.
    flags = sorted((key, value) for key, value in os.environ.items()
                   if key.startswith(("NODE_", "BUN_", "GO", "TS_", "LD_", "LC_"))
                   or key in ("HOME", "LANG", "PATH", "TMPDIR", "TZ"))
    # File contents alone do not capture a lost execute bit.
    commands = [NODE, BUN, OUT / "d8", runtime / "tlcompile", runtime / "dist/tlrun",
                ROOT / "scripts/run_image.sh"]
    for path in commands:
        if not os.access(path, os.X_OK):
            raise SystemExit(f"Missing executable {path}")
    common = checksum([platform.uname(), flags, sorted(inputs.files.items())])
    inputs.dependencies(compiler / "differential")
    differential = checksum([common, inputs.files[str(compiler / "differential")],
                             inputs.digest(compiler / "check-differential.mjs"), inputs.digest(BUN)])
    tests = checksum([common, inputs.digest(compiler / "test-support.mjs"),
                      *(inputs.digest(OUT / name) for name in ("d8", "snapshot_blob.bin", "icudtl.dat")),
                      *(inputs.digest(runtime / name) for name in ("tlrun.map", "tlrun.rsp", "tlcompile.rsp"))])
    return {str(suite): checksum([tests, inputs.digest(ROOT / suite),
                                  differential if suite.name == "differential.test.mjs" else None])
            for suite in suites}, differential


class Results:
    def __init__(self, path, resume, suites):
        self.inputs = InputFiles()
        self.suites, self.differential = identities(self.inputs, suites)
        self.path = path
        self.passed = {}
        if path.is_symlink() or path.exists() and not path.is_file():
            raise SystemExit(f"Unsafe verification state path {path}")
        if path.exists():
            try:
                data = json.loads(path.read_text())
                passed = data["passed"]
                if not isinstance(passed, dict) or data["checksum"] != checksum(passed):
                    raise ValueError("invalid checksum")
            except (ValueError, KeyError, TypeError) as error:
                raise SystemExit(f"Invalid verification state {path}. Move it aside and retry.") from error
            if resume:
                self.passed = passed
            else:
                # A failed or interrupted fresh run supersedes the old evidence.
                self.save()

    def save(self):
        data = dict(passed=self.passed, checksum=checksum(self.passed))
        write_atomic(self.path, json.dumps(data, indent=2) + "\n")

    def run(self, execute, command, checks, *, suites=False):
        """Node isolates suites in separate processes. Publish a batch only on success."""
        pending = {name: checksum([command, name, digest]) for name, digest in checks.items()}
        hits = [key for key in pending if self.passed.get(key) == pending[key]]
        if hits:
            print("Reusing", ", ".join(hits), flush=True)
            for key in hits:
                del pending[key]
        if not pending:
            return
        execute([*command, *pending] if suites else command)
        self.inputs.check("Verification input changed")
        self.passed.update(pending)
        self.save()


@contextmanager
def results(directory, resume, suites):
    directory.mkdir(parents=True, exist_ok=True)
    lock = os.open(directory, os.O_RDONLY)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit(f"Another verification is writing {directory}") from None
        state = Results(directory / "correctness.json", resume, suites)
        yield state
        state.inputs.check("Verification input changed")
    finally:
        os.close(lock)
