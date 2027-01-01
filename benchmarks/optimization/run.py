"""Compare Turbolight, Go, Node, Bun and scriptc on equivalent workloads."""
import argparse
import hashlib
import json
import os
import platform
from pathlib import Path
from math import gcd
import re
import shutil
from statistics import median, quantiles
import subprocess
from tempfile import TemporaryDirectory
from time import perf_counter

ROOT = Path(__file__).resolve().parents[2]
NODE = ROOT / "tools/node-v26.15.0-linux-x64/bin/node"
BUN = ROOT / "tools/bun-linux-x64/bun"
SCRIPTC = Path(shutil.which("scriptc") or ROOT / "tools/scriptc/node_modules/.bin/scriptc").absolute()
RUNNER = ROOT / "v8/out/x64.release/runtime/dist/tlrun"
PLAIN = RUNNER.parent.parent / "tlrun-plain"
EXTRA_RUNNERS = {}
D8 = ROOT / "v8/out/x64.release/d8"
DRIVER = ROOT / "compiler/compile.mjs"
INLINE_COUNTS = {"chain-single": 2, "chain-direct": 2, "chain-barrel": 2, "inventory": 3,
                 "numeric": 0, "trees": 0, "arrays": 0, "maps": 0, "matrix": 0,
                 "publication": 1, "mutation": 2, "paths": 2, "composition": 3}
# Frozen expectations from the saved builds. Keep them independent of the
# current policy and of any traces collected by the comparison itself.
RECOVERY_INLINE_COUNTS = {
    "chain-single": 2, "chain-direct": 2, "chain-barrel": 2, "numeric": 0,
    "trees": 2, "arrays": 0, "maps": 0, "matrix": 0, "publication": 1,
    "mutation": 2, "paths": 2, "composition": 3, "matrix-kernel": 0,
    "array-private-reverse": 0, "escape": 1, "returns": 1, "wide": 1, "nested": 1,
}
SAVED_INLINE_COUNTS = {
    # 3c630fc and 23a4f08
    "d9dea639dbe904b31d675308691f2d74f584aa18e0ce3645dda523c4796740bf": RECOVERY_INLINE_COUNTS,
    "9fd4e9c90dbb6490d7e988f8f148878f5af60f89b4d90ae9a89657b5d755c366": RECOVERY_INLINE_COUNTS,
    # Original milestone 2 build in REGIONS.md
    "7e33682bb4e95374b7aa10bd8a34c6ee62ba85d05b275c7315497b09d4c6838f":
        {**RECOVERY_INLINE_COUNTS, "trees": 0},
    # e379cec
    "1e7a06976564ae19f04f59b2ea4785fc8d8d83c104cbba6b166a9060e0229f0c":
        {**RECOVERY_INLINE_COUNTS, "trees": 0},
    # a69b64a, invocation-only deoptimization
    "9b2066e93b36a466afc89aa836eac8082beb31561033cf312fe4c466a121c76a":
        {**RECOVERY_INLINE_COUNTS, "trees": 0},
    # 624931b, before shared binding and range-based source checks
    "32ed8bea2b80963e6f91aa173b13ae4061d0711201f91681f5cc3c4e49c60401":
        {**RECOVERY_INLINE_COUNTS, "trees": 0, "inventory": 3},
}
PREVIOUS_INLINE_COUNTS = {}
FIXTURES = {
    "chain-single": (), "chain-direct": (), "chain-barrel": (),
    "numeric": (), "arrays": (), "trees": ("closed-call=run functions=3 record-bytes=16",), "maps": (), "matrix": (),
    "publication": ("materialize-before-call=",),
    "mutation": ("writebacks=1 function=advance", "aggregate-call=advance inputs=DD outputs=D"),
    "composition": ("aggregate-call=particle inputs=DD", "aggregate-call=advance inputs=DD",
                    "aggregate-call=score inputs=DD outputs=D", "field-demand=110 parameters=2 results=2"),
    "paths": ("field-demand=1100 parameters=2 results=2",
              "aggregate-call=distance inputs=DD outputs=D"),
    "nested": ("field-demand=1100 parameters=2 results=2",),
    "wide": ("field-demand=100000001 parameters=2 results=2",),
    "escape": ("unboxed-call=score",),
    "returns": ("unboxed-call=step",),
}
# The entry always stays in fixture.ts. Move the same helper definitions
# together so only the call boundary changes between measurements.
LINKED = {
    "escape": ("score",), "returns": ("step",),
    "composition": ("particle", "advance", "score"),
    "mutation": ("particle", "advance"), "loop-call": ("accumulate",),
    "typed-call": ("read",), "mutable-call": ("offset",),
    "recursive-call": ("sum",),
}
LAYOUTS = {f"{base}-{layout}": (base, layout)
           for base in LINKED for layout in ("single", "direct", "barrel")}


