"""Compare build and image loading costs as native bodies, modules or source bytes grow."""
import argparse
import hashlib
import json
import math
import os
import platform
import re
import subprocess
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

from build_times import rotated, write_module
from run import BUN, DRIVER, HERE, NODE, RUNNER, execute


def fixture(directory, shape, n, fixed):
    """Return requested exports, input JSON, expected value and native export count."""
    source = directory / "fixture.ts"
    if shape == "single":
        write_module(directory, "Turbolight", n)
        return "run", "[2,0.25]", 2 + n * (n + 1) / 8, n + 1
    if shape in ("exports", "padding"):
        # The entry and all declarations stay fixed. Select more native bodies
        # or grow the trailing comment, never both in one sweep.
        padding = n if shape == "padding" else 0
        names = [f"f{i}" for i in range(fixed)]
        source.write_text("export function run(x:number){ return x + 1; }\n" +
                          "".join(f"export function {f}(x:number) {{return x * {i};}}\n"
                                  for i, f in enumerate(names)) +
                          "//" + "a" * (padding * 1024) + "\n")
        selected = names[:n] if shape == "exports" else names
        return ",".join(["run", *selected]), "[42]", 43, len(selected) + 1
    # Both graphs have n modules, n hoisted exports and n-1 import edges.
    for j in range(n):
        if shape == "chain":
            children = range(j + 1, min(j + 2, n))
        else:
            children = range(1, n) if j == 0 else []
        imports = "\n".join(f'import {{f{k}}} from "./m{k}";' for k in children)
        expr = " + ".join(f"f{k}(x)" for k in children) or "x"
        fn = f"f{j}" if j else "run"
        file = directory / f"m{j}.ts" if j else source
        file.write_text(f"{imports}\nexport function {fn}(x:number):number {{ return {expr} + 1; }}\n")
    return "run", "[0]", n, n


def diagnostics(stderr):
    loads = re.findall(r"^\[turbolight\] root=\d+ binding=(\d+:-?\d+) declaration=", stderr, re.M)
    # Older hosts have binding lines but no decoding or bytecode work counters.
    return dict(bindings=len(loads), distinct_loads=len(set(loads)),
                decoded_modules=stderr.count("[turbolight] decoded-module=") or None,
                bound_functions=stderr.count("[turbolight] bound-function=") or None)


def check_work(series, counters):
    n = series["size"]
    linked = series["shape"] in ("star", "chain")
    if linked and counters["distinct_loads"] != n - 1:
        raise ValueError(f"Missing binding diagnostics for {series['shape']}/{n}: {counters}")
    if series["variant"] == "current":
        modules = n if linked else 1
        if (counters["decoded_modules"] != modules or
                counters["bound_functions"] != series["native_exports"] + modules or
                (linked and counters["bindings"] != n - 1)):
            raise ValueError(f"Unexpected binding work for {series['shape']}/{n}: {counters}")


def measure(helper, directory, *command):
    # measure.c uses a small parent to keep Python's RSS out of the peak.
    env = {k: v for k, v in os.environ.items() if not k.startswith("TURBOLIGHT_")}
    env.update(HOME=str(directory), XDG_CACHE_HOME=str(directory / "cache"))
    p = subprocess.run([helper, *command], cwd=directory, env=env, capture_output=True, text=True)
    stats = re.search(r"^wall_ns=(\d+) peak_kib=(\d+) minor_faults=\d+$", p.stderr, re.M)
    if p.returncode or not stats:
        raise RuntimeError(f"{command} failed\n{p.stdout}\n{p.stderr}")
    return int(stats[1]) / 1e6, int(stats[2]), p


def check_build(output, count):
    graph = output / "graph.json"
    if graph.exists():
        table = json.loads(graph.read_text())
        if len(table) != count or any(len(row["slots"]) != 1 for row in table):
            raise ValueError("Expected one native function per module")
    elif len(json.loads((output / "module.ir.json").read_text())["nativeEntries"]) != count:
        raise ValueError("Unexpected number of native functions")
    modules = [(f.name, f.read_text()) for f in sorted(output.glob("module*.mjs"))]
    return hashlib.sha256(json.dumps(modules).encode()).hexdigest()


