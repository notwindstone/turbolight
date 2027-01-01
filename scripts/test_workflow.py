import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from tool_paths import NODE, ROOT
from workflow import BENCH, command


class Workflow(unittest.TestCase):
    def test_pass_through(self):
        args = ["--diagnostics", "a b.ts", "make", "run", '["$HOME"]', "out"]
        self.assertEqual(command(["compile", *args]), [NODE, ROOT / "compiler/compile.mjs", *args])
        self.assertEqual(command(["patch"]), [ROOT / "scripts/export_v8_patch.sh", "--review"])
        self.assertEqual(command(["patch", "--check"]), [ROOT / "scripts/export_v8_patch.sh", "--check"])
        self.assertEqual(command(["diff", "base"])[1:], [ROOT / "scripts/checkpoint.py", "--diff", "base"])
        self.assertEqual(command(["verify", "release", "--smoke"])[1:],
                         [ROOT / "scripts/verify.py", "release", "--smoke"])

    def test_pair_matching_binaries(self):
        root = Path("/tmp/checkpoint path")
        with patch("checkpoint.resolve", return_value=root) as resolve:
            for prefix in (["benchmark"], ["benchmark", "scaling"]):
                cmd = command([*prefix, "--against", "previous", "--resume"])
                self.assertIn("--resume", cmd)
                self.assertEqual(cmd[cmd.index("--previous-host") + 1], root / "tlcompile")
                self.assertEqual(cmd[cmd.index("--previous-driver") + 1], root / "compiler/compile.mjs")
                self.assertEqual(cmd[cmd.index("--previous-runner") + 1], root / "dist/tlrun")
                self.assertEqual(cmd.count("--json"), 1)
            self.assertEqual(resolve.call_count, 2)
            resolve.assert_called_with("previous")

    def test_custom_output_and_profiles(self):
        args = ["--json=data.json", "--helpers", "1,4"]
        self.assertEqual(command(["profile", *args])[1:], [BENCH / "profile_build.py", *args])
        self.assertEqual(command(["benchmark", "checker", *args])[1:], [BENCH / "checker.py", *args])
        self.assertEqual(command(["benchmark", "builds", *args])[1:], [BENCH / "build_times.py", *args])
        self.assertEqual(command(["benchmark", "recovery", "--resume"])[1:3],
                         [BENCH / "recovery_suite.py", "--resume"])

    def test_invalid_combinations(self):
        for args in (["unknown"], ["builds", "--against", "x"], ["recovery", "--against", "previous"],
                     ["runtime", "--against", "a", "--previous-host=x"],
                     ["scaling", "--against", "x", "--against", "y"]):
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                command(["benchmark", *args])