def layout_source(name, directory):
    base, layout = LAYOUTS[name]
    source = ROOT / "benchmarks" / base
    if layout == "single":
        return source
    work = directory / "linked"
    work.mkdir()
    helpers, entry = (source / "fixture.ts").read_text().split("export function run(", 1)
    (work / "helpers.ts").write_text(helpers)
    if layout == "barrel":
        (work / "barrel.ts").write_text('export * from "./helpers";\n')
    module = "barrel" if layout == "barrel" else "helpers"
    imports = ", ".join(LINKED[base])
    (work / "fixture.ts").write_text(
        f'import {{ {imports} }} from "./{module}";\nexport function run(' + entry)
    shutil.copy(source / "fixture.go", work)
    return work


CONFIGS = {
    "ordinary": ["--no-inline", "--no-scalar-calls"],
    "private": ["--no-inline"],
    "default": [],
    "no-unboxed": ["--no-unboxed-calls"],
}
KERNELS = ["array-alloc", "array-touch", "array-reuse", "array-fill", "array-sum", "array-copy",
           "array-reuse-zero", "array-mirror", "array-private-reverse", "array-private-partial",
           "array-private-f32", "array-private-i16", "array-private-pair", "array-private-publish",
           "array-private-update",
           "array-scale", "array-add", "array-dot", "array-stride", "array-interleave",
           "array-backward", "array-rows", "array-f32", "array-mixed", "array-clamp", "matrix-kernel"]
CHECKSUM = {"array-fill", "array-copy", "array-scale", "array-add", "array-interleave",
            "array-backward", "array-rows", "array-f32", "array-mixed", "array-clamp", "matrix-kernel"}
DEPTHS = (8, 10, 11, 14, 15, 16, 17, 18)
HERE = Path(__file__).resolve().parent
# First call, steady call and separate allocation probe. Trees use depth,
# matrices use side length. All other fixtures take an iteration or item count.
DEFAULT_SIZES = (1_000_000, 10_000_000, 1000)
SIZES = {
    "inventory": (32768, 262144, 1024),
    "arrays": (32768, 262144, 1000),
    "trees": (10, 14, 8),
    "maps": (4096, 32768, 256),
    "matrix": (24, 64, 8),
}
for name, (base, _) in LAYOUTS.items():
    INLINE_COUNTS[name] = len(LINKED[base])
    SIZES[name] = (100_000, 1_000_000, 1000)
for kernel in KERNELS:
    SIZES[kernel] = SIZES["matrix" if kernel == "matrix-kernel" else "arrays"]
    INLINE_COUNTS[kernel] = 0
SIZES["array-rows"] = (4, 16, 8)
MEASURE = """
import {run} from "./module.mjs";
const rows = [];
const inputs = typeof process === "undefined" ? globalThis.arguments[0] : process.argv[2];
for (const [n, delta] of JSON.parse(inputs)) {
  const start = performance.now();
  const result = run(n, delta);
  rows.push([performance.now() - start, result]);
}
console.log(JSON.stringify(rows));
"""


def execute(*command, cwd=ROOT):
    env = {k: v for k, v in os.environ.items() if not k.startswith("TURBOLIGHT_")}
    process = subprocess.run(command, cwd=cwd, env=env, text=True, capture_output=True)
    if process.returncode:
        raise RuntimeError(f"{command} failed\n{process.stdout}\n{process.stderr}")
    return process


def scriptc_version():
    if not SCRIPTC.is_file() or not os.access(SCRIPTC, os.X_OK):
        raise SystemExit("Missing scriptc. Put it on PATH or run "
                         "'npm install --prefix tools/scriptc scriptc@0.6.0' from the repository root.")
    return execute(SCRIPTC, "--version").stdout.strip()


