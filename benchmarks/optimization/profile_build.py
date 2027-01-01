"""Profile compiler phases as a fixed set of native helpers gets a growing caller."""
import argparse
import json
import math
from pathlib import Path
import platform
from tempfile import TemporaryDirectory
from time import perf_counter

from build_times import rotated, sizes
from comparison import describe
from measurements import Inputs, checkpoint, sha256, write_report_file
from run import BUN, DRIVER, HERE, HOST, NODE, RUNNER, execute, native_timings

SHAPES = ("same", "distinct")
BUILD_PHASES = ("frontend", "sites", "cacheProcess", "nativeProcess", "package")
FRONTEND_PHASES = ("program", "check", "emit", "symbols", "types", "typeNames")


def fixture(shape, calls, fixed):
    # Equal-width names keep source size identical across the two cases.
    names = [f"f{i:04d}" for i in range(1, fixed + 1)]
    header = "".join(f"export function {f}(x: number) {{ return x * {i}; }}\n"
                     for i, f in enumerate(names, 1))
    targets = names[:calls] if shape == "distinct" else [names[0]] * calls
    body = "".join(f"  total += {fn}(delta);\n" for fn in targets)
    source = header + "export function run(total: number, delta: number) {\n" + body + "  return total;\n}\n"
    expected = 2 + (calls * (calls + 1) / 8 if shape == "distinct" else calls / 4)
    return source, ["run", *names], expected


def checked_diagnostics(report, fixed):
    # The native body count includes the entry and the module initializer.
    if (report.get("version") != 1 or report["modules"] != 1 or report["native"]["bodies"] != fixed + 2
            or any(event["kind"] == "inline" for event in report["events"])):
        raise ValueError("Expected single-module diagnostics for all exports without inlining")
    phases = report["phases"]
    ts = report["typescript"]
    for name in (*BUILD_PHASES, *FRONTEND_PHASES):
        phase = phases[name]
        if not math.isfinite(phase["ms"]) or phase["ms"] < 0 or phase["calls"] < 1 or phase["items"] < 1:
            raise ValueError(f"Missing or invalid {name} phase")
    if ts["requestCount"] < 1 or ts["serverTimeMs"] <= 0 or ts["roundTripMs"] <= 0:
        raise ValueError("Missing TypeScript request timings")
    for name in ("bindMs", "optimizeMs", "serializeMs"):
        if report["native"][name] < 0:
            raise ValueError(f"Invalid {name} timing")
    return {k: report[k] for k in ("phases", "typescript", "native", "elapsedMs")}


def measure(shape, calls, fixed, directory):
    source, names, expected = fixture(shape, calls, fixed)
    entry = directory / "fixture.ts"
    entry.write_text(source)
    output = directory / "image"
    start = perf_counter()
    execute(NODE, DRIVER, "--diagnostics", "--no-inline", entry, "--module", ",".join(names), "[]", output)
    elapsed = (perf_counter() - start) * 1000

    diagnostics = checked_diagnostics(json.loads((output / "diagnostics.json").read_text()), fixed)
    if json.loads((output / "module.ir.json").read_text())["nativeEntries"] != names:
        raise ValueError("Unexpected native export selection")
    image = output / "app.tli"
    runner = execute(RUNNER, "--trace", image, "[2,0.25]")
    native_timings(runner.stderr, 1)
    if (float(runner.stdout) != expected or "initializer_native=1\n" not in runner.stderr
            or "inlinees=0" not in runner.stderr.splitlines()):
        raise ValueError(f"Unexpected native result for {shape}/{calls}")
    reference = 'import {run} from "./module.mjs"; console.log(run(2,0.25));'
    for engine in NODE, BUN:
        if float(execute(engine, "--input-type=module", "-e", reference, cwd=output).stdout) != expected:
            raise ValueError(f"Unexpected {engine} result for {shape}/{calls}")
    phases = diagnostics["phases"]
    outside = elapsed - phases["cacheProcess"]["ms"] - phases["nativeProcess"]["ms"]
    return dict(total_ms=elapsed, outside_hosts_ms=outside, image_bytes=image.stat().st_size,
                js_sha256=sha256(output / "module.mjs"), **diagnostics)


