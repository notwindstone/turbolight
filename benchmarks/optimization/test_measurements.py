"""Check interruption boundaries, input identity and benchmark comparison signals."""
from argparse import Namespace
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from xml.etree import ElementTree as ET

import build_times
from comparison import RECHECK_ROUNDS, assess, difference, recheck_targets, runtime_rows, write_report
from measurements import Inputs, checkpoint, environment, write_report_file
import run
import scaling


class Checkpoint(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.path = self.base / "reports" / "test.json"
        self.args = Namespace(json=self.path, resume=True, fixtures=["trees", "inventory"],
                              rounds=1, d8=False, perf=None)
        output = redirect_stdout(StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def test_failed_replace_keeps_last_completed_measurement(self):
        with checkpoint(self.args, Inputs(), {}, {"results": []}) as (data, save):
            data["results"].append(1)
            save()
            first = self.path.read_bytes()
            data["results"].append(2)
            with patch("os.replace", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                save()
            with self.assertRaisesRegex(SystemExit, "Another benchmark"), checkpoint(self.args, Inputs(), {}, {}):
                pass
            sibling = Namespace(**{**vars(self.args), "json": self.path.with_suffix(".data")})
            with self.assertRaisesRegex(SystemExit, "Another benchmark"), checkpoint(sibling, Inputs(), {}, {}):
                pass
        self.assertEqual([self.path], list(self.path.parent.iterdir()))
        self.assertEqual(first, self.path.read_bytes())
        with checkpoint(self.args, Inputs(), {}, {}) as (data, _):
            self.assertEqual(data["results"], [1])
        for invalid in (b"{", b"{}", first.replace(b'"rounds": 1', b'"rounds": 2')):
            self.path.write_bytes(invalid)
            with self.assertRaisesRegex(SystemExit, "Cannot resume"), checkpoint(self.args, Inputs(), {}, {}):
                pass
            self.assertEqual(self.path.read_bytes(), invalid)

    def test_reject_input_and_report_collisions_before_measurement(self):
        self.args.resume = False
        self.path.parent.mkdir()
        for suffix in (".md", ".svg"):
            report = self.path.with_suffix(suffix)
            report.write_text("project notes")
            with self.assertRaisesRegex(SystemExit, "unrelated or edited report"), checkpoint(
                    self.args, Inputs(), {}, {}, reports=(".md", ".svg")):
                self.fail("Started measuring with an unsafe output")
            self.assertFalse(self.path.exists())
            self.assertEqual(report.read_text(), "project notes")
            report.unlink()
        self.path.write_text("unrelated")
        with self.assertRaisesRegex(SystemExit, "Cannot replace"), checkpoint(self.args, Inputs(), {}, {}):
            pass
        inputs = Inputs()
        inputs.file(self.path)
        with self.assertRaisesRegex(SystemExit, "Unsafe benchmark output"), checkpoint(self.args, inputs, {}, {}):
            pass
        self.assertEqual(self.path.read_text(), "unrelated")

    def test_restarting_clears_stale_summaries_and_preserves_edits(self):
        with checkpoint(self.args, Inputs(), {}, {"results": [1]}) as (_, save):
            save()
            write_report_file(self.path, ".md", "# Results\n")
            write_report_file(self.path, ".svg", "<svg/>\n")
        summary = self.path.with_suffix(".md")
        self.args.resume = False
        with self.assertRaisesRegex(SystemExit, "unrelated or edited report"):
            write_report_file(self.path.with_suffix(".other"), ".md", "wrong source")
        with self.assertRaises(KeyboardInterrupt):
            with checkpoint(self.args, Inputs(), {}, {"results": [2]}) as (_, save):
                self.assertTrue(summary.exists())
                save()
                raise KeyboardInterrupt
        self.assertEqual(json.loads(self.path.read_text())["results"], [2])
        self.assertFalse(summary.exists())
        self.assertFalse(self.path.with_suffix(".svg").exists())
        write_report_file(self.path, ".md", "# Updated\n")
        summary.write_text(summary.read_text() + "personal notes\n")
        with self.assertRaisesRegex(SystemExit, "unrelated or edited report"), checkpoint(
                self.args, Inputs(), {}, {}):
            pass
        self.assertIn("personal notes", summary.read_text())

    def test_isolated_build_caches_and_environment_identity(self):
        settings = dict(NODE_COMPILE_CACHE="/shared", GOAMD64="v1", CGO_ENABLED="0", GOGC="100")
        with patch.dict(os.environ, settings, TURBOLIGHT_COMPILE_HOST="/override"):
            self.assertNotIn("TURBOLIGHT_COMPILE_HOST", environment())
            self.assertEqual(environment()["NODE_COMPILE_CACHE"], "/shared")
            for cache in ("HOME", "NODE_COMPILE_CACHE", "XDG_CACHE_HOME", "GOCACHE"):
                cold = environment(self.base)[cache]
                self.assertTrue(Path(cold).is_relative_to(self.base))
                self.assertEqual(cold, environment(self.base)[cache])
                self.assertNotEqual(cold, environment(self.base / "other")[cache])
            with checkpoint(self.args, Inputs(), {}, {}) as (_, save):
                save()
            for name in settings:
                with self.subTest(name=name), patch.dict(os.environ, {name: "changed"}):
                    with self.assertRaisesRegex(SystemExit, "environment_sha256"), checkpoint(
                            self.args, Inputs(), {}, {}):
                        pass

    def test_no_reuse_after_input_changes(self):
        files = ["compile.mjs", "compiler.ts", "bun.lock", "diagnostic-schema.json", "node_modules/typescript/bin/tsc",
                 "tlcompile", "snapshot_blob.bin", "snapshot_frozen.bin", "icudtl.dat",
                 "benchmarks/chain-barrel/index.ts", "benchmarks/chain-direct/geometry.ts",
                 "benchmarks/chain-single/fixture.go"]
        for name in files:
            path = self.base / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"old")

        def session():
            inputs = Inputs()
            inputs.frontend(self.base / "compile.mjs")
            inputs.native(self.base / "tlcompile")
            with patch.object(run, "ROOT", self.base):
                run.fixture_inputs(inputs, ["chain-barrel"])
            return checkpoint(self.args, inputs, {}, {})

        with session() as (_, save):
            save()
            original = self.path.read_bytes()
            (self.base / "compiler.ts").write_bytes(b"new")
            with self.assertRaisesRegex(SystemExit, "changed during measurement"):
                save()
            (self.base / "compiler.ts").write_bytes(b"old")
        for name in files:
            with self.subTest(name=name):
                path = self.base / name
                path.write_bytes(b"new")
                with self.assertRaisesRegex(SystemExit, "changed files"), session():
                    pass
                path.write_bytes(b"old")
        self.args.fixtures.reverse()
        with self.assertRaisesRegex(SystemExit, "changed options"), session():
            pass
        self.args.fixtures.reverse()
        self.args.rounds = 2
        with self.assertRaisesRegex(SystemExit, "changed options"), session():
            pass
        self.assertEqual(original, self.path.read_bytes())

    def test_runtime_skips_completed_fixtures_and_individual_depths(self):
        self.args.fixtures.insert(1, "trees-depth")
        observed = []
        built = []

        def measure(name, directory, rounds, builds, variants, depth):
            observed.append((name, depth))
            if len(observed) == 3:
                raise KeyboardInterrupt
            return dict(engines={"default": {"samples": [1]}})

        def build(name, *args):
            built.append(name)
            return {}

        def invoke():
            with checkpoint(self.args, Inputs(), {}, {"fixtures": {}}) as (data, save):
                run.run_suite(self.args, {}, data, save)

        with (patch.object(run, "DEPTHS", (8, 10)), patch.object(run, "benchmark", measure),
              patch.object(run, "build", build), patch.object(run, "build_scriptc"), patch.object(run, "execute")):
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            self.assertEqual(list(json.loads(self.path.read_text())["fixtures"]), ["trees", "trees-8"])
            invoke()
            invoke()
        self.assertEqual(observed, [("trees", None), ("trees", 8), ("trees", 10),
                                    ("trees", 10), ("inventory", None)])
        self.assertEqual(built, ["trees", "trees-depth", "trees-depth", "inventory"])

    def test_scaling_retries_the_entire_matched_point_in_rotated_order(self):
        args = Namespace(json=self.path, resume=True, rounds=2, cases=["single"], fixed_helpers=1, loads=1,
                         recheck=False)
        variants = {"previous": None, "current": None}
        points = [("single", 1), ("single", 2)]
        order = []

        def measure(helper, directory, binaries, series, fixed, loads):
            order.append((series["size"], series["variant"]))
            if len(order) == 4:
                raise KeyboardInterrupt
            series.update(js_sha256="js", native_exports=1, diagnostics=dict(decoded_modules=1, bound_functions=2))
            for mode in ("cold", "warm"):
                series["builds"].append(dict(mode=mode, build_ms=1, compiler_cpu_ms=1, compiler_peak_kib=2,
                                             image_bytes=3, load_us=[4], runner_peak_kib=[5], runner_minor_faults=[6]))

        def invoke():
            initial = dict(rounds=2, loads_per_build=1,
                           series=[dict(shape=shape, size=n, variant=v, builds=[])
                                   for shape, n in points for v in variants])
            with checkpoint(args, Inputs(), {}, initial, reports=(".md", ".svg")) as (data, save):
                scaling.run_pairs(args, variants, points, data, save)

        with patch.object(scaling, "pair", measure), patch.object(scaling, "execute"):
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            saved = json.loads(self.path.read_text())
            self.assertEqual([len(point["builds"]) for point in saved["series"]], [2, 2, 0, 0])
            saved["series"][0]["builds"].pop()
            with self.assertRaisesRegex(SystemExit, "Incomplete comparison"):
                scaling.pending_points(saved, points, variants)
            invoke()
            self.path.with_suffix(".svg").unlink()
            invoke()
        self.assertEqual(order, [(1, "previous"), (1, "current"), (2, "current"), (2, "previous"),
                                 (2, "current"), (2, "previous"), (2, "previous"), (2, "current"),
                                 (1, "current"), (1, "previous")])
        self.assertTrue(ET.parse(self.path.with_suffix(".svg")).getroot().tag.endswith("svg"))
        self.assertIn("Cold ms", self.path.with_suffix(".md").read_text())

    def test_build_comparisons_keep_cold_warm_pairs_together(self):
        tools = ["Turbolight", "Go"]
        seen = []

        def compile_app(tool, directory):
            seen.append(tool)
            if tool == "Turbolight":
                (directory / "image").mkdir()
            else:
                (directory / "app").touch()
            if len(seen) == 4:
                raise KeyboardInterrupt
            return 100, 16.75

        def invoke():
            initial = {"trees_ms": {tool: dict(cold=[], warm=[]) for tool in tools}}
            with checkpoint(self.args, Inputs(), {}, initial) as (data, save):
                build_times.trees(data["trees_ms"], 1, save)

        with patch.object(build_times, "compile_app", compile_app), patch.object(build_times, "TOOLS", tools):
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            invoke()
        self.assertEqual(seen, ["Turbolight"] * 2 + ["Go"] * 4)
        self.assertEqual(json.loads(self.path.read_text())["trees_ms"]["Go"], dict(cold=[100], warm=[100]))

    def test_recheck_keeps_export_shape_and_resumes_only_the_flagged_point(self):
        args = Namespace(json=self.path, resume=True, rounds=3, helpers=[1, 2, 4], loads=1, recheck=True)
        points = [("exports", n) for n in args.helpers]
        variants = {"previous": None, "current": None}
        observed = []

        def measure(helper, directory, binaries, series, fixed, loads):
            self.assertEqual(fixed, 4)
            n = series["size"]
            observed.append(n)
            if len(observed) == 22:
                raise KeyboardInterrupt
            series.update(js_sha256="js", native_exports=1, diagnostics=dict(decoded_modules=1, bound_functions=2))
            current = series["variant"] == "current"
            for mode in ("cold", "warm"):
                slow = current and n == 2 and (len(observed) <= 18 or mode == "warm")
                series["builds"].append(dict(mode=mode, build_ms=125 if slow else 100,
                                             compiler_cpu_ms=101, compiler_peak_kib=2, image_bytes=3,
                                             load_us=[4], runner_peak_kib=[5], runner_minor_faults=[6]))

        def invoke():
            initial = dict(rounds=3, loads_per_build=1, series=scaling.new_series(points, variants))
            with checkpoint(args, Inputs(), {}, initial, reports=(".md", ".svg")) as (data, save):
                scaling.run_pairs(args, variants, points, data, save)

        with patch.object(scaling, "pair", measure), patch.object(scaling, "execute"):
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            data = json.loads(self.path.read_text())
            self.assertEqual([len(s["builds"]) for s in data["recheck"]["series"]], [2, 2])
            invoke()
            invoke()
        self.assertEqual(observed[18:], [2] * (2 * RECHECK_ROUNDS + 2))
        output = self.path.with_suffix(".md").read_text()
        self.assertIn("| +25.00% | Review |", output)
        self.assertIn("| +0.00% | No |", output)
        self.assertIn("| +25.00% | Yes |", output)

    def test_runtime_rechecks_only_one_depth_with_new_builds(self):
        args = Namespace(json=self.path, resume=True, rounds=3, fixtures=["trees-depth"], perf=None,
                         recheck=True, d8=False)
        observed = []

        def measure(name, directory, rounds, builds, variants, depth):
            observed.append((rounds, depth))
            def engine(first):
                return dict(samples=[dict(steady_ms=1, first_ms=first, startup_ms=1, load_us=1, peak_kib=1,
                                          minor_faults=1)] * rounds)
            return dict(engines=dict(default=engine(2 if depth == 10 else 1), saved=engine(1)))

        with (patch.object(run, "DEPTHS", (8, 10)), patch.object(run, "benchmark", measure),
              patch.object(run, "build", return_value={}) as build, patch.object(run, "build_scriptc"),
              patch.object(run, "execute")):
            for recheck in (False, True, False):
                args.recheck = recheck
                with checkpoint(args, Inputs(), {}, dict(versions={}, fixtures={})) as (data, save):
                    run.compare(args, {}, data, save)
        self.assertEqual(build.call_count, 2)
        self.assertEqual(observed, [(3, 8), (3, 10), (RECHECK_ROUNDS, 10)])
        self.assertIn("| +100.00% | Yes |", self.path.with_suffix(".md").read_text())

    def test_build_scaling_retries_the_whole_size_after_an_interruption(self):
        helpers = build_times.sizes("4,1")
        self.assertEqual(helpers, [1, 4])
        seen = []

        def compile_app(tool, directory):
            suffix = "go" if tool == "Go" else "ts"
            n = (directory / f"fixture.{suffix}").read_text().count("total += ")
            seen.append((tool, n))
            if len(seen) == 5:
                raise KeyboardInterrupt
            if tool == "Turbolight":
                (directory / "image").mkdir()
                (directory / "image/module.ir.json").write_text(json.dumps({"nativeEntries": [0] * (n + 1)}))
            return 100, 2 + n * (n + 1) / 8

        def invoke():
            initial = {"scaling_ms": {tool: {str(n): [] for n in helpers} for tool in build_times.TOOLS}}
            with checkpoint(self.args, Inputs(), {}, initial) as (data, save):
                build_times.scaling(data["scaling_ms"], helpers, 1, save)

        with patch.object(build_times, "compile_app", compile_app):
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            invoke()
            invoke()
        self.assertEqual(seen, [("Turbolight", 1), ("Go", 1), ("scriptc", 1),
                                ("Go", 4), ("scriptc", 4), ("Go", 4), ("scriptc", 4), ("Turbolight", 4)])


class Comparison(unittest.TestCase):
    def test_previous_release_uses_its_own_driver_image_and_runner(self):
        args = Namespace(previous_host=Path("host"), previous_runner=Path("runner"), previous_driver=Path("driver"),
                         private_buffers=False, compare_layout=False)
        versions = dict(previous_host_sha256="unknown", runners=dict(effective_saved=str(args.previous_runner)))
        variants = run.configurations(args, versions)
        self.assertEqual(variants["saved"].driver, args.previous_driver)
        self.assertEqual(variants["saved"].saved_counts, {})
        self.assertEqual(variants["previous"].driver, run.DRIVER)
        for label, runner, image in [("saved", args.previous_runner, "saved"),
                                     ("old-runner", args.previous_runner, "default"),
                                     ("previous", run.RUNNER, "previous")]:
            command = run.command_for(Path("work"), label, [], variants[label])
            self.assertEqual(command, [runner, "--trace", Path("work") / image / "app.tli"])
        versions["runners"]["effective_saved"] = str(run.RUNNER)
        variants = run.configurations(args, versions)
        self.assertEqual(variants["saved"].runner, run.RUNNER)
        self.assertEqual(variants["old-runner"].runner, args.previous_runner)

    def test_shared_path_requires_identical_executable_snapshots_and_icu(self):
        with TemporaryDirectory() as tmp:
            current, saved = [Path(tmp) / name / "tlrun" for name in ("current", "saved")]
            files = ["tlrun", "snapshot_blob.bin", "snapshot_frozen.bin", "icudtl.dat"]
            for runner in (current, saved):
                runner.parent.mkdir()
                for name in files:
                    (runner.parent / name).write_text(name)
                runner.chmod(0o755)
            inputs = Inputs()
            info = inputs.comparison_runner(current, saved, False)
            self.assertTrue(info["identical"])
            self.assertEqual(info["effective_saved"], str(current))
            self.assertEqual(inputs.comparison_runner(current, saved, True)["effective_saved"], str(saved))
            for name in files:
                with self.subTest(name=name):
                    (saved.parent / name).write_text("changed")
                    with self.assertRaisesRegex(SystemExit, "changed during measurement"):
                        inputs.check()
                    info = Inputs().comparison_runner(current, saved, False)
                    self.assertFalse(info["identical"])
                    self.assertEqual(info["effective_saved"], str(saved))
                    (saved.parent / name).write_text(name)

    def test_no_inference_from_single_observations_overlapping_ranges_or_small_deltas(self):
        for sample, baseline, rounds in (([200], [100], 5), ([200] * 4, [100] * 4, 1),
                                         ([200, 201, 100], [100] * 3, 3), ([104] * 3, [100] * 3, 3)):
            self.assertEqual(difference(sample, baseline, rounds)[1], "")
        self.assertEqual(difference([110] * 3, [100] * 3, 3), ("+10.00%", "Review"))
        self.assertEqual(difference([110] * 3, [100] * 3, 3, throughput=True)[1], "")
        self.assertEqual(difference([90] * 3, [100] * 3, 3, throughput=True)[1], "Review")
        self.assertEqual(difference([101], [100], 1, image=True), ("+1.00%", "Larger"))

    def test_diagnostic_counters_and_identical_copy_controls_do_not_trigger_rechecks(self):
        rows = [(name, "saved", metric, [125] * 3, [100] * 3) for name, metric in (
            ("cpu", "Cold CPU ms"), ("faults", "Minor faults"), ("image", "Image bytes"))]
        rows.append(("copy", "old-runner", "Runner peak KiB", [125] * 3, [100] * 3))
        self.assertEqual(assess(rows[-1], 3, dict(identical=True))[1], "Copy")
        args = Namespace(rounds=3, recheck=True)
        report = dict(versions=dict(runners=dict(identical=True)))
        self.assertEqual(recheck_targets(args, report, rows), set())
        report["versions"]["runners"]["identical"] = False
        with redirect_stdout(StringIO()):
            self.assertEqual(recheck_targets(args, report, rows), {"copy"})

    def test_runtime_comparison_metrics_and_ranges(self):
        def engine(steady, size):
            return dict(image_bytes=size, build_ms=size, compiler_peak_kib=10,
                        samples=[dict(steady_ms=x, first_ms=1, startup_ms=1, load_us=2, peak_kib=3, minor_faults=4)
                                 for x in steady])

        fixtures = {"trees": dict(engines=dict(default=engine([2, 3, 4], 101), saved=engine([1] * 3, 100)))}
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "bench.json"
            write_report(path, "test", 3, runtime_rows(fixtures), single_build=True)
            text = path.with_suffix(".md").read_text()
        self.assertIn("single observations", text)
        self.assertIn("3 [2–4] | +200.00% | Review", text)
        self.assertIn("Calls/s", text)
        self.assertIn("Image bytes | 100 | 101 | +1.00% | Larger", text)
        self.assertIn("Build ms | 100 | 101 | +1.00% |  |", text)
        self.assertIn("Runner peak KiB", text)


if __name__ == "__main__":
    unittest.main()
