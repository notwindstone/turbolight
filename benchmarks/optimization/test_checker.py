from argparse import Namespace
from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
from subprocess import CompletedProcess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from checker import CASES, OPTIONS, check, fixture, main, probe
from measurements import Inputs, checkpoint


class Checker(unittest.TestCase):
    def test_control_shapes(self):
        self.assertTrue(OPTIONS["strict"])
        for case in CASES:
            source = fixture(case, 3)
            self.assertEqual(source.count("f(y)"), 3)
            self.assertEqual(source.count("x +="), 0 if case in ("read", "expanded") else 3)
        self.assertIn("x = x + f(y);", fixture("expanded", 1))
        self.assertIn("let x = start;", fixture("local", 1))
        self.assertIn("if (x === undefined) return 0;", fixture("narrowed", 1))

    def test_diagnostics_and_exit_status_must_agree(self):
        with TemporaryDirectory() as temp, patch("checker.subprocess.run") as run:
            def invoke(status, codes, negative=False, timing="Check time:  0.327s\n"):
                output = "".join(f"input.ts(3,1): error TS{code}: problem\n" for code in codes)
                run.return_value = CompletedProcess([], status, output + timing)
                return check("tsc", Path(temp), "", negative=negative)

            self.assertEqual(invoke(0, []), dict(ms=327, outcome="accepted"))
            self.assertEqual(invoke(2, [2563])["outcome"], "TS2563")
            self.assertEqual(invoke(2, [2322], True)["outcome"], "TS2322")
            for args in [(0, [2563]), (2, []), (-9, [2563]), (2, [2322]), (2, [2563, 2322]),
                         (0, [], True), (2, [2563], True), (0, [], False, "")]:
                with self.subTest(args=args), self.assertRaises(ValueError):
                    invoke(*args)

    def test_resume_rechecks_strictness_and_keeps_rejections_visible(self):
        with TemporaryDirectory() as temp, redirect_stdout(StringIO()), patch("checker.check") as run:
            directory = Path(temp)
            args = Namespace(json=directory / "flow.json", resume=True, rounds=1,
                             statements=[2000], cases=["compound", "expanded"], tsc="tsc")

            def invoke():
                versions = dict(typescript="Version 7")
                with checkpoint(args, Inputs(), versions, dict(samples=[], versions=versions)) as (data, save):
                    probe(args, data, save, directory)

            run.side_effect = [None, dict(ms=1000, outcome="TS2563"), KeyboardInterrupt,
                               None, dict(ms=200, outcome="accepted")]
            with self.assertRaises(KeyboardInterrupt):
                invoke()
            invoke()
            self.assertTrue(run.call_args_list[3].kwargs["negative"])
            self.assertEqual(run.call_args.args[-1], fixture("expanded", 2000))
            args.json.with_suffix(".md").unlink()
            invoke()
            self.assertEqual(run.call_count, 5)
            self.assertIn("| 2000 | compound | TS2563 | 1,000 |", args.json.with_suffix(".md").read_text())

    def test_switching_the_experimental_checker_invalidates_saved_samples(self):
        with (TemporaryDirectory() as temp, redirect_stdout(StringIO()),
              patch("checker.subprocess.check_output", return_value="Version 7"),
              patch("checker.check", return_value=dict(ms=10, outcome="accepted")) as run):
            path = Path(temp) / "probe.json"
            args = ["checker.py", "--tsc", sys.executable, "--json", str(path), "--resume",
                    "--cases", "compound", "--statements", "512", "--rounds", "1"]
            with patch.object(sys, "argv", args), patch.dict(os.environ, COLLAPSE="0"):
                main()
                main()
                self.assertEqual(run.call_count, 2)  # Strictness control and one sample.
                os.environ["COLLAPSE"] = "1"
                with self.assertRaisesRegex(SystemExit, "changed versions"):
                    main()
                self.assertEqual(run.call_count, 2)


if __name__ == "__main__":
    unittest.main()
