"""Validate the controlled caller experiment and the profile's measurement boundaries."""
from argparse import Namespace
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from measurements import Inputs, checkpoint
from profile_build import BUILD_PHASES, FRONTEND_PHASES, checked_diagnostics, fixture, profile


def report():
    return dict(version=1, modules=1, elapsedMs=120, events=[],
                phases={name: dict(ms=3, calls=1, items=8) for name in BUILD_PHASES + FRONTEND_PHASES},
                native=dict(bodies=6, bindMs=1, optimizeMs=2, serializeMs=3),
                typescript=dict(requestCount=12, roundTripMs=100, serverTimeMs=90, transportOverheadMs=10))


class ProfileBuild(unittest.TestCase):
    def test_fixed_declarations_and_equal_length_targets(self):
        same, names, repeated = fixture("same", 3, 4)
        different, selected, distinct = fixture("distinct", 3, 4)
        self.assertEqual(names, ["run", "f0001", "f0002", "f0003", "f0004"])
        self.assertEqual(names, selected)
        self.assertEqual(same.split("export function run")[0], different.split("export function run")[0])
        self.assertEqual(len(same), len(different))
        self.assertEqual(same.count("f0001(delta)"), 3)
        self.assertEqual([different.count(f"{name}(delta)") for name in names[1:]], [1, 1, 1, 0])
        self.assertEqual((repeated, distinct), (2.75, 3.5))

    def test_incomplete_or_inlined_profiles_are_rejected(self):
        self.assertEqual(checked_diagnostics(report(), 4)["native"]["bodies"], 6)
        inline = dict(kind="inline", root=0, owner=1, module=0, id=2)
        for key, value in (("modules", 2), ("events", [inline]), ("version", 0)):
            with self.assertRaises(ValueError):
                checked_diagnostics({**report(), key: value}, 4)
        with self.assertRaises(ValueError):
            checked_diagnostics(report(), 5)
        missing = report()
        missing["phases"]["types"]["calls"] = 0
        with self.assertRaises(ValueError):
            checked_diagnostics(missing, 4)
        missing = report()
        missing["typescript"]["serverTimeMs"] = 0
        with self.assertRaises(ValueError):
            checked_diagnostics(missing, 4)

    def test_sample_rotation_and_regenerated_summary(self):
        order = []

        def sample(shape, calls, fixed, directory):
            order.append((shape, calls))
            if len(order) == 2:
                raise KeyboardInterrupt
            return dict(total_ms=130, outside_hosts_ms=124, js_sha256="abc", image_bytes=1000,
                        **checked_diagnostics(report(), fixed))

        def invoke():
            initial = dict(fixed_helpers=4, samples=[])
            with checkpoint(args, Inputs(), {}, initial) as (data, save):
                profile(args, data, save)

        with (TemporaryDirectory() as temp, redirect_stdout(StringIO()),
              patch("profile_build.measure", sample)):
            args = Namespace(json=Path(temp) / "profile.json", resume=True, rounds=2, helpers=[4])
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            invoke()
            args.json.with_suffix(".md").unlink()
            invoke()
            summary = args.json.with_suffix(".md").read_text()
        self.assertEqual(order, [("same", 4), ("distinct", 4), ("distinct", 4), ("distinct", 4), ("same", 4)])
        self.assertIn("Server ms", summary)
        self.assertIn("90 [90–90]", summary)
        self.assertIn("Type items", summary)
        self.assertIn("130 [130–130]", summary)


if __name__ == "__main__":
    unittest.main()
