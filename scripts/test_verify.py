"""Check verification plans and failure handling without building V8."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
import shlex
import sys
import unittest
from unittest.mock import patch

import verify
from tool_paths import NODE, ROOT


def preview(*args):
    output = StringIO()
    with redirect_stdout(output), patch("verify.subprocess.run") as run, patch("checkpoint.resolve") as resolve:
        verify.main([*args, "--dry-run"])
        run.assert_not_called()
        resolve.assert_not_called()
    return [shlex.split(line)[1:] for line in output.getvalue().splitlines()]


class Verification(unittest.TestCase):
    def test_quick_default_and_focus(self):
        build, tests, inline, separate = preview()
        self.assertEqual(build[1:], ["scripts/build.py", "-j", "2", "tlcompile", "tlrun"])
        self.assertEqual(tests[:2], [str(NODE), "--test"])
        self.assertIn("compiler/runtime.test.mjs", tests)
        self.assertIn("compiler/recovery.test.mjs", tests)
        for command, name in [(inline, "inventory-ledger"), (separate, "inventory-ledger-no-inline")]:
            self.assertEqual(command, [str(NODE), "compiler/check-differential.mjs", "--case", name])
        self.assertEqual(preview("--case", "inventory-ledger"), [build, inline])
        self.assertEqual(preview("--test", "invocation", "--test", "compiler/loops.test.mjs"), [
            build, [str(NODE), "--test", "--test-concurrency=2",
                    "compiler/invocation.test.mjs", "compiler/loops.test.mjs"],
        ])

    def test_full_discovers_every_suite_and_runs_differential_once(self):
        plan = preview("full", "-j", "3")
        self.assertEqual(plan[0][2:], ["-j", "3", "tlcompile", "tlrun", "tlrun-plain"])
        self.assertEqual(plan[1][1:], ["scripts/profile_runtime.py"])
        self.assertIn(["bash", "scripts/export_v8_patch.sh", "--check"], plan)
        for directory in ("scripts", "benchmarks/optimization"):
            self.assertIn([sys.executable, "-m", "unittest", "discover", "-s", directory], plan)
        self.assertIn([str(NODE), "compiler/node_modules/typescript/bin/tsc", "-p", "compiler", "--noEmit"], plan)
        tests = [c for c in plan if "--test" in c]
        suites = sorted(str(p.relative_to(ROOT)) for p in (ROOT / "compiler").glob("*.test.mjs"))
        self.assertEqual(tests, [[str(NODE), "--test", "--test-concurrency=3", *suites]])
        self.assertEqual(plan[-2], ["bash", "compiler/verify_native_artifact.sh"])
        self.assertEqual(plan[-1], [str(NODE), "compiler/check-differential.mjs"])
        self.assertFalse(any("--case" in c or "benchmark" in c for c in plan))

    def test_release_appends_three_comparisons_and_keeps_smoke_results_separate(self):
        full = preview("full")
        for smoke in ([], ["--smoke"]):
            plan = preview("release", "--against", "saved", "--output", "my results", "--resume", *smoke)
            self.assertEqual(plan[:-3], full)
            for suite, command in zip(("runtime", "scaling", "builds"), plan[-3:]):
                self.assertEqual(command[:3], ["./tl", "benchmark", suite])
                if suite == "builds":
                    self.assertNotIn("--against", command)
                else:
                    self.assertEqual(command[command.index("--against") + 1], "saved")
                directory = "my results/smoke" if smoke else "my results"
                self.assertEqual(command[-3:], ["--json", f"{directory}/{suite}.json", "--resume"])
                if smoke:
                    self.assertEqual(command[command.index("--rounds") + 1], "1")
                else:
                    self.assertNotIn("--rounds", command)

    def test_release_pins_the_checkpoint_and_stops_on_first_failure(self):
        with (redirect_stdout(StringIO()), patch("verify.NODE", Path(sys.executable)),
              patch("verify.BUN", Path(sys.executable)), patch("checkpoint.resolve") as resolve,
              patch("verify.subprocess.run") as run):
            resolve.return_value = Path("build-checkpoints/fixed")
            run.return_value.returncode = 0
            verify.main(["release"])
            resolve.assert_called_once_with("previous")
            for call in run.call_args_list[-3:-1]:
                self.assertIn("fixed", call.args[0])
                self.assertEqual(call.kwargs["cwd"], ROOT)
            run.reset_mock()
            run.return_value.returncode = 9
            with self.assertRaises(SystemExit) as error:
                verify.main(["full"])
            self.assertEqual(error.exception.code, 9)
            self.assertEqual(run.call_count, 1)

    def test_reject_unknown_suites_and_partial_full_runs(self):
        for args in (["--test", "missing"], ["full", "--case", "arithmetic-3"],
                     ["release", "--test", "loops"], ["quick", "--resume"], ["full", "--smoke"],
                     ["--jobs", "0"]):
            with self.subTest(args=args), redirect_stderr(StringIO()), self.assertRaises(SystemExit) as error:
                preview(*args)
            self.assertEqual(error.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
