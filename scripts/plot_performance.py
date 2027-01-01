"""Generate the current and archived performance charts from Markdown tables."""

import re
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]


def tables(filename, heading):
    for block in (ROOT / filename).read_text().split("\n\n"):
        if block.startswith(f"| {heading} |"):
            lines = block.replace("**", "").splitlines()
            yield [[cell.strip() for cell in line.strip("|").split("|")]
                   for line in [lines[0], *lines[2:]]]


class Chart:
    def __init__(self, title, height):
        self.svg = ET.Element("svg", xmlns="http://www.w3.org/2000/svg",
                              viewBox=f"0 0 900 {height}", width="900", height=str(height),
                              **{"font-family": "DejaVu Sans, sans-serif"})
        ET.SubElement(self.svg, "title").text = title
        self.box(0, 0, 900, height, "#f5f8fa")

    def box(self, x, y, width, height, color):
        ET.SubElement(self.svg, "rect", x=str(x), y=str(y), width=str(width),
                      height=str(height), rx="4", fill=color)

    def label(self, x, y, value, size=16, bold=False, anchor="start", color="#122d42"):
        ET.SubElement(self.svg, "text", x=str(x), y=str(y), fill=color,
                      **{"font-size": str(size), "text-anchor": anchor,
                         "font-weight": "bold" if bold else "normal"}).text = value

    def save(self, name):
        ET.indent(self.svg)
        (ROOT / "docs" / f"{name}.svg").write_text(ET.tostring(self.svg, encoding="unicode") + "\n")


def trees(table, name):
    header, *rows = table
    chart = Chart("Binary tree timings in milliseconds", 94 + 40 * len(rows))
    engines = [re.sub(r"\[(.*?)\]\(.*?\)", r"\1", row[0]) for row in rows]
    for i, engine in enumerate(engines):
        chart.label(18, 98 + 40 * i, engine, bold=engine == "Turbolight")
    for col, x in enumerate([178, 548], 1):
        title, count = header[col].split(", ", 1)
        chart.label(x, 32, title, 20, True)
        chart.label(x, 56, count + "  ·  ms, lower is better", 14)
        values = [row[col].removesuffix(" ms") for row in rows]
        maximum = max(float(value) for value in values if value != "—")
        for i, value in enumerate(values):
            y = 82 + 40 * i
            if value != "—":
                width = round(245 * float(value) / maximum, 2)
                chart.box(x, y, 245, 20, "#e1eaf0")
                chart.box(x, y, width, 20, "#006960" if engines[i] == "Turbolight" else "#527698")
            chart.label(x + 318, y + 16, value, anchor="end")
    chart.save(name)


def build_bars(name, table, title):
    header, *rows = table
    colors = ["#527698", "#006960", "#a45519"]
    maximum = max(float(v) for row in rows for v in row[1:])
    step = 30 * (len(header) - 1) + 16
    chart = Chart(title, 66 + len(rows) * step)
    chart.label(18, 33, title, 20, True)
    for i, label in enumerate(header[1:]):
        x = 711 - 178 * (len(header) - 2 - i)
        chart.box(x, 19, 16, 16, colors[i])
        chart.label(x + 24, 33, label, 15)
    for i, (label, *values) in enumerate(rows):
        top = 58 + i * step
        chart.label(18, top + 16 + 15 * (len(values) - 1), label, bold=True)
        for j, value in enumerate(values):
            y = top + 30 * j
            chart.box(153, y, 627, 22, "#e1eaf0")
            chart.box(153, y, round(627 * float(value) / maximum, 2), 22, colors[j])
            chart.label(873, y + 17, value, anchor="end")
    chart.save(name)


def heatmap(name, table, metric):
    header, *rows = table
    chart = Chart(metric, 96 + 36 * len(rows))
    chart.label(18, 32, metric, 20, True)
    # Bucket relative to each row minimum so outliers cannot wash out close results.
    bands = [(1, "Lowest", "#006960"), (1.1, "≤1.1×", "#a2ddd0"),
             (1.5, "≤1.5×", "#cce9e3"), (2, "≤2×", "#e0eaf0"),
             (float("inf"), ">2×", "#fce2c4")]
    chart.label(278, 32, "Relative to row minimum", 15)
    for i, (_, label, color) in enumerate(bands):
        x = 482 + 82 * i
        chart.box(x, 17, 18, 18, color)
        chart.label(x + 23, 32, label, 14)
    step = 650 // (len(header) - 1)
    for col, engine in enumerate(header[1:]):
        x = 238 + step * col
        chart.label(x + (step - 12) // 2, 71, engine, 16, True, "middle")
    for i, (workload, *values) in enumerate(rows):
        y = 82 + i * 36
        chart.label(18, y + 22, workload)
        best = min(float(v) for v in values if v != "—")
        for col, value in enumerate(values):
            x = 238 + step * col
            winner = value != "—" and float(value) == best
            if value != "—":
                color = next(c for limit, _, c in bands if float(value) / best <= limit)
                chart.box(x, y, step - 12, 32, color)
            chart.label(x + (step - 12) // 2, y + 22, value, 16, winner, "middle",
                        "white" if winner else "#122d42")
    chart.save(name)


def current_charts():
    steady, rss = tables("PERFORMANCE.md", "Workload")
    ranges, first, launch, inputs = tables("PERFORMANCE.md", "Fixture")
    engines = steady[0][1:]
    workloads = [row[0] for row in steady[1:]]
    for table in (steady, ranges, rss, first, launch, inputs):
        if [row[0] for row in table[1:]] != workloads or any(len(row) != len(table[0]) for row in table):
            raise ValueError("Mismatched workloads or missing cells in PERFORMANCE.md")
        if table is not inputs and (table[0][1:] != engines or "scriptc" not in engines):
            raise ValueError("Expected the same engines, including scriptc, in every comparison")

    heatmap("throughput", steady, "Steady state (ms)")
    heatmap("peak-rss", rss, "Peak RSS (MiB)")

    # The README uses the report's tree row and input depths directly.
    i = workloads.index("trees") + 1
    small, large = (2 ** (int(depth) + 1) - 1 for depth in inputs[i][1:3])
    header = ["Engine", f"First call, {small:,} nodes", f"After warm-up, {large:,} nodes"]
    trees([header, *zip(engines, first[i][1:], steady[i][1:], strict=True)], "tree-comparison")


if __name__ == "__main__":
    current_charts()

    archive = "benchmarks/optimization/COMPARISON.md"
    tree_table, = tables(archive, "Engine")
    trees(tree_table, "trees")
    builds, = tables(archive, "Compiler")
    scale, = tables(archive, "Helpers")
    build_bars("builds", builds, "Tree application build")
    for row in scale[1:]:
        row[0] += " helper" if row[0] == "1" else " helpers"
    build_bars("scaling", scale, "Cold build time (ms)")
    data = iter(tables(archive, "Workload"))
    for name in ("standard", "buffers", "kernels", "depth"):
        time, rss = next(data), next(data)
        if [r[0] for r in time] != [r[0] for r in rss]:
            raise ValueError(f"Mismatched workloads in {name}")
        heatmap(name + "-time", time, "Steady state (ms)")
        if name == "standard":
            heatmap(name + "-rss", rss, "Peak RSS (MiB)")
            heatmap("first-call", next(data), "First call (ms)")
            heatmap("launch", next(data), "Launch to exit (ms)")
    if next(data, None):
        raise ValueError("Unexpected workload table")