def build_scriptc(name, directory):
    source = ROOT / "benchmarks" / ("trees" if name == "trees-depth" else name)
    if name in LAYOUTS:
        base, layout = LAYOUTS[name]
        source = ROOT / "benchmarks" / base if layout == "single" else directory / "linked"
    work = directory / "src"
    work.mkdir()
    shutil.copy(HERE / "driver.ts", work)
    for file in source.glob("*.ts"):
        shutil.copy(file, work)
    if name == "chain-barrel":
        # The barrel reuses the direct layout's two implementation modules.
        sibling = directory / "chain-direct"
        sibling.mkdir()
        for file in ("geometry.ts", "scalar.ts"):
            shutil.copy(source.parent / "chain-direct" / file, sibling)
    start = perf_counter()
    execute(SCRIPTC, "build", "driver.ts", "-o", directory / "scriptc-bench", cwd=work)
    return dict(build_ms=(perf_counter() - start) * 1000,
                deploy_bytes=(directory / "scriptc-bench").stat().st_size)


def deployment_bytes(runner):
    files = ("snapshot_frozen.bin", "snapshot_blob.bin", "icudtl.dat")
    return runner.stat().st_size + sum((runner.parent / f).stat().st_size for f in files)


def build(name, directory, include_d8):
    source = ROOT / "benchmarks" / ("trees" if name == "trees-depth" else name)
    if name in LAYOUTS:
        source = layout_source(name, directory)
    artifacts = {}
    runtime = deployment_bytes(RUNNER)
    original = {}
    for label, flags in CONFIGS.items():
        if label == "no-unboxed" and name != "trees-depth":
            continue
        dest = directory / label
        proc = execute(directory.parent / "measure", NODE, DRIVER, "--explain", *flags, source / "fixture.ts",
                       "--module", "run", "[]", dest)
        build_stats = re.search(r"^wall_ns=(\d+) peak_kib=(\d+) ", proc.stderr, re.MULTILINE)
        markers = FIXTURES.get(name, ())
        if label == "private" and any(marker not in proc.stderr for marker in markers):
            raise RuntimeError(f"Missing specialization for {name}\n{proc.stderr}")
        # All engines and calling conventions execute the same JS.
        modules = {file.name: file.read_text() for file in dest.glob("module*.mjs")}
        if label == "ordinary":
            original = modules.copy()
        if modules != original:
            raise RuntimeError("The configurations changed the source functions")
        size = (dest / "app.tli").stat().st_size
        artifacts[label] = dict(build_ms=int(build_stats[1]) / 1e6, compiler_peak_kib=int(build_stats[2]),
                                image_bytes=size, deploy_bytes=runtime + size)
    (directory / "ordinary/measure.mjs").write_text(MEASURE)
    shutil.copy(HERE / "driver.go", directory)
    go_source = source.parent / "chain-single" if name in ("chain-direct", "chain-barrel") else source
    shutil.copy(go_source / "fixture.go", directory)
    modes = {"Go": [], "Go-noinline": ["-gcflags=-l"]}
    if name == "publication":
        shutil.copy(source / "explicit/fixture.go", directory / "explicit.go")
        modes["Go-explicit"] = []
    for label, flags in modes.items():
        fixture = "explicit.go" if label == "Go-explicit" else "fixture.go"
        start = perf_counter()
        execute("go", "build", "-o", label, *flags, "driver.go", fixture, cwd=directory)
        elapsed = (perf_counter() - start) * 1000
        artifacts[label] = dict(build_ms=elapsed, deploy_bytes=(directory / label).stat().st_size)
    engines = [("Node", NODE), ("Bun", BUN)]
    if include_d8:
        engines.append(("d8", D8))
    for label, engine in engines:
        size = sum((directory / "ordinary" / f).stat().st_size for f in [*original, "measure.mjs"])
        if label == "d8":
            size += sum((D8.parent / file).stat().st_size for file in ("snapshot_blob.bin", "icudtl.dat"))
        artifacts[label] = dict(deploy_bytes=engine.stat().st_size + size)
    return artifacts


def command_for(directory, label, calls, probe=False):
    if label in CONFIGS or label in EXTRA_RUNNERS:
        runner = EXTRA_RUNNERS.get(label, RUNNER)
        image = "default" if label in EXTRA_RUNNERS else label
        command = [runner, "--trace", directory / image / "app.tli", *map(json.dumps, calls)]
    elif label.startswith("Go"):
        command = [directory / label]
        if probe:
            command.append("--alloc")
        command.extend(str(arg) for call in calls for arg in call)
    elif label == "scriptc":
        command = [directory / "scriptc-bench", *(str(arg) for call in calls for arg in call)]
    elif label == "d8":
        command = [D8, "--module", directory / "ordinary/measure.mjs", "--", json.dumps(calls)]
    else:
        command = [NODE if label == "Node" else BUN,
                   directory / "ordinary/measure.mjs", json.dumps(calls)]
    return command


