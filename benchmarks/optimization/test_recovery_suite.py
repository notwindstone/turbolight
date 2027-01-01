"""The two profiles form a single durable recovery comparison."""
from argparse import Namespace
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from recovery_suite import run_pairs, summarize


class RecoverySuite(unittest.TestCase):
    def test_resume_after_profile_pair(self):
        initial = dict(node="node", bun="bun", hostSha256="h", runnerSha256="r", rounds=1)
        results = dict(initial, probes={})
        args = Namespace(probes=["first", "second"], rounds=1)
        probes = []

        def measure(*command):
            name = command[command.index("--probe") + 1]
            probes.append(name)
            if len(probes) == 2:
                raise KeyboardInterrupt
            sample = dict(hitsNs=1, sustainedNs=2, isolatedMissNs=3, firstAfterBurstNs=4,
                          loadUs=5, peakKiB=6)
            rows = {name + s: {"samples": [sample]} for s in ("-default", "-compat")}
            command[-1].write_text(json.dumps(dict(initial, probes=rows)))
            return Namespace(stdout="")

        save = Mock()
        with patch("recovery_suite.execute", measure):
            with self.assertRaises(KeyboardInterrupt):
                run_pairs(args, results, save)
            save.assert_called_once()
            run_pairs(args, results, save)
            self.assertEqual(probes, ["first", "second", "second"])
            self.assertEqual(save.call_count, 2)
            del results["probes"]["second-compat"]
            with self.assertRaises(SystemExit):
                run_pairs(args, results, save)
        with TemporaryDirectory() as temp:
            output = Path(temp) / "report.json"
            summarize(output, results)
            self.assertIn("| first-compat | 1 | 3 | 2 | 4 | 5 | 6 |", output.with_suffix(".md").read_text())
