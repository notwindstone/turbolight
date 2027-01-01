"""Describe paired and standalone measurements without turning noise into failures."""
from statistics import median

from measurements import write_report_file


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


def write_report(path, title, rounds, rows, *, single_build=False):
    lines = [f"# {title}", "",
             f"Each workload ran for {rounds} {'round' if rounds == 1 else 'rounds'}. "
             "Repeated measurements show medians and observed ranges. Percentages compare the current "
             "build with the named control. Higher throughput and lower costs are better.", ""]
    if single_build:
        lines.extend(["Build time, compiler peak RSS and image bytes are single observations. "
                      "Runtime rounds reuse the same images.", ""])
    lines.extend([
        "**Review** flags a deterioration of at least 5% with disjoint ranges and at least three "
        "rounds and observations per side. Rerun these cases before drawing conclusions. "
        "**Larger** marks an increase in image bytes with disjoint ranges, even for a single build.", "",
        "| Workload | Control | Metric | Control value | Current | Change | Signal |",
        "| --- | --- | --- | ---: | ---: | ---: | --- |"])
    for name, control, metric, current, previous in rows:
        delta, signal = difference(current, previous, rounds, image=metric == "Image bytes",
                                   throughput=metric == "Calls/s")
        baseline = describe(previous) if previous else "—"
        lines.append(f"| {name} | {control} | {metric} | {baseline} | {describe(current)} "
                     f"| {delta} | {signal} |")
    write_report_file(path, ".md", "\n".join(lines) + "\n")


def runtime_rows(fixtures):
    def metrics(engine):
        rows = engine["samples"]
        yield "Steady ms", [row["steady_ms"] for row in rows]
        if all(row["steady_ms"] > 0 for row in rows):
            yield "Calls/s", [1000 / row["steady_ms"] for row in rows]
        for key, label in (("first_ms", "First ms"), ("startup_ms", "Startup ms"),
                           ("load_us", "Load µs"), ("peak_kib", "Runner peak KiB")):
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