def pair(helper, directory, binaries, series, fixed, loads):
    driver, host, runner = binaries
    n, shape = series["size"], series["shape"]
    names, inputs, expected, count = fixture(directory, shape, n, fixed)
    series["source_bytes"] = sum(f.stat().st_size for f in directory.glob("*.ts"))
    series["native_exports"] = count
    args = [NODE, driver, "--host", host, "--no-inline", "fixture.ts", "--module", names, "[]"]
    # Each pair has a fresh HOME and two new compiler processes. Keep diagnostics
    # out of both timers and out of the caches until both builds finish.
    for mode in ("cold", "warm"):
        ms, peak, _ = measure(helper, directory, *args, mode)
        output = directory / mode
        image = output / "app.tli"
        row = dict(mode=mode, build_ms=ms, compiler_peak_kib=peak,
                   image_bytes=image.stat().st_size, load_us=[], runner_peak_kib=[])
        for _ in range(loads):
            _, rss, p = measure(helper, directory, runner, "--timing", image, inputs)
            load = re.search(r"^load_us=(\d+) native=1$", p.stderr, re.M)
            if not load or "initializer_native=1\n" not in p.stderr or float(p.stdout) != expected:
                raise ValueError(f"Unexpected runner result\n{p.stdout}\n{p.stderr}")
            row["load_us"].append(int(load[1]))
            row["runner_peak_kib"].append(rss)
        digest = check_build(output, count)
        if series.setdefault("js_sha256", digest) != digest:
            raise ValueError("Repeated builds emitted different JavaScript")
        series["builds"].append(row)
    if "diagnostics" not in series:
        ref = f'import {{run}} from "./module.mjs"; console.log(run(...{inputs}));'
        for engine in NODE, BUN:
            result = execute(engine, "--input-type=module", "-e", ref, cwd=output)
            if float(result.stdout) != expected:
                raise ValueError(f"{engine} disagrees with the fixture: {result.stdout}")
        series["emitted_bytes"] = sum(f.stat().st_size for f in output.glob("module*.mjs"))
        if shape == "padding" and n and "a" * (1024 * n) not in (output / "module.mjs").read_text():
            raise ValueError("JS emission discarded the requested padding")
        trace = execute(*args, "--explain", "explain", cwd=directory)
        counters = diagnostics(trace.stderr)
        check_work(series, counters)
        series["diagnostics"] = counters


def summarize(series, previous):
    rows = series["builds"]
    samples = {f"{mode}_ms": [row["build_ms"] for row in rows if row["mode"] == mode]
               for mode in ("cold", "warm")}
    for metric in ("load_us", "runner_peak_kib"):
        samples[metric] = [x for row in rows for x in row[metric]]
    for metric in ("compiler_peak_kib", "image_bytes"):
        samples[metric] = [row[metric] for row in rows]
    result = {}
    n = series["size"]
    for metric, values in samples.items():
        value = median(values)
        stats = dict(median=value, min=min(values), max=max(values))
        if n:
            stats["per_unit"] = value / n
        if previous:
            delta = value - previous["stats"][metric]["median"]
            stats["marginal"] = delta / (n - previous["size"])
        result[metric] = stats
    return result


COLORS = {"previous": "#a54b20", "current": "#006875"}
AXES = {"single": "Growing caller · helpers", "exports": "Fixed source · native helpers",
        "chain": "Chain · modules",
        "star": "Star · modules", "padding": "Comment · KiB"}


