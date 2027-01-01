"""Identity and atomic checkpoints shared by the optimization benchmarks."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
from tempfile import NamedTemporaryFile


def environment(directory=None):
    """Keep host overrides out of measurements. A build pair shares only its own caches."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("TURBOLIGHT_")}
    if directory is not None:
        env.update(HOME=str(directory), XDG_CACHE_HOME=str(directory / "cache"),
                   GOCACHE=str(directory / "go-cache"))
        if env.get("NODE_COMPILE_CACHE"):
            env["NODE_COMPILE_CACHE"] = str(directory / "node-cache")
    return env


def checksum(value):
    # Keep order significant. The drivers rotate measurements in input order.
    content = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    return hashlib.sha256(content).hexdigest()


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as binary:
        for chunk in iter(lambda: binary.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def signature(path):
    status = path.stat()
    return status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns


class Inputs:
    """Hash content once per invocation and check for edits between samples."""

    def __init__(self):
        self.files = {}
        self.signatures = {}
        self.digests = {}

    def digest(self, path):
        self.signatures[path] = key = signature(path)
        if key not in self.digests:
            self.digests[key] = sha256(path)
        return self.digests[key]

    def file(self, path):
        self.files[str(path)] = digest = self.digest(path)
        return digest

    def tool(self, name):
        path = shutil.which(name)
        if not path:
            raise SystemExit(f"Missing required tool on PATH: {name}")
        self.file(Path(path).resolve())

    def dependencies(self, root):
        # Saved frontends may have a symlink to another node_modules.
        entries = {}
        visited = set()
        for directory, subdirs, files in os.walk(root, followlinks=True):
            directory = Path(directory)
            self.signatures[directory] = key = signature(directory)
            if key in visited:
                subdirs.clear()
                continue
            visited.add(key)
            subdirs.sort()
            for name in files:
                path = directory / name
                # Some installers leave dangling .bin links to removed tools.
                if path.is_file():
                    entries[str(path.relative_to(root))] = self.digest(path)
        self.files[str(root)] = checksum(sorted(entries.items()))

    def frontend(self, driver):
        self.file(driver)
        for path in sorted(driver.parent.iterdir()):
            if (path.suffix in (".ts", ".js", ".mjs") and not path.name.endswith(".test.mjs")
                    or path.name in ("package.json", "tsconfig.json", "bun.lock", "diagnostic-schema.json")):
                self.file(path)
        self.dependencies(driver.parent / "node_modules")

    def native(self, executable, frozen=True):
        for name in ("snapshot_blob.bin", "icudtl.dat"):
            self.file(executable.parent / name)
        if frozen:
            self.file(executable.parent / "snapshot_frozen.bin")
        return self.file(executable)

    def check(self):
        for path, key in self.signatures.items():
            if not path.exists() or signature(path) != key:
                raise SystemExit(f"Benchmark input changed during measurement: {path}")


def manifest(args, inputs, versions):
    inputs.file(Path(__file__).resolve())
    options = {key: str(value.resolve()) if isinstance(value, Path) else value
               for key, value in vars(args).items() if key not in ("json", "resume")}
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


def write_atomic(path, text):
    with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False, mode="w", encoding="utf-8") as f:
        temp = Path(f.name)
        try:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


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
