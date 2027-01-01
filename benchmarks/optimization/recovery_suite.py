"""Measure recovery in resumable pairs of default and compatible profiles."""
import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from comparison import describe
from measurements import Inputs, checkpoint, write_report_file
from run import BUN, DRIVER, HERE, HOST, NODE, RUNNER, execute

PROBES = HERE / "recovery.mjs"


def summarize(path, results):
    metrics = {"hitsNs": "Hit ns", "isolatedMissNs": "Isolated miss ns",
               "sustainedNs": "Sustained miss ns", "firstAfterBurstNs": "First hit after burst ns",
               "loadUs": "Load µs", "peakKiB": "Runner peak KiB"}
    lines = ["# Recovery probes", "", "Values show medians and observed ranges over "
             f"{results['rounds']} rounds. Each sample checks the recovery path before timing.", "",
             "| Probe | " + " | ".join(metrics.values()) + " |",
             "| --- |" + " ---: |" * len(metrics)]
    for name, result in results["probes"].items():
        columns = (describe([sample[key] for sample in result["samples"]]) for key in metrics)
        lines.append(f"| {name} | " + " | ".join(columns) + " |")
    write_report_file(path, ".md", "\n".join(lines) + "\n")


def run_pairs(args, results, save):
    for name in args.probes:
        keys = [name + suffix for suffix in ("-default", "-compat")]
        rows = results["probes"]
        if any(key in rows for key in keys):
            if not all(key in rows and len(rows[key]["samples"]) == args.rounds for key in keys):
                raise SystemExit(f"Incomplete recovery comparison for {name}")
            continue
        with TemporaryDirectory() as tmp:
            output = Path(tmp) / "probe.json"
            run = execute(NODE, PROBES, "--probe", name, "--rounds", str(args.rounds), "--json", output)
            pair = json.loads(output.read_text())
            if (list(pair["probes"]) != keys or any(pair[key] != results[key] for key in
                    ("hostSha256", "runnerSha256", "node", "bun", "rounds")) or
                    any(len(row["samples"]) != args.rounds for row in pair["probes"].values())):
                raise SystemExit(f"Inconsistent recovery comparison for {name}")
            rows.update(pair["probes"])
            save()
            print(run.stdout, end="", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--json", type=Path, required=True)
    parser.add_argument("--resume", action="store_true", help="Reuse matching profile pairs")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("Use a positive round count")
    inputs = Inputs()
    inputs.frontend(DRIVER)
    inputs.tool("cc")
    for path in (Path(__file__).resolve(), PROBES, HERE / "measure.c", NODE, BUN):
        inputs.file(path)
    args.probes = json.loads(execute(NODE, PROBES, "--list").stdout)
    tools = dict(node=execute(NODE, "-v").stdout.strip(), bun=execute(BUN, "-v").stdout.strip(),
                 hostSha256=inputs.native(HOST), runnerSha256=inputs.native(RUNNER))
    versions = dict(**tools, revision=execute("git", "rev-parse", "HEAD").stdout.strip(),
                    v8=execute("git", "-C", "v8", "rev-parse", "HEAD").stdout.strip())
    initial = dict(**tools, rounds=args.rounds, probes={})
    with checkpoint(args, inputs, versions, initial) as (results, save):
        run_pairs(args, results, save)
        summarize(args.json, results)


if __name__ == "__main__":
    main()