def plot(path, groups, variants):
    height = 96 + 236 * len(groups)
    svg = ET.Element("svg", xmlns="http://www.w3.org/2000/svg", viewBox=f"0 0 1160 {height}",
                     width="1160", height=str(height), **{"font-family": "DejaVu Sans, sans-serif"})
    ET.SubElement(svg, "title").text = "Build and image load scaling"
    ET.SubElement(svg, "rect", width="100%", height="100%", fill="white")

    def label(x, y, text, size=13, anchor="start", color="#1a354d"):
        ET.SubElement(svg, "text", x=str(x), y=str(y), fill=color,
                      **{"text-anchor": anchor, "font-size": str(size)}).text = text

    def line(x, y, x2, y2, color="#dae3eb", width=1):
        ET.SubElement(svg, "path", d=f"M{x:.1f} {y:.1f} L{x2:.1f} {y2:.1f}",
                      stroke=color, **{"stroke-width": str(width)})

    def point(x, y, variant):
        color = COLORS[variant]
        if variant == "previous":
            ET.SubElement(svg, "rect", x=f"{x - 3:.1f}", y=f"{y - 3:.1f}", width="6", height="6", fill=color)
        else:
            ET.SubElement(svg, "circle", cx=f"{x:.1f}", cy=f"{y:.1f}", r="3.5", fill=color)

    label(22, 32, "Turbolight build and image load scaling", 23)
    label(22, 56, "Milliseconds · median and observed range · inlining disabled", 14)
    for i, name in enumerate(variants):
        point(850 + i * 138, 36, name)
        label(865 + i * 138, 42, name.title(), 17, color=COLORS[name])
    for col, (metric, heading) in enumerate([("cold_ms", "Cold build"), ("warm_ms", "Warm build"),
                                             ("load_us", "Image load")]):
        left = 72 + col * 382
        label(left + 145, 85, heading, 17, "middle")
        factor = 0.001 if metric == "load_us" else 1
        for index, (shape, rows) in enumerate(groups.items()):
            bottom = 260 + index * 236
            sizes = sorted({s["size"] for s in rows})
            # Share build axes between cold and warm, and use the same scales
            # for a deep chain and a shallow star with the same edge count.
            peers = ("chain", "star") if shape in ("chain", "star") else (shape,)
            metrics = ("load_us",) if metric == "load_us" else ("cold_ms", "warm_ms")
            peak = max(s["stats"][k]["max"] for p in peers for s in groups.get(p, []) for k in metrics) * factor
            step = 10 ** math.floor(math.log10(peak or 1)) / 2
            maximum = math.ceil((peak or 1) / step) * step

            def x(n):
                return left + (145 if len(sizes) == 1 else 290 * (n - sizes[0]) / (sizes[-1] - sizes[0]))

            for tick in (0, 0.5, 1):
                y = bottom - 142 * tick
                line(left - 7, y, left + 297, y)
                label(left - 14, y + 4, f"{tick * maximum:.2f}".rstrip("0").rstrip("."), 12, "end")
            last = -100
            for n in sizes:
                if x(n) - last >= 36 and (n in (sizes[0], sizes[-1]) or x(sizes[-1]) - x(n) >= 36):
                    label(x(n), bottom + 20, str(n), anchor="middle")
                    last = x(n)
            label(left + 145, bottom + 43, AXES[shape], 14, "middle")
            for i, variant in enumerate(variants):
                previous = None
                color = COLORS[variant]
                for row in rows:
                    if row["variant"] != variant:
                        continue
                    a = x(row["size"]) + (i - (len(variants) - 1) / 2) * 8
                    stats = row["stats"][metric]
                    lo, mid, hi = [bottom - 142 * stats[key] * factor / maximum for key in ("min", "median", "max")]
                    if previous:
                        line(*previous, a, mid, color, 2)
                    line(a, lo, a, hi, color)
                    for y in (lo, hi):
                        line(a - 3, y, a + 3, y, color)
                    point(a, mid, variant)
                    previous = a, mid
    ET.indent(svg)
    path.write_text(ET.tostring(svg, encoding="unicode") + "\n")


