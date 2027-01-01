"""Check the measurements that distinguish repeated binding from image loading."""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from scaling import check_work, diagnostics, event_counts, fixture, summarize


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
        report = dict(version=1, events=[
            dict(kind="decoded-module"), dict(kind="bound-function"), dict(kind="bound-function"),
            dict(kind="binding", caller=0, operand=-1, root=0),
            dict(kind="binding", caller=0, operand=-1, root=1),
            dict(kind="binding", caller=1, operand=-1, root=0),
            dict(kind="binding", caller=1, operand=-2, root=0),
        ])
        self.assertEqual(event_counts(report),
                         dict(bindings=4, distinct_loads=3, decoded_modules=1, bound_functions=2))
        with self.assertRaises(ValueError):
            event_counts({**report, "version": 2})

    def test_build_load_and_peak_statistics(self):
        def build(mode, ms, loads):
            return dict(mode=mode, build_ms=ms, compiler_peak_kib=80000,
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
        self.assertEqual(stats["compiler_peak_kib"]["median"], 80000)
        self.assertEqual(stats["runner_peak_kib"]["median"], 14000)


if __name__ == "__main__":
    unittest.main()