def write_report(path, fixed, groups):
    lines = ["# Compiler phase profile", "",
             f"Every build selects run and {fixed:,} native helpers with inlining disabled. "
             "The caller repeats one target or calls distinct targets. "
             "Tables show medians and observed ranges.", "",
             "Total includes process startup and writing diagnostics. Outside hosts excludes both V8 processes. "
             "Frontend phases include TypeScript requests. The native process includes binding, optimization "
             "and serialization. Nested timings overlap and should be read separately.", ""]

    def table(heading, labels, values):
        lines.extend([f"## {heading}", "", "| Targets | Calls | " + " | ".join(labels) + " |",
                      "| --- | ---: |" + " ---: |" * len(labels)])
        for (shape, n), rows in groups.items():
            columns = zip(*(values(row) for row in rows))
            lines.append(f"| {shape} | {n} | " + " | ".join(describe(column) for column in columns) + " |")
        lines.append("")

    table("Build time in ms", ("Total", "Outside hosts", "Frontend", "Sites", "Cache", "Native", "Package"),
          lambda r: [r["total_ms"], r["outside_hosts_ms"], *(r["phases"][k]["ms"] for k in BUILD_PHASES)])
    table("Frontend time in ms", ("Program", "Check", "Emit", "Symbols", "Types", "Type names"),
          lambda r: [r["phases"][k]["ms"] for k in FRONTEND_PHASES])
    table("Checker queries", ("Symbol calls", "Symbol items", "Type calls", "Type items", "Type name calls"),
          lambda r: [r["phases"][k][field] for k in ("symbols", "types") for field in ("calls", "items")]
          + [r["phases"]["typeNames"]["calls"]])
    table("TypeScript server", ("Requests", "Round trip ms", "Server ms", "Transport ms"),
          lambda r: [r["typescript"][k] for k in ("requestCount", "roundTripMs", "serverTimeMs", "transportOverheadMs")])
    table("Native code", ("Bodies", "Bind ms", "Optimize ms", "Serialize ms", "Image bytes"),
          lambda r: [r["native"][k] for k in ("bodies", "bindMs", "optimizeMs", "serializeMs")] + [r["image_bytes"]])
    write_report_file(path, ".md", "\n".join(lines))


def profile(args, data, save):
    groups = {(shape, n): [] for shape in SHAPES for n in args.helpers}
    plan = [(r + 1, *point) for r in range(args.rounds) for point in rotated(list(groups), r)]
    rows = data["samples"]
    if [(row["round"], row["shape"], row["calls"]) for row in rows] != plan[:len(rows)]:
        raise SystemExit("Unexpected profile order in checkpoint")
    fixed = data["fixed_helpers"]
    for i, (r, shape, n) in enumerate(plan):
        series = groups[shape, n]
        if i < len(rows):
            row = rows[i]
        else:
            with TemporaryDirectory() as work:
                row = dict(round=r, shape=shape, calls=n, **measure(shape, n, fixed, Path(work)))
            if series and row["js_sha256"] != series[0]["js_sha256"]:
                raise ValueError("Repeated builds emitted different JavaScript")
            rows.append(row)
            save()
            print(r, shape, n, f"total {row['total_ms']:.1f} ms", flush=True)
        series.append(row)
    write_report(args.json, fixed, groups)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--helpers", type=sizes, default="128,512,1024",
                        help="Comma-separated call counts. The largest sets the number of helpers.")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--json", type=Path, required=True, help="Write JSON and an adjacent Markdown summary")
    parser.add_argument("--resume", action="store_true", help="Reuse matching complete profile samples from --json")
    args = parser.parse_args()
    if min(args.rounds, *args.helpers) < 1:
        parser.error("Use positive rounds and call counts")
    if max(args.helpers) > 4095:
        parser.error("The host supports at most 4095 helpers plus the entry")
    inputs = Inputs()
    for path in (HERE / "profile_build.py", HERE / "build_times.py", HERE / "run.py", NODE, BUN):
        inputs.file(path)
    inputs.frontend(DRIVER)
    versions = dict(revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    v8=execute("git", "-C", "v8", "rev-parse", "HEAD").stdout.strip(),
                    host_sha256=inputs.native(HOST), runner_sha256=inputs.native(RUNNER),
                    os=platform.platform(), node=execute(NODE, "-v").stdout.strip(),
                    bun=execute(BUN, "-v").stdout.strip())
    initial = dict(versions=versions, rounds=args.rounds, fixed_helpers=max(args.helpers), samples=[])
    with checkpoint(args, inputs, versions, initial) as (data, save):
        profile(args, data, save)


if __name__ == "__main__":
    main()
