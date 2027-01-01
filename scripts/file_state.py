"""Content identity and atomic state files for verification and benchmarks."""
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def checksum(value):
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


class InputFiles:
    """Hash content once per invocation and check for edits before publishing a result."""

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

    def dependencies(self, root):
        # Saved frontends may have a symlink to another node_modules.
        entries = {}
        visited = set()
        def fail(error):
            raise error

        for directory, subdirs, files in os.walk(root, followlinks=True, onerror=fail):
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

    def check(self, message):
        for path, key in self.signatures.items():
            if not path.exists() or signature(path) != key:
                raise SystemExit(f"{message}: {path}")