def native_timings(trace, count, allow_legacy=False):
    """Return throughput timings only for intact calls without reported deopts."""
    evidence = [line for line in trace.splitlines() if line.startswith(("call=", "call_ns=", "deopt="))]
    legacy = allow_legacy and not any(line.startswith("call=") for line in evidence)
    stride = 1 if legacy else 2
    if len(evidence) != count * stride:
        raise RuntimeError(f"Incomplete or unexpected call records\n{trace}")
    times = []
    for i in range(count):
        if not legacy and evidence[2 * i] != f"call={i + 1} dispatch=turbofan deopts=0":
            raise RuntimeError(f"Unexpected dispatch or exit at call {i + 1}\n{trace}")
        timing = re.fullmatch(r"call_ns=(\d+) native=1 feedback=0 unchanged=1", evidence[(i + 1) * stride - 1])
        if not timing:
            raise RuntimeError(f"Unexpected execution mode at call {i + 1}\n{trace}")
        times.append(int(timing[1]) / 1e6)
    return times


def invoke(name, directory, label, calls, probe=False):
    command = command_for(directory, label, calls, probe)
    proc = execute(directory.parent / "measure", *command)
    stats = re.search(r"wall_ns=(\d+) peak_kib=(\d+) minor_faults=(\d+)", proc.stderr)
    record = dict(wall_ms=int(stats[1]) / 1e6, peak_kib=int(stats[2]), minor_faults=int(stats[3]))
    if label in CONFIGS or label in EXTRA_RUNNERS:
        initialization = re.search(r"isolate_context_us=(\d+)", proc.stderr)
        if not initialization:
            raise RuntimeError(f"Missing isolate_context_us in trace for {name}/{label}")
        record["isolate_context_us"] = int(initialization[1])
        expected = 0 if label in ("ordinary", "private") else INLINE_COUNTS.get(name, 1)
        if name == "trees" and label == "no-unboxed":
            # Disabling the closed group restores inlining of build and sum.
            expected = 2
        if label == "previous":
            expected = PREVIOUS_INLINE_COUNTS.get(name)
        record["expected_inlinees"] = expected
        inlinees = re.search(r"^inlinees=(\d+)$", proc.stderr, re.MULTILINE)
        record["inlinees"] = int(inlinees[1]) if inlinees else None
        times = native_timings(proc.stderr, len(calls), allow_legacy=label == "old-runner")
        load = re.search(r"^load_us=(\d+) native=1$", proc.stderr, re.MULTILINE)
        if (not load or "initializer_native=1\n" not in proc.stderr
                or not inlinees or (expected is not None and record["inlinees"] != expected)):
            raise RuntimeError(f"Unexpected execution mode for {name}/{label}\n{proc.stderr}")
        record["load_us"] = int(load[1])
        values = list(map(float, proc.stdout.splitlines()))
        record["young_samples"] = [int(value) if value.isdecimal() else None
                                   for value in re.findall(r"young_bytes=(\w+)", proc.stderr)]
        buffers = re.findall(r"array_buffer_before=(\d+) array_buffer_after=(\d+)", proc.stderr)
        if buffers:
            if len(buffers) != len(calls):
                raise RuntimeError(f"Incomplete ArrayBuffer samples for {name}/{label}")
            record["array_buffer_samples"] = [[int(before), int(after)] for before, after in buffers]
        regions = [dict((key, int(value)) for key, value in re.findall(r"(\w+)=(-?\d+)", line))
                   for line in proc.stderr.splitlines() if line.startswith("region_reserved=")]
        if regions:
            record["regions"] = regions
        if probe:
            record["young_bytes"] = record["young_samples"][0]
    elif label.startswith("Go"):
        rows = [line.split() for line in proc.stdout.splitlines()]
        values = [float(row[-1]) for row in rows]
        times = [int(row[0]) / 1e6 for row in rows] if not probe else []
        if probe:
            record.update(mallocs=int(rows[0][0]), heap_bytes=int(rows[0][1]))
    else:
        times, results = zip(*json.loads(proc.stdout))
        values = list(results)
    if len(values) != len(calls):
        raise RuntimeError(f"Incomplete results for {label}")
    record.update(values=values, times_ms=times)
    return record


