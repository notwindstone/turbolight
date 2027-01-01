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

from build_times import rotated, sizes, write_module
from comparison import RECHECK_ROUNDS, recheck_targets, scaling_rows, write_report
from diagnostic_schema import checked_events
from measurements import Inputs, checkpoint, environment, write_report_file
from run import BUN, DRIVER, HERE, HOST, NODE, RUNNER, execute, process_stats

LOAD_METRICS = ("load_us", "runner_peak_kib", "runner_minor_faults")


def fixture(directory, shape, n, fixed):
    """Return requested exports, input JSON, expected value and native export count."""
    source = directory / "fixture.ts"
    if shape == "single":
        write_module(directory, "Turbolight", n)
        return "run", "[2,0.25]", 2 + n * (n + 1) / 8, n + 1
    if shape == "updates":
        # Increase checker flow depth independently of native body count.
        source.write_text("export function run(total: number, delta: number) {\n" +
                          "  total += delta;\n" * n + "  return total;\n}\n")
        return "run", "[2,0.25]", 2 + n / 4, 1
    if shape == "layouts":
        readers = [f"export function read{i}(p: Point) {{ return p.x; }}" for i in range(n)]
        calls = [f"  read{i}(p);" for i in range(n)]
        source.write_text("\n".join(["interface Point { x: number; y: number; }", *readers,
            "export function run(x: number, reverse: boolean) {",
            "  const p: Point = reverse ? {y: 1, x} : {x, y: 1};", *calls[:-1],
            "  return " + (calls[-1].strip() if n else "x;"), "}", ""]))
        return "run", "[2,false]", 2, n + 1
    if shape == "callbacks":
        # Every wrapper specializes its callback to the same exported function.
        # The number of distinct loads and the expected export scan are linear.
        names = [f"apply{i}" for i in range(n)]
        helpers = [f"export function {name}(x:number, cb:(v:number)=>number){{return cb(x);}}" for name in names]
        calls = [f"  {name}(x,f);" for name in names]
        source.write_text("\n".join(["export function f(x:number) {return x+2;}", *helpers,
            "export function run(x:number){", *calls[:-1],
            "  return " + (calls[-1].strip() if n else "f(x);"), "}", ""]))
        # The callback is passed as a value. Select its native body explicitly
        # because automatic selection only follows direct lexical calls.
        return "run,f", "[2]", 4, n + 2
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


def event_counts(report):
    events = checked_events(report)
    loads = [(event["caller"], event["operand"]) for event in events if event["kind"] == "binding"]
    return dict(bindings=len(loads), distinct_loads=len(set(loads)),
                decoded_modules=sum(event["kind"] == "decoded-module" for event in events),
                bound_functions=sum(event["kind"] == "bound-function" for event in events))


def work_counts(args, directory, series):
    try:
        execute(*args, "--diagnostics", "diagnostic", cwd=directory)
    except RuntimeError as error:
        # Previous drivers may predate the CLI option. A saved host can also
        # predate the event stream when paired with the current driver.
        unsupported = ("Unknown option '--diagnostics'", "Compiler host did not emit requested diagnostics")
        if series["variant"] != "previous" or not any(text in str(error) for text in unsupported):
            raise
        trace = execute(*args, "--explain", "explain", cwd=directory)
        counts = diagnostics(trace.stderr)
        # V8 only prints binding lines for linked graphs. A missing local
        # counter says nothing about the number of candidate visits.
        if series["shape"] not in ("chain", "star"):
            counts.update(bindings=None, distinct_loads=None)
        return counts

    report = json.loads((directory / "diagnostic/diagnostics.json").read_text())
    counters = event_counts(report)
    if series["shape"] == "callbacks":
        counters["indexed_slots"] = [e["slots"] for e in report["events"] if e["kind"] == "indexed-exports"]
    return counters


