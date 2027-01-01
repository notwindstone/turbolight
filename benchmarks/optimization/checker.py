"""Isolate strict TypeScript checking and the TS2563 control-flow limit."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from build_times import rotated, sizes
from comparison import describe
from measurements import Inputs, checkpoint, environment, write_report_file
from run import ROOT

TSC = ROOT / "compiler/node_modules/@typescript/typescript-linux-x64/lib/tsc"
OPTIONS = dict(target="ES2023", module="ESNext", strict=True, skipLibCheck=False,
               skipDefaultLibCheck=False, types=[], noEmit=True)
CASES = ("compound", "expanded", "read", "local", "narrowed")


def fixture(case, n):
    parameter = "x: number"
    setup = ""
    if case == "local":
        parameter, setup = "start: number", "let x = start;\n"
    elif case == "narrowed":
        parameter, setup = "x: number | undefined", "if (x === undefined) return 0;\n"
    statement = {"read": "x + f(y);", "expanded": "x = x + f(y);"}.get(case, "x += f(y);")
    return ("function f(x: number) { return x * 2; }\n"
            f"export function run({parameter}, y: number): number {{\n"
            + setup + (statement + "\n") * n + "return x;\n}\n")


def check(tsc, directory, source, *, negative=False):
    (directory / "input.ts").write_text(source)
    result = subprocess.run([tsc, "-p", "tsconfig.json", "--extendedDiagnostics", "--pretty", "false",
                             "--locale", "en"], cwd=directory, env=environment(directory),
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    codes = re.findall(r"error TS(\d+):", result.stdout)
    timing = re.search(r"^Check time:\s+([0-9.]+)s$", result.stdout, re.MULTILINE)
    # A future checker can accept longer bodies. Record the observed outcome
    # instead of treating a faster rejection as a successful build.
    allowed = [["2322"]] if negative else [[], ["2563"]]
    if codes not in allowed or result.returncode != (2 if codes else 0) or not timing:
        raise ValueError(f"Unexpected TypeScript result ({result.returncode})\n{result.stdout}")
    return dict(ms=round(float(timing[1]) * 1000), outcome=f"TS{codes[0]}" if codes else "accepted")


def probe(args, data, save, directory):
    config = dict(compilerOptions=OPTIONS, files=["input.ts"])
    (directory / "tsconfig.json").write_text(json.dumps(config))
    groups = {(n, case): [] for n in args.statements for case in args.cases}
    plan = [(i + 1, n, case) for i in range(args.rounds) for n, case in rotated(list(groups), i)]
    rows = data["samples"]
    if [(row["round"], row["n"], row["case"]) for row in rows] != plan[:len(rows)]:
        raise SystemExit("Unexpected checker samples in checkpoint")
    if len(rows) < len(plan):
        check(args.tsc, directory, "function invalid(x: number | undefined): number { return x; }", negative=True)
    for index, (r, n, case) in enumerate(plan):
        series = groups[n, case]
        if index == len(rows):
            sample = check(args.tsc, directory, fixture(case, n))
            if series and sample["outcome"] != series[0]["outcome"]:
                raise ValueError(f"Inconsistent diagnostics for {case}/{n}")
            rows.append(dict(round=r, n=n, case=case, **sample))
            save()
            print(r, n, case, sample["outcome"], sample["ms"], "ms", flush=True)
        series.append(rows[index])

    versions = data["versions"]
    title = versions["typescript"]
    if versions.get("collapse") is not None:
        title += f" (COLLAPSE={versions['collapse']})"
    lines = ["# Strict TypeScript checking", "", title, "",
             "Each process checks a fresh program and its standard libraries. Times are medians "
             "and observed ranges from the checker. TS2563 marks a rejected input.", "",
             "| Statements | Case | Outcome | Check time (ms) |", "| ---: | --- | --- | ---: |"]
    for (n, case), series in groups.items():
        times = describe([row["ms"] for row in series])
        lines.append(f"| {n} | {case} | {series[0]['outcome']} | {times} |")
    write_report_file(args.json, ".md", "\n".join(lines) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--statements", type=sizes, default="512,1024,1536,2048",
                        help="Comma-separated statement counts (default 512,1024,1536,2048)")
    parser.add_argument("--cases", nargs="+", choices=CASES, default=list(CASES[:3]))
    parser.add_argument("--tsc", type=Path, default=TSC, help="Native tsc executable (default pinned)")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--json", type=Path, required=True)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    if args.rounds < 1 or len(set(args.cases)) != len(args.cases):
        parser.error("Use positive rounds and distinct cases")
    args.tsc = args.tsc.resolve()
    if not args.tsc.is_file() or not os.access(args.tsc, os.X_OK):
        parser.error(f"Missing executable {args.tsc}. See DEVELOPMENT.md for setup.")
    inputs = Inputs()
    for path in (Path(__file__), Path(__file__).with_name("build_times.py"),
                 args.tsc, *sorted(args.tsc.parent.glob("lib*.d.ts"))):
        inputs.file(path)
    # The experimental upstream patch switches algorithms in the same binary.
    versions = dict(typescript=subprocess.check_output([args.tsc, "--version"], text=True).strip(),
                    collapse=os.getenv("COLLAPSE"))
    initial = dict(versions=versions, samples=[])
    with checkpoint(args, inputs, versions, initial) as (data, save), TemporaryDirectory() as temp:
        probe(args, data, save, Path(temp))


if __name__ == "__main__":
    main()
