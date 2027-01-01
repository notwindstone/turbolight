"""Describe paired and standalone measurements without turning noise into failures."""
from statistics import median

from measurements import write_report_file

RECHECK_ROUNDS = 7


def describe(samples):
    def fmt(value):
        return f"{value:,.0f}" if int(value) == value else f"{value:,.6g}"

    value = fmt(median(samples))
    if len(samples) == 1:
        return value
    return f"{value} [{fmt(min(samples))}–{fmt(max(samples))}]"


def difference(current, previous, rounds, *, image=False, throughput=False):
    if not previous or not median(previous):
        return "—", ""
    delta = 100 * (median(current) - median(previous)) / median(previous)
    signal = ""
    if image:
        if min(current) > max(previous):
            signal = "Larger"
    elif rounds >= 3 and min(len(current), len(previous)) >= 3:
        worse = max(current) < min(previous) if throughput else min(current) > max(previous)
        if worse and abs(delta) >= 5:
            signal = "Review"
    return f"{delta:+.2f}%", signal


def assess(row, rounds, runners):
    _, control, metric, current, previous = row
    delta, signal = difference(current, previous, rounds, image=metric == "Image bytes",
                               throughput=metric == "Calls/s")
    if metric in ("Minor faults", "Cold CPU ms", "Warm CPU ms"):
        return delta, ""
    if signal == "Review" and control == "old-runner" and runners and runners["identical"]:
        signal = "Copy"
    return delta, signal


def recheck_targets(args, report, rows):
    if not args.recheck and "recheck" not in report:
        return set()
    runners = report.get("versions", {}).get("runners")
    selected = {row[0] for row in rows if assess(row, args.rounds, runners)[1] == "Review"}
    if selected and "recheck" not in report:
        print(f"Rechecking {', '.join(sorted(selected))} for {RECHECK_ROUNDS} rounds", flush=True)
    return selected


def write_report(path, title, rounds, rows, *, single_build=False, runners=None, recheck_rows=None):
    lines = [f"# {title}", "",
             f"Each workload ran for {rounds} {'round' if rounds == 1 else 'rounds'}. "
             "Repeated measurements show medians and observed ranges. Percentages compare the current "
             "build with the named control. Higher throughput and lower costs are better.", ""]
    if single_build:
        lines.extend(["Build time, compiler peak RSS and image bytes are single observations. "
                      "Runtime rounds reuse the same images.", ""])
    if runners:
        if runners["current"] == runners["effective_saved"]:
            lines.extend(["The saved and current builds ran on the current runner path. The executable, snapshots "
                          "and ICU data matched byte for byte.", ""])
        else:
            lines.extend(["The comparison used separate runner paths. File-backed pages can affect peak RSS "
                          "even when executable bytes match.", ""])
        if single_build and runners["identical"]:
            lines.extend(["**Copy** marks a review signal on identical runner copies. "
                          "The old-runner control uses the saved path with the current image.", ""])
    lines.extend([
        "**Review** flags a deterioration of at least 5% with disjoint ranges and at least three "
        "rounds and observations per side. CPU time and minor faults are diagnostic only. "
        "Repeat flagged cases before drawing conclusions. "
        "**Larger** marks an increase in image bytes with disjoint ranges, even for a single build.", "",
        "| Workload | Control | Metric | Control value | Current | Change | Signal |",
        "| --- | --- | --- | ---: | ---: | ---: | --- |"])
    reviews = []
    for row in rows:
        name, control, metric, current, previous = row
        delta, signal = assess(row, rounds, runners)
        if signal == "Review":
            reviews.append((name, control, metric))
        baseline = describe(previous) if previous else "—"
        lines.append(f"| {name} | {control} | {metric} | {baseline} | {describe(current)} "
                     f"| {delta} | {signal} |")
    if reviews and recheck_rows is not None:
        repeated = {row[:3]: row for row in recheck_rows}
        lines.extend(["", "## Fresh measurements", "",
                      f"Each flagged workload ran for {RECHECK_ROUNDS} additional rounds. "
                      "The table applies the same review rule to these rounds alone. "
                      "The JSON retains all observations from both runs.", "",
                      "| Workload | Control | Metric | Control value | Current | Change | Review repeated |",
                      "| --- | --- | --- | ---: | ---: | ---: | --- |"])
        for key in reviews:
            if key[2] == "Calls/s" and key not in repeated:
                # A zero-duration observation has no finite reciprocal.
                lines.append(f"| {' | '.join(key)} | — | — | — | Unavailable |")
                continue
            row = repeated[key]
            delta, signal = assess(row, RECHECK_ROUNDS, runners)
            lines.append(f"| {' | '.join(key)} | {describe(row[4])} | {describe(row[3])} "
                         f"| {delta} | {'Yes' if signal == 'Review' else 'No'} |")
    write_report_file(path, ".md", "\n".join(lines) + "\n")


def runtime_rows(fixtures):
    def metrics(engine):
        rows = engine["samples"]
        yield "Steady ms", [row["steady_ms"] for row in rows]
        if all(row["steady_ms"] > 0 for row in rows):
            yield "Calls/s", [1000 / row["steady_ms"] for row in rows]
        for key, label in (("first_ms", "First ms"), ("startup_ms", "Startup ms"),
                           ("load_us", "Load µs"), ("peak_kib", "Runner peak KiB"),
                           ("minor_faults", "Minor faults")):
            yield label, [row[key] for row in rows]
        for key, label in (("build_ms", "Build ms"), ("image_bytes", "Image bytes"),
                           ("compiler_peak_kib", "Compiler peak KiB")):
            if key in engine:
                yield label, [engine[key]]

    for name, result in fixtures.items():
        engines = result["engines"]
        controls = [c for c in ("saved", "previous", "old-runner", "plain") if c in engines]
        for control in controls or ["—"]:
            previous = dict(metrics(engines[control])) if controls else {}
            for metric, values in metrics(engines["default"]):
                if not controls or metric in previous:
                    yield name, control, metric, values, previous.get(metric)


def scaling_rows(groups, samples_for):
    labels = {"cold_ms": "Cold ms", "warm_ms": "Warm ms", "load_us": "Load µs",
              "cold_cpu_ms": "Cold CPU ms", "warm_cpu_ms": "Warm CPU ms",
              "runner_minor_faults": "Minor faults",
              "compiler_peak_kib": "Compiler peak KiB", "runner_peak_kib": "Runner peak KiB",
              "image_bytes": "Image bytes"}
    for shape, series in groups.items():
        previous = {s["size"]: samples_for(s) for s in series if s["variant"] == "previous"}
        for point in series:
            if point["variant"] == "current":
                n = point["size"]
                for metric, values in samples_for(point).items():
                    yield (f"{shape} {n}", "previous" if previous else "—", labels[metric],
                           values, previous.get(n, {}).get(metric))


def build_report(path, results):
    lines = ["# Standalone build times", "",
             "Build times in milliseconds, with medians and observed ranges.", "",
             "| Workload | Tool | Time (ms) |", "| --- | --- | ---: |"]
    for key in ("trees_ms", "scaling_ms"):
        for tool, samples in results.get(key, {}).items():
            for mode, values in samples.items():
                name = f"Trees {mode}" if key == "trees_ms" else f"{mode} helpers"
                lines.append(f"| {name} | {tool} | {describe(values)} |")
    write_report_file(path, ".md", "\n".join(lines) + "\n")
