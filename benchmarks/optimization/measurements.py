"""Identity and atomic checkpoints shared by the optimization benchmarks."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import sys

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from file_state import InputFiles, checksum, sha256, signature, write_atomic


def environment(directory=None):
    """Keep host overrides out of measurements. A build pair shares only its own caches."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("TURBOLIGHT_")}
    if directory is not None:
        env.update(HOME=str(directory), XDG_CACHE_HOME=str(directory / "cache"),
                   GOCACHE=str(directory / "go-cache"))
        if env.get("NODE_COMPILE_CACHE"):
            env["NODE_COMPILE_CACHE"] = str(directory / "node-cache")
    return env


class Inputs(InputFiles):
    def tool(self, name):
        path = shutil.which(name)
        if not path:
            raise SystemExit(f"Missing required tool on PATH: {name}")
        self.file(Path(path).resolve())

    def frontend(self, driver):
        self.file(driver)
        for path in sorted(driver.parent.iterdir()):
            if (path.suffix in (".ts", ".js", ".mjs") and not path.name.endswith(".test.mjs")
                    or path.name in ("package.json", "tsconfig.json", "bun.lock", "diagnostic-schema.json")):
                self.file(path)
        self.dependencies(driver.parent / "node_modules")

    def deployment(self, executable, frozen=True):
        names = ["snapshot_blob.bin", "icudtl.dat"]
        if frozen:
            names.append("snapshot_frozen.bin")
        return (self.file(executable), *(self.file(executable.parent / name) for name in names))

    def native(self, executable, frozen=True):
        return self.deployment(executable, frozen)[0]

    def comparison_runner(self, current, saved, separate):
        """Isolate image costs from page residency differences between identical files."""
        for path in current, saved:
            if not path.is_file() or not os.access(path, os.X_OK):
                raise SystemExit(f"Missing executable: {path}")
        identical = self.deployment(current) == self.deployment(saved)
        effective = current if identical and not separate else saved
        return dict(current=str(current), saved=str(saved), effective_saved=str(effective), identical=identical)

    def check(self):
        super().check("Benchmark input changed during measurement")


def manifest(args, inputs, versions):
    inputs.file(Path(__file__).resolve())
    inputs.file(SCRIPTS / "file_state.py")
    # A recheck appends fresh samples without changing the initial experiment.
    options = {key: str(value.resolve()) if isinstance(value, Path) else value
               for key, value in vars(args).items() if key not in ("json", "resume", "recheck")}
    cpu = next((line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines()
                if line.startswith("model name")), platform.machine())
    flags = {key: os.getenv(key) for key in (
        "NODE_OPTIONS", "NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE", "NODE_COMPILE_CACHE_PORTABLE",
        "UV_THREADPOOL_SIZE", "BUN_OPTIONS", "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "GOFLAGS", "GOMAXPROCS", "GOCACHE", "GOAMD64", "GOARCH", "GOOS", "CGO_ENABLED",
        "GOGC", "GOMEMLIMIT", "GODEBUG", "GOEXPERIMENT", "GOTOOLCHAIN",
        "LD_PRELOAD", "LD_LIBRARY_PATH", "TMPDIR")}
    return dict(options=options, versions=versions, cpu=cpu, cpus=sorted(os.sched_getaffinity(0)),
                python=platform.python_version(), environment_sha256=checksum(flags), files=inputs.files)


def report_stamp(source, body):
    # Tie the generated output to both its JSON filename and its exact content.
    digest = hashlib.sha256(os.fsencode(source.name) + b"\0" + body).hexdigest()
    return f"<!-- Turbolight benchmark {digest} -->\n"


def generated_report(source, report):
    if report.is_symlink() or not report.is_file():
        return False
    with report.open("rb") as stream:
        line = stream.readline(128)
        return (line.startswith(b"<!-- Turbolight benchmark ") and
                line == report_stamp(source, stream.read()).encode())


def check_report(source, report):
    if report.is_symlink() or (report.exists() and not generated_report(source, report)):
        raise SystemExit(f"Refusing to replace unrelated or edited report {report}. Use a new --json path.")


def write_report_file(source, suffix, text):
    path = source.with_suffix(suffix)
    check_report(source, path)
    write_atomic(path, report_stamp(source, text.encode()) + text)


def restore(path, expected):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.pop("checksum", None) != checksum(data):
            raise ValueError("missing or invalid checksum")
        if expected is not None and data.get("manifest") != expected:
            saved = data["manifest"]
            fields = [key for key in expected if saved.get(key) != expected[key]]
            if "files" in fields:
                names = sorted(k for k in saved["files"].keys() | expected["files"].keys()
                               if saved["files"].get(k) != expected["files"].get(k))
                fields[fields.index("files")] += " " + ", ".join(names[:3])
            raise ValueError("changed " + ", ".join(fields or ["manifest"]))
        return data
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        action = "resume" if expected is not None else "replace"
        raise SystemExit(f"Cannot {action} {path} ({error}). Use a new --json path.") from error


@contextmanager
def checkpoint(args, inputs, versions, initial, *, reports=(".md",)):
    """Only save after the caller has checked an entire unit of work."""
    path = args.json
    if not path:
        if args.resume:
            raise SystemExit("--resume requires --json")
        yield initial, lambda: None
        return
    if path.suffix.lower() in (".md", ".svg"):
        raise SystemExit("Choose a --json path distinct from the Markdown and SVG reports")
    path.parent.mkdir(parents=True, exist_ok=True)
    # Outputs with the same stem share report paths, even with different JSON suffixes.
    lock = path.with_name(f".{path.stem}.benchmark.lock")
    with lock.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit(f"Another benchmark is writing {path}") from None
        if not os.fstat(handle.fileno()).st_nlink:
            raise SystemExit(f"Benchmark lock changed for {path}. Retry the command.")
        try:
            expected = manifest(args, inputs, versions)
            # Clear a prior scaling plot if the next run at this path uses a different driver.
            outputs = [path.with_suffix(suffix) for suffix in (".md", ".svg")
                       if suffix in reports or generated_report(path, path.with_suffix(suffix))]
            for output in (path, *outputs):
                if output.is_symlink() or (output.exists() and
                        (not output.is_file() or signature(output) in inputs.digests)):
                    raise SystemExit(f"Unsafe benchmark output {output}. Use a new --json path.")
            for report in outputs:
                check_report(path, report)
            if args.resume and path.exists():
                data = restore(path, expected)
                print(f"Resuming {path}", flush=True)
            else:
                if path.exists() and path.stat().st_size:
                    restore(path, None)
                data = dict(initial, manifest=expected)

            def save():
                inputs.check()
                result = dict(data, checksum=checksum(data))
                # A partial result must never appear alongside the previous run's summary.
                for report in outputs:
                    check_report(path, report)
                    report.unlink(missing_ok=True)
                outputs.clear()
                write_atomic(path, json.dumps(result, indent=2, allow_nan=False) + "\n")

            yield data, save
        finally:
            lock.unlink(missing_ok=True)
