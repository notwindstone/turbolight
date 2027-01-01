#!/usr/bin/env python3
"""Refresh or check the offline tlrun startup order. Run after building tlrun-plain."""
import argparse
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from tool_paths import NODE, OUT, ROOT

PLAIN = OUT / "runtime/tlrun-plain"
ORDER = ROOT / "runtime/tlrun.order"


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


def build_image(directory, fixture, *flags):
    dest = directory / (fixture + "".join(flags))
    subprocess.run([NODE, ROOT / "compiler/compile.mjs", *flags,
                    ROOT / "benchmarks" / fixture / "fixture.ts", "--module", "run", "[]", dest],
                   check=True)
    return dest / "app.tli"


def collect(directory, symbols, images):
    # First seen on a page fault, then additional functions found by CPU sampling.
    order = {}
    for event, period, repeats in [("minor-faults", 1, 5), ("cycles:u", 40000, 50)]:
        hits = [s for s in sample(directory, images, event, period, repeats) if s in symbols]
        if not hits:
            raise SystemExit(f"No tlrun text samples for {event}")
        order.update(dict.fromkeys(hits))
    return list(order)


def extend(directory, symbols, images, order):
    # Translated blocks cover short functions that are unlikely to incur a
    # page fault or collect a cycle sample. Keep the native samples first.
    trace = directory / "translation.log"
    names = dict.fromkeys(order)
    for image in images:
        command = [PLAIN, image, "[1,0.25]"]
        expected = subprocess.check_output(command)
        actual = subprocess.check_output(["qemu-x86_64", "-cpu", "max",
                                          "-d", "in_asm", "-D", trace, *command])
        if actual != expected:
            raise SystemExit(f"Emulated result differs for {image}")
        with trace.open() as source:
            hits = [line[4:].strip() for line in source if line.startswith("IN: ")]
        if "main" not in hits:
            raise SystemExit(f"No tlrun main in QEMU trace for {image}")
        names.update(dict.fromkeys(name for name in hits if name in symbols))
    return list(names)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh", action="store_true", help="Replace the checked-in order using perf")
    parser.add_argument("--extend-qemu", action="store_true",
                        help="Append startup symbols from qemu-x86_64 block translation")
    args = parser.parse_args()
    symbols = {name for name, _ in text_symbols(PLAIN)}
    order = [] if args.refresh else ORDER.read_text().splitlines()
    if args.refresh or args.extend_qemu:
        with TemporaryDirectory() as temp:
            directory = Path(temp)
            images = [build_image(directory, "numeric"), build_image(directory, "numeric", "--compat")]
            if args.refresh:
                order = collect(directory, symbols, images)
            if args.extend_qemu:
                images.append(build_image(directory, "inventory"))
                order = extend(directory, symbols, images, order)
    matched = symbols.intersection(order)
    print(f"{len(matched)} of {len(order)} order entries match distinct tlrun-plain text symbols")
    if not order or len(matched) != len(order):
        raise SystemExit("Check for stale or duplicate entries and refresh the profile")
    if args.refresh or args.extend_qemu:
        ORDER.write_text("".join(s + "\n" for s in order))
    else:
        for binary in (PLAIN, PLAIN.with_name("tlrun")):
            pages = {address // 4096 for name, address in text_symbols(binary) if name in matched}
            print(f"{binary.name}: entry points span {len(pages)} distinct 4 KiB pages")
