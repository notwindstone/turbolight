"""Check the measurements that distinguish repeated binding from image loading."""
import json
import unittest
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory

from scaling import check_work, diagnostics, event_counts, fixture, layout_readers, summarize, work_counts


class Scaling(unittest.TestCase):
    def test_repeated_work_is_visible_only_in_the_baseline(self):
        series = dict(shape="chain", size=5, native_exports=5, variant="previous")
        counters = dict(bindings=10, distinct_loads=4, decoded_modules=None, bound_functions=None)
        check_work(series, counters)
        series["variant"] = "current"
        counters.update(bindings=4, decoded_modules=5, bound_functions=10)
        check_work(series, counters)
        for key in counters:
            with self.assertRaises(ValueError):
                check_work(series, {**counters, key: counters[key] + 1})

    def test_layout_probe_requires_both_offsets_at_every_reader(self):
        with TemporaryDirectory() as directory:
            for n in (0, 2):
                _, _, _, total = fixture(Path(directory), "layouts", n, 1)
                self.assertEqual(total, n + 1)
                self.assertEqual((Path(directory) / "fixture.ts").read_text().count("return p.x;"), n)
        series = dict(variant="current", shape="layouts", size=2, native_exports=3)
        load = dict(kind="load", key="x", prediction="Double", receiverShape="y,x;x,y")
        ir = dict(functions=[dict(sites=[load, load]), dict(sites=[load]), dict(sites=[])])
        counters = dict(decoded_modules=1, bound_functions=4, layout_readers=layout_readers(ir))
        check_work(series, counters)
        ir["functions"][1]["sites"] = [{**load, "receiverShape": "x,y"}]
        with self.assertRaisesRegex(ValueError, "both field orders"):
            check_work(series, dict(counters, layout_readers=layout_readers(ir)))

    def test_updates_grow_only_the_entry(self):
        with TemporaryDirectory() as directory:
            for n in (0, 128, 1999):
                names, _, expected, count = fixture(Path(directory), "updates", n, 1)
                self.assertEqual((names, count, expected), ("run", 1, 2 + n * 0.25))
                self.assertEqual((Path(directory) / "fixture.ts").read_text().count("total += delta;"), n)

    def test_callback_probe_requests_indirect_target_explicitly(self):
        with TemporaryDirectory() as directory:
            for n in (0, 1, 8):
                names, _, _, total = fixture(Path(directory), "callbacks", n, 1)
                self.assertEqual(names, "run,f")
                self.assertEqual(total, n + 2)

    def test_callback_index_is_built_once_for_all_wrappers(self):
        series = dict(variant="current", shape="callbacks", size=8, native_exports=10)
        counters = dict(decoded_modules=1, bound_functions=11, indexed_slots=[10],
                        bindings=17, distinct_loads=9)
        check_work(series, counters)
        for scans in ([], [10, 10], [9]):
            with self.assertRaises(ValueError):
                check_work(series, {**counters, "indexed_slots": scans})

    def test_binding_identity_and_older_hosts(self):
        trace = """[turbolight] root=0 binding=0:-1 declaration=1:0 extent=8-42 predictions=1
[turbolight] root=0 binding=1:-1 declaration=2:0 extent=8-42 predictions=1
[turbolight] root=1 binding=1:-1 declaration=2:0 extent=8-42 predictions=1
"""
        self.assertEqual(diagnostics(trace), dict(bindings=3, distinct_loads=2,
                                                 decoded_modules=None, bound_functions=None))
        trace += "[turbolight] decoded-module=0\n[turbolight] bound-function=1\n" * 2
        self.assertEqual(diagnostics(trace), dict(bindings=3, distinct_loads=2,
                                                 decoded_modules=2, bound_functions=2))

    def test_structured_bindings_identify_the_load_by_caller_and_operand(self):
        def binding(caller, operand, root):
            return dict(kind="binding", caller=caller, operand=operand, root=root,
                        module=1, slot=0, start=8, end=42, predictions=1)

        report = dict(version=1, events=[
            dict(kind="decoded-module", module=0), dict(kind="bound-function", script=1, id=2),
            dict(kind="bound-function", script=1, id=3),
            binding(0, -1, 0), binding(0, -1, 1), binding(1, -1, 0), binding(1, -2, 0),
        ])
        self.assertEqual(event_counts(report),
                         dict(bindings=4, distinct_loads=3, decoded_modules=1, bound_functions=2))
        with self.assertRaises(ValueError):
            event_counts({**report, "version": 2})

    def test_saved_host_reports_local_counters_only_when_available(self):
        series = dict(variant="previous", shape="callbacks")
        with TemporaryDirectory() as temp, patch("scaling.execute") as run:
            directory = Path(temp)
            (directory / "diagnostic").mkdir()
            event = dict(kind="binding", root=0, caller=0, operand=1, module=0,
                         slot=1, start=20, end=30, predictions=1)
            report = directory / "diagnostic/diagnostics.json"
            report.write_text(json.dumps(dict(version=1, events=[event])))
            self.assertEqual(work_counts([], directory, series)["bindings"], 1)
            report.write_text(json.dumps(dict(version=1, events=[{}])))
            with self.assertRaises(ValueError):
                work_counts([], directory, series)
            for reason in ("Unknown option '--diagnostics'", "Compiler host did not emit requested diagnostics"):
                run.side_effect = [RuntimeError(reason), SimpleNamespace(stderr="")]
                counts = work_counts([], directory, series)
                self.assertIsNone(counts["bindings"])
                self.assertIsNone(counts["distinct_loads"])
                run.side_effect = RuntimeError(reason)
                with self.assertRaises(RuntimeError):
                    work_counts([], directory, dict(series, variant="current"))
            run.side_effect = RuntimeError("compilation failed")
            with self.assertRaisesRegex(RuntimeError, "compilation failed"):
                work_counts([], directory, series)

    def test_unknown_or_malformed_events_cannot_disappear_from_counts(self):
        for event in [None, dict(kind="unknown"), dict(kind="decoded-module"),
                      dict(kind="decoded-module", module=0, extra=1),
                      *(dict(kind="decoded-module", module=value) for value in [-1, 2**53, True, "1"])]:
            with self.subTest(event=event), self.assertRaises(ValueError):
                event_counts(dict(version=1, events=[event]))

    def test_build_load_and_peak_statistics(self):
        def build(mode, ms, loads):
            return dict(mode=mode, build_ms=ms, compiler_cpu_ms=ms * 2, compiler_peak_kib=80000,
                        runner_minor_faults=[800, 900],
                        load_us=loads, runner_peak_kib=[12000, 16000], image_bytes=1000)

        rows = [build("cold", 90, [400, 250]), build("warm", 50, [100, 1000])]
        zero = dict(size=0, builds=rows)
        zero["stats"] = summarize(zero, None)
        self.assertEqual(zero["stats"]["load_us"], dict(min=100, max=1000, median=325))
        stats = summarize(dict(size=16, builds=rows + [
            build("cold", 122, [700, 800]), build("warm", 114, [600, 900])]), zero)
        self.assertEqual(stats["cold_ms"], dict(min=90, max=122, median=106,
                                                per_unit=106 / 16, marginal=1))
        self.assertEqual(stats["warm_ms"]["marginal"], 2)
        self.assertEqual(stats["cold_cpu_ms"]["median"], 212)
        self.assertEqual(stats["runner_minor_faults"]["median"], 850)
        self.assertEqual(stats["compiler_peak_kib"]["median"], 80000)
        self.assertEqual(stats["runner_peak_kib"]["median"], 14000)


if __name__ == "__main__":
    unittest.main()
