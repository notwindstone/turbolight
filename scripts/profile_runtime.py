#!/usr/bin/env python3
"""Refresh or check the offline tlrun startup order. Run after building tlrun-plain."""
import argparse
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
PLAIN = ROOT / "v8/out/x64.release/runtime/tlrun-plain"
ORDER = ROOT / "runtime/tlrun.order"
NODE = ROOT / "tools/node-v26.15.0-linux-x64/bin/node"


def text_symbols(binary):
    output = subprocess.check_output(["nm", "--defined-only", binary], text=True)
    for line in output.splitlines():
        fields = line.split()
        if len(fields) == 3 and fields[1] in ("T", "t", "W"):
            yield fields[2], int(fields[0], 16)


def sample(directory, images, event, period, repeats):
    data = directory / event
    # Keep one recording per event. Each child starts a new isolate and executes
    # one tiny call, so long-running application loops cannot dominate the order.
    subprocess.run(["perf", "record", "-q", "-o", data, "-e", event, "-c", str(period),
                    "--", "sh", "-ec", '''
        runner=$1; count=$2; shift 2
        while [ "$count" -gt 0 ]; do
            for image do "$runner" "$image" '[1,0.25]' >/dev/null; done
            count=$((count - 1))
        done
    ''', "profile", PLAIN, str(repeats), *images], check=True)
    output = subprocess.check_output(["perf", "script", "-i", data, "--no-demangle",
                                      "-F", "ip,sym,dso", "--comms", PLAIN.name], text=True)
    suffix = f" ({PLAIN})"
    for line in output.splitlines():
        if line.endswith(suffix):
            _, symbol = line[:-len(suffix)].split(maxsplit=1)
            yield symbol


def collect(directory, symbols):
    images = []
    for profile, flags in [("default", []), ("compat", ["--compat"])]:
        dest = directory / profile
        subprocess.run([NODE, ROOT / "compiler/compile.mjs", *flags,
                        ROOT / "benchmarks/numeric/fixture.ts", "--module", "run", "[]", dest],
                       check=True)
        images.append(dest / "app.tli")
    # First seen on a page fault, then additional functions found by CPU sampling.
    order = {}
    for event, period, repeats in [("minor-faults", 1, 5), ("cycles:u", 40000, 50)]:
        hits = [s for s in sample(directory, images, event, period, repeats) if s in symbols]
        if not hits:
            raise SystemExit(f"No tlrun text samples for {event}")
        order.update(dict.fromkeys(hits))
    return list(order)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh", action="store_true", help="Replace the checked-in order using perf")
    args = parser.parse_args()
    symbols = {name for name, _ in text_symbols(PLAIN)}
    if args.refresh:
        with TemporaryDirectory() as temp:
            order = collect(Path(temp), symbols)
        ORDER.write_text("".join(s + "\n" for s in order))
    else:
        order = ORDER.read_text().splitlines()
    matched = symbols.intersection(order)
    print(f"{len(matched)} of {len(order)} order entries match distinct tlrun-plain text symbols")
    if not order or len(matched) != len(order):
        raise SystemExit("Check for stale or duplicate entries and refresh the profile")
    if not args.refresh:
        for binary in (PLAIN, PLAIN.with_name("tlrun")):
            pages = {address // 4096 for name, address in text_symbols(binary) if name in matched}
            print(f"{binary.name}: entry points span {len(pages)} distinct 4 KiB pages")