def sizes(value):
    numbers = [int(n) for n in value.split(",")]
    if len(set(numbers)) != len(numbers) or min(numbers) < 0:
        raise argparse.ArgumentTypeError("Choose distinct nonnegative sizes")
    return sorted(numbers)


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    parser.add_argument("--previous-host", type=Path, help="Saved tlcompile for paired comparisons")
    parser.add_argument("--previous-runner", type=Path, help="Matching tlrun next to its data files")
    parser.add_argument("--previous-driver", type=Path, help="Defaults to the current frontend")
    parser.add_argument("--cases", choices=AXES, nargs="+", default=list(AXES))
    parser.add_argument("--rounds", type=int, default=3, help="Cold/warm build pairs per point")
    parser.add_argument("--loads", type=int, default=3, help="Fresh runner processes per image")
    parser.add_argument("--helpers", type=sizes, default="32,128,512", help="Single-file helper counts")
    parser.add_argument("--modules", type=sizes, default="16,64,128", help="Module counts including the root")
    parser.add_argument("--padding", type=sizes, default="0,16,64", help="Trailing comment sizes in KiB")
    parser.add_argument("--fixed-helpers", type=int, default=256, help="Native helpers in the padding case")
    parser.add_argument("--json", type=Path, required=True, help="Write JSON and an adjacent .svg")
    args = parser.parse_args()
    if min(args.rounds, args.loads, *args.modules) < 1 or args.fixed_helpers < 0:
        parser.error("Use positive rounds, loads and modules and nonnegative fixed helpers")
    if len(set(args.cases)) != len(args.cases) or args.json.suffix == ".svg":
        parser.error("Choose each case once and a distinct JSON output")
    variants = {}
    if args.previous_host or args.previous_runner or args.previous_driver:
        if not args.previous_host or not args.previous_runner:
            parser.error("Supply a matching --previous-host and --previous-runner")
        variants["previous"] = ((args.previous_driver or DRIVER).resolve(),
                                args.previous_host.resolve(), args.previous_runner.resolve())
    variants["current"] = (DRIVER, RUNNER.parent.parent / "tlcompile", RUNNER)
    versions = dict(revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    v8=execute("git", "-C", "v8", "rev-parse", "HEAD").stdout.strip(),
                    node=execute(NODE, "-v").stdout.strip(), bun=execute(BUN, "-v").stdout.strip(),
                    os=platform.platform(), cpus=sorted(os.sched_getaffinity(0)))
    for name, (driver, host, runner) in variants.items():
        versions[name] = dict(driver=str(driver),
                              host_sha256=hashlib.sha256(host.read_bytes()).hexdigest(),
                              runner_sha256=hashlib.sha256(runner.read_bytes()).hexdigest())
    counts = dict(single=args.helpers, exports=args.helpers, chain=args.modules,
                  star=args.modules, padding=args.padding)
    points = [(shape, n) for shape in args.cases for n in counts[shape]]
    data = {(shape, n, v): dict(shape=shape, size=n, variant=v, builds=[])
            for shape, n in points for v in variants}
    report = dict(versions=versions, rounds=args.rounds, loads_per_build=args.loads,
                  fixed_helpers=args.fixed_helpers, series=list(data.values()))
    with TemporaryDirectory() as tmp:
        helper = Path(tmp) / "measure"
        execute("cc", "-O2", HERE / "measure.c", "-o", helper)
        for r in range(args.rounds):
            for i, (shape, n) in rotated(list(enumerate(points)), r):
                for v in rotated(list(variants), r + i):
                    series = data[shape, n, v]
                    with TemporaryDirectory() as work:
                        fixed = max(args.helpers) if shape == "exports" else args.fixed_helpers
                        pair(helper, Path(work), variants[v], series, fixed, args.loads)
                    if shape == "exports" and series["js_sha256"] != data[shape, args.helpers[0], v]["js_sha256"]:
                        raise ValueError("Changing the native selection changed the emitted source")
                    print(r + 1, shape, n, v, *(round(b["build_ms"], 2) for b in series["builds"][-2:]),
                          flush=True)
                if len({data[shape, n, v]["js_sha256"] for v in variants}) != 1:
                    raise ValueError(f"Different JavaScript across compilers for {shape}/{n}")
            args.json.write_text(json.dumps(report, indent=2) + "\n")
    groups = {shape: [] for shape in args.cases}
    previous = {}
    for series in data.values():
        key = series["shape"], series["variant"]
        series["stats"] = summarize(series, previous.get(key))
        previous[key] = series
        groups[series["shape"]].append(series)
    args.json.write_text(json.dumps(report, indent=2) + "\n")
    plot(args.json.with_suffix(".svg"), groups, variants)


if __name__ == "__main__":
    main()