def layout_readers(ir):
    # Check predictions independently of native entry selection and timing.
    def predicted(site):
        return (site["kind"] == "load" and site["key"] == "x" and site["prediction"] == "Double"
                and sorted(site.get("receiverShape", "").split(";")) == ["x,y", "y,x"])

    return sum(any(predicted(site) for site in fn["sites"]) for fn in ir["functions"])


def check_work(series, counters):
    n = series["size"]
    linked = series["shape"] in ("star", "chain")
    if linked and counters["distinct_loads"] != n - 1:
        raise ValueError(f"Missing binding diagnostics for {series['shape']}/{n}: {counters}")
    if series["variant"] == "current":
        if series["shape"] == "layouts" and counters["layout_readers"] != n:
            raise ValueError(f"Expected both field orders at all {n} readers: {counters}")
        if series["shape"] == "callbacks" and (
                counters["indexed_slots"] != ([n + 2] if n else []) or
                counters["bindings"] != 2 * n + 1 or counters["distinct_loads"] != n + 1):
            raise ValueError(f"Unexpected callback indexing work for {n} wrappers: {counters}")
        modules = n if linked else 1
        if (counters["decoded_modules"] != modules or
                counters["bound_functions"] != series["native_exports"] + modules or
                (linked and counters["bindings"] != n - 1)):
            raise ValueError(f"Unexpected binding work for {series['shape']}/{n}: {counters}")