def profile(directory, key, result, destination):
    events = "cycles,instructions,branches,branch-misses,minor-faults"
    for label in ("default", "Go"):
        command = command_for(directory, label, result["calls"])
        output = destination / f"{key}-{label}.csv"
        execute("perf", "stat", "-x,", "-e", events, "-o", output, "--", *command)


def benchmark(name, directory, rounds, builds, depth=None):
    first, steady, probe = (depth, depth, depth) if depth else SIZES.get(name, DEFAULT_SIZES)
    # Short workloads can still be tiering up after several full-size calls.
    warmup = 24 if name in SIZES else 2
    measured = slice(1 + warmup, 1 + warmup + 7)
    calls = [(first, 0.01)] + [(steady, 0.01)] * (warmup + 7)
    if name in CHECKSUM:
        calls.append((0, 0.0))
    calls.extend([(1, 0.25), (2, -0.5), (3, -50.0)])
    print(f"\n{name}  first={first} steady={steady} warmup={warmup} probe={probe}", flush=True)
    artifacts = {label: data.copy() for label, data in builds.items()}
    labels = list(artifacts)
    reference = {}
    samples = {label: [] for label in labels}

    def checked(label, kind, inputs):
        row = invoke(name, directory, label, inputs, kind == "probe")
        expected = reference.setdefault(kind, row["values"])
        if row["values"] != expected:
            raise RuntimeError(f"{name}/{label}/{kind}: {row['values']} != {expected}")
        return row

    step = 3 if gcd(3, len(labels)) == 1 else 1
    for r in range(rounds):
        # Rotate process order. No two benchmark processes run concurrently.
        offset = (r * step) % len(labels)
        for label in labels[offset:] + labels[:offset]:
            start = checked(label, "startup", [(1, 0.25)])
            run = checked(label, "timed", calls)
            run.update(startup_ms=start["wall_ms"], startup_peak_kib=start["peak_kib"],
                       startup_minor_faults=start["minor_faults"],
                       first_ms=run["times_ms"][0],
                       steady_ms=median(run["times_ms"][measured]))
            samples[label].append(run)
    print("engine       first_ms steady_ms start_ms RSS_MiB build_ms pkg_MiB mallocs heap_B young_B")
    for label, rows in samples.items():
        if label not in ("Node", "Bun", "d8", "scriptc"):
            stats = checked(label, "probe", [(probe, 0.01)])
            artifacts[label].update({k: stats[k] for k in ("mallocs", "heap_bytes", "young_bytes")
                                     if k in stats})
        summary = {k: median(row[k] for row in rows)
                   for k in ("first_ms", "steady_ms", "startup_ms", "startup_peak_kib", "peak_kib", "minor_faults")}
        if rounds > 1:
            low, _, high = quantiles([row["steady_ms"] for row in rows], method="inclusive")
            summary["steady_iqr_ms"] = high - low
        data = artifacts[label]
        data.update(summary, samples=rows)
        build_ms = f"{data['build_ms']:.1f}" if "build_ms" in data else "-"
        print(f"{label:12} {data['first_ms']:8.3f} {data['steady_ms']:9.3f}"
              f" {data['startup_ms']:8.2f} {data['peak_kib']/1024:7.1f} {build_ms:>8}"
              f" {data['deploy_bytes']/2**20:7.2f} {data.get('mallocs', '-'):>7}"
              f" {data.get('heap_bytes', '-'):>6} {str(data.get('young_bytes', '-')):>7}")
    return dict(calls=calls, warmup=warmup, probe_n=probe, engines=artifacts)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    choices = [*FIXTURES, *LAYOUTS, *KERNELS, "trees-depth", "inventory"]
    parser.add_argument("fixtures", nargs="*", help=", ".join(choices))
    parser.add_argument("--linked", action="store_true", help="Run the linked layout comparisons")
    parser.add_argument("--diagnostics", action="store_true", help="Run kernels and the tree depth sweep")
    parser.add_argument("--d8", action="store_true", help="Include the checkout's V8 shell")
    parser.add_argument("--compare-layout", action="store_true",
                        help="Also run the default image with runtime/tlrun-plain")
    parser.add_argument("--previous-runner", type=Path,
                        help="Also run the default image with a saved compatible tlrun and its runtime data")
    parser.add_argument("--previous-host", type=Path,
                        help="Also compile with a saved tlcompile compatible with this frontend and runtime")
    parser.add_argument("--private-buffers", action="store_true", help="Compare default with private buffers disabled")
    parser.add_argument("--perf", type=Path, help="Save separate whole-process perf stat runs in a new directory")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--json", type=Path, help="Record each process and its individual calls")
    args = parser.parse_args()
    if args.previous_host:
        previous = args.previous_host.resolve()
        if not previous.is_file() or not os.access(previous, os.X_OK):
            parser.error("--previous-host must name an executable tlcompile")
        CONFIGS["previous"] = ["--host", str(previous)]
    if args.private_buffers:
        CONFIGS["managed-buffers"] = ["--no-private-buffers"]
        CONFIGS["zeroed-buffers"] = ["--keep-buffer-zeroing"]
    if args.linked:
        args.fixtures.extend(LAYOUTS)
    if args.diagnostics:
        args.fixtures.extend([*KERNELS, "trees-depth"])
    if args.rounds < 1 or any(name not in choices for name in args.fixtures):
        parser.error("Choose known fixtures and a positive round count")
    if len(set(args.fixtures)) != len(args.fixtures):
        parser.error("Choose each fixture only once")
    versions = {"scriptc": scriptc_version(), "Node": execute(NODE, "-v").stdout.strip(),
                "Bun": execute(BUN, "-v").stdout.strip(), "Go": execute("go", "version").stdout.strip()}
    if args.perf:
        args.perf = args.perf.resolve()
        args.perf.mkdir()
    if args.previous_host:
        for key, host in [("previous", previous), ("default", RUNNER.parent.parent / "tlcompile")]:
            digest = hashlib.sha256()
            with host.open("rb") as binary:
                for chunk in iter(lambda: binary.read(1 << 20), b""):
                    digest.update(chunk)
            versions[f"{key}_host_sha256"] = digest.hexdigest()
        PREVIOUS_INLINE_COUNTS = SAVED_INLINE_COUNTS.get(versions["previous_host_sha256"], {})
    if args.compare_layout:
        EXTRA_RUNNERS["plain"] = PLAIN
    if args.previous_runner:
        EXTRA_RUNNERS["old-runner"] = args.previous_runner.resolve()
    if EXTRA_RUNNERS:
        for key, runner in {"default": RUNNER, **EXTRA_RUNNERS}.items():
            if not runner.is_file() or not os.access(runner, os.X_OK):
                parser.error(f"Missing executable for {key}: {runner}")
            prefix = "previous" if key == "old-runner" else key
            versions[f"{prefix}_runner_sha256"] = hashlib.sha256(runner.read_bytes()).hexdigest()
    if args.d8:
        versions["d8"] = execute(D8, "--version").stdout.strip()
    cpu = next(line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines()
               if line.startswith("model name"))
    versions.update(compiler=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    v8=execute("git", "-C", "v8", "rev-parse", "HEAD").stdout.strip(),
                    os=platform.platform(), cpu=cpu)
    print(versions, flush=True)
    results = dict(versions=versions, rounds=args.rounds, fixtures={})
    with TemporaryDirectory() as temp:
        base = Path(temp)
        execute("cc", "-O2", HERE / "measure.c", "-o", base / "measure")
        for name in args.fixtures or FIXTURES:
            directory = base / name
            directory.mkdir()
            builds = build(name, directory, args.d8)
            for label, runner in EXTRA_RUNNERS.items():
                size = builds["default"]["image_bytes"]
                builds[label] = dict(image_bytes=size, deploy_bytes=deployment_bytes(runner) + size)
            skipped = {}
            try:
                builds["scriptc"] = build_scriptc(name, directory)
            except RuntimeError as error:
                diagnostic = re.search(r"error SC1090: .*", str(error))
                if not diagnostic:
                    raise
                skipped["scriptc"] = diagnostic[0]
                print(f"{name}: skipping scriptc ({diagnostic[0]})", flush=True)
            for depth in DEPTHS if name == "trees-depth" else (None,):
                key = f"trees-{depth}" if depth else name
                results["fixtures"][key] = benchmark("trees" if depth else name, directory,
                                                     args.rounds, builds, depth)
                if skipped:
                    results["fixtures"][key]["skipped"] = skipped
                if args.json:
                    args.json.write_text(json.dumps(results, indent=2) + "\n")
                if args.perf:
                    profile(directory, key, results["fixtures"][key], args.perf)