def measure(helper, directory, *command):
    # measure.c uses a small parent to keep Python's RSS out of the peak.
    env = environment(directory)
    p = subprocess.run([helper, *command], cwd=directory, env=env, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(f"{command} failed\n{p.stdout}\n{p.stderr}")
    return process_stats(p.stderr), p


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
        build, _ = measure(helper, directory, *args, mode)
        output = directory / mode
        image = output / "app.tli"
        row = dict(mode=mode, build_ms=build["wall_ms"], compiler_peak_kib=build["peak_kib"],
                   compiler_cpu_ms=build["cpu_ms"], compiler_involuntary_switches=build["involuntary_switches"],
                   image_bytes=image.stat().st_size, **{key: [] for key in LOAD_METRICS})
        for _ in range(loads):
            run, p = measure(helper, directory, runner, "--timing", image, inputs)
            load = re.search(r"^load_us=(\d+) native=1$", p.stderr, re.M)
            if not load or "initializer_native=1\n" not in p.stderr or float(p.stdout) != expected:
                raise ValueError(f"Unexpected runner result\n{p.stdout}\n{p.stderr}")
            row["load_us"].append(int(load[1]))
            row["runner_peak_kib"].append(run["peak_kib"])
            row["runner_minor_faults"].append(run["minor_faults"])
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
        counters = work_counts(args, directory, series)
        if shape == "layouts":
            counters["layout_readers"] = layout_readers(json.loads((output / "module.ir.json").read_text()))
        check_work(series, counters)
        series["diagnostics"] = counters


def samples_for(series):
    rows = series["builds"]
    samples = {f"{mode}_{suffix}": [row[key] for row in rows if row["mode"] == mode]
               for mode in ("cold", "warm")
               for suffix, key in (("ms", "build_ms"), ("cpu_ms", "compiler_cpu_ms"))}
    for metric in LOAD_METRICS:
        samples[metric] = [x for row in rows for x in row[metric]]
    for metric in ("compiler_peak_kib", "image_bytes"):
        samples[metric] = [row[metric] for row in rows]
    return samples


def summarize(series, previous):
    result = {}
    n = series["size"]
    for metric, values in samples_for(series).items():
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
AXES = {"updates": "One function · compound writes", "single": "Growing caller · helpers", "exports": "Fixed source · native helpers",
        "callbacks": "Callback wrappers", "layouts": "Field readers", "chain": "Chain · modules",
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
    write_report_file(path, ".svg", ET.tostring(svg, encoding="unicode") + "\n")


def pending_points(report, points, variants):
    """Resume only a prefix of matched cold/warm comparisons, preserving rotation."""
    data = {(row["shape"], row["size"], row["variant"]): row for row in report["series"]}
    order = [(shape, n, v) for shape, n in points for v in variants]
    if list(data) != order or len(data) != len(report["series"]):
        raise SystemExit("Unexpected series in scaling checkpoint")
    counts = {}
    for key, series in data.items():
        rows = series["builds"]
        for i, row in enumerate(rows):
            if (row["mode"] != ("cold", "warm")[i % 2] or
                    any(len(row[k]) != report["loads_per_build"] for k in LOAD_METRICS)):
                raise SystemExit("Incomplete build in scaling checkpoint")
        if rows:
            check_work(series, series["diagnostics"])
        counts[key] = len(rows)
    pending = []
    for r in range(report["rounds"]):
        for i, (shape, n) in rotated(list(enumerate(points)), r):
            if all(counts[shape, n, v] == 0 for v in variants):
                pending.append((r, i, shape, n))
                continue
            if pending or any(counts[shape, n, v] < 2 for v in variants):
                raise SystemExit("Incomplete comparison in scaling checkpoint")
            for v in variants:
                counts[shape, n, v] -= 2
    if any(counts.values()):
        raise SystemExit("Unexpected extra builds in scaling checkpoint")
    return data, pending


def measure_points(args, variants, points, report, save, reference=None):
    data, pending = pending_points(report, points, variants)
    if pending:
        with TemporaryDirectory() as tmp:
            helper = Path(tmp) / "measure"
            execute("cc", "-O2", HERE / "measure.c", "-o", helper)
            for r, i, shape, n in pending:
                for v in rotated(list(variants), r + i):
                    series = data[shape, n, v]
                    with TemporaryDirectory() as work:
                        fixed = max(args.helpers) if shape == "exports" else args.fixed_helpers
                        pair(helper, Path(work), variants[v], series, fixed, args.loads)
                    if reference and series["js_sha256"] != reference[shape, n, v]["js_sha256"]:
                        raise ValueError("Recheck changed the emitted source")
                    if (not reference and shape == "exports" and
                            series["js_sha256"] != data[shape, args.helpers[0], v]["js_sha256"]):
                        raise ValueError("Changing the native selection changed the emitted source")
                    print(r + 1, shape, n, v, *(round(b["build_ms"], 2) for b in series["builds"][-2:]),
                          flush=True)
                if len({data[shape, n, v]["js_sha256"] for v in variants}) != 1:
                    raise ValueError(f"Different JavaScript across compilers for {shape}/{n}")
                save()
    groups = {}
    previous = {}
    for series in data.values():
        key = series["shape"], series["variant"]
        series["stats"] = summarize(series, previous.get(key))
        previous[key] = series
        groups.setdefault(series["shape"], []).append(series)
    save()
    return data, groups


def new_series(points, variants):
    return [dict(shape=shape, size=n, variant=v, builds=[])
            for shape, n in points for v in variants]


def run_pairs(args, variants, points, report, save):
    data, groups = measure_points(args, variants, points, report, save)
    rows = list(scaling_rows(groups, samples_for))
    runners = report.get("versions", {}).get("runners")
    repeat = None
    if selected := recheck_targets(args, report, rows):
        subset = [(shape, n) for shape, n in points if f"{shape} {n}" in selected]
        extra = report.setdefault("recheck", dict(rounds=RECHECK_ROUNDS, loads_per_build=args.loads,
                                                  series=new_series(subset, variants)))
        _, observations = measure_points(args, variants, subset, extra, save, data)
        repeat = scaling_rows(observations, samples_for)
    plot(args.json, groups, variants)
    write_report(args.json, "Build and image loading", args.rounds, rows, runners=runners, recheck_rows=repeat)


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    parser.add_argument("--previous-host", type=Path, help="Saved tlcompile for paired comparisons")
    parser.add_argument("--previous-runner", type=Path, help="Matching tlrun next to its data files")
    parser.add_argument("--separate-runners", action="store_true",
                        help="Use the saved executable path even when the runtime files match")
    parser.add_argument("--previous-driver", type=Path, help="Defaults to the current frontend")
    parser.add_argument("--cases", choices=AXES, nargs="+", default=[case for case in AXES if case not in ("layouts", "updates")])
    parser.add_argument("--rounds", type=int, default=3, help="Cold/warm build pairs per point")
    parser.add_argument("--recheck", action="store_true",
                        help="Repeat points with Review signals for seven fresh rounds")
    parser.add_argument("--loads", type=int, default=3, help="Fresh runner processes per image")
    parser.add_argument("--helpers", type=sizes, default="32,128,512", help="Single-file helper or update counts")
    parser.add_argument("--modules", type=sizes, default="16,64,128", help="Module counts including the root")
    parser.add_argument("--padding", type=sizes, default="0,16,64", help="Trailing comment sizes in KiB")
    parser.add_argument("--fixed-helpers", type=int, default=256, help="Native helpers in the padding case")
    parser.add_argument("--json", type=Path, required=True, help="Write JSON and adjacent SVG and Markdown reports")
    parser.add_argument("--resume", action="store_true", help="Reuse matching complete comparisons from --json")
    args = parser.parse_args()
    if min(args.rounds, args.loads, *args.modules) < 1 or args.fixed_helpers < 0:
        parser.error("Use positive rounds, loads and modules and nonnegative fixed helpers")
    if len(set(args.cases)) != len(args.cases):
        parser.error("Choose each case once and a distinct JSON output")
    if args.recheck and (not args.previous_host or args.rounds < 3):
        parser.error("--recheck requires a comparison and at least three rounds")
    variants = {}
    if args.previous_host or args.previous_runner or args.previous_driver or args.separate_runners:
        if not args.previous_host or not args.previous_runner:
            parser.error("Supply a matching --previous-host and --previous-runner")
        variants["previous"] = ((args.previous_driver or DRIVER).resolve(),
                                args.previous_host.resolve(), args.previous_runner.resolve())
    variants["current"] = (DRIVER, HOST, RUNNER)
    versions = dict(revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    v8=execute("git", "-C", "v8", "rev-parse", "HEAD").stdout.strip(),
                    node=execute(NODE, "-v").stdout.strip(), bun=execute(BUN, "-v").stdout.strip(),
                    os=platform.platform(), cpus=sorted(os.sched_getaffinity(0)))
    inputs = Inputs()
    for path in (HERE / "scaling.py", HERE / "diagnostic_schema.py", HERE / "run.py", HERE / "build_times.py",
                 HERE / "measure.c", HERE / "comparison.py", NODE, BUN):
        inputs.file(path)
    inputs.tool("cc")
    for name, (driver, host, runner) in variants.items():
        inputs.frontend(driver)
        versions[name] = dict(driver=str(driver), host_sha256=inputs.native(host),
                              runner_sha256=inputs.native(runner))
    if "previous" in variants:
        driver, host, saved = variants["previous"]
        runners = inputs.comparison_runner(RUNNER, saved, args.separate_runners)
        variants["previous"] = driver, host, Path(runners["effective_saved"])
        versions["runners"] = runners
        print("Runner paths:", runners, flush=True)
    counts = dict(updates=args.helpers, single=args.helpers, exports=args.helpers, callbacks=args.helpers, layouts=args.helpers,
                  chain=args.modules, star=args.modules, padding=args.padding)
    points = [(shape, n) for shape in args.cases for n in counts[shape]]
    report = dict(versions=versions, rounds=args.rounds, loads_per_build=args.loads,
                  fixed_helpers=args.fixed_helpers, series=new_series(points, variants))
    with checkpoint(args, inputs, versions, report, reports=(".md", ".svg")) as (report, save):
        run_pairs(args, variants, points, report, save)


if __name__ == "__main__":
    main()
