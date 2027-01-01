"""Check verification plans and failure handling without building V8."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import shlex
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import verify
import verification_state as state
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

    def test_full_discovers_every_suite_and_covers_each_shard_once(self):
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
        self.assertEqual(plan[-1 - verify.SHARDS], ["bash", "compiler/verify_native_artifact.sh"])
        self.assertEqual(plan[-verify.SHARDS:], [[str(NODE), "compiler/check-differential.mjs",
                          "--shard", f"{i}/{verify.SHARDS}"] for i in range(1, verify.SHARDS + 1)])
        self.assertEqual(plan, preview("full", "--resume", "-j", "3"))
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
              patch("verify.subprocess.run") as run, patch.dict(os.environ, TURBOLIGHT_EXPLAIN="1")):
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


class Resume(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = root = Path(directory.name)
        out = root / "out"
        for name in ("node", "bun", "v8-pin.json", "patches/v8.patch", "scripts/verify.py",
                     "scripts/verification_state.py", "scripts/file_state.py", "scripts/run_image.sh",
                     "compiler/compile.ts", "compiler/diagnostic-schema.json", "compiler/test-support.mjs",
                     "compiler/node_modules/typescript/lib/tsc", "compiler/a.test.mjs", "compiler/b.test.mjs",
                     "compiler/differential.test.mjs", "compiler/differential/runner.mjs",
                     "compiler/check-differential.mjs", "benchmarks/trees/fixture.ts",
                     "benchmarks/optimization/run.py", "out/d8", "out/icudtl.dat", "out/snapshot_blob.bin",
                     "out/runtime/tlrun.map", "out/runtime/tlrun.rsp", "out/runtime/tlcompile.rsp",
                     "out/runtime/tlcompile", "out/runtime/dist/tlrun",
                     *("out/runtime/" + prefix + n for prefix in ("", "dist/") for n in state.RUNTIME_DATA)):
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
            path.chmod(0o755)
        for context in (patch.multiple(state, ROOT=root, OUT=out, NODE=root / "node", BUN=root / "bun"),
                        patch.multiple(verify, ROOT=root, NODE=root / "node", BUN=root / "bun"),
                        patch.dict(os.environ, {}, clear=True), redirect_stdout(StringIO())):
            context.__enter__()
            self.addCleanup(context.__exit__, None, None, None)
        self.output = root / "build-verification"
        self.saved = self.output / "correctness.json"

    def plan(self, resume=True, action=None, level="full"):
        commands = []

        def execute(command):
            commands.append(list(map(str, command)))
            if action:
                action(command)
        verify.verify(verify.parse([level, *(["--resume"] if resume else [])]), execute)
        self.commands = commands
        self.suites = [Path(name).name for cmd in commands if "--test" in cmd for name in cmd[3:]]
        self.shards = [cmd[-1] for cmd in commands if "--shard" in cmd]

    def test_reuse_only_expensive_matching_inputs_and_keep_release_checks(self):
        self.plan(False)
        self.assertEqual(len(self.suites), 3)
        self.assertEqual(len(self.shards), verify.SHARDS)
        self.plan(level="release")
        self.assertFalse(self.suites or self.shards)
        self.assertEqual(len([c for c in self.commands if "benchmark" in c]), 3)
        self.assertEqual(len([c for c in self.commands if "unittest" in c]), 2)
        for step in ("scripts/build.py", "scripts/profile_runtime.py", "scripts/export_v8_patch.sh",
                     "compiler/node_modules/typescript/bin/tsc", "compiler/verify_native_artifact.sh"):
            self.assertTrue(any(step in c for c in self.commands))
        (self.root / "benchmarks/optimization/run.py").write_text("new")
        self.plan()
        self.assertFalse(self.suites or self.shards)
        (self.root / "compiler/a.test.mjs").write_text("new")
        self.plan()
        self.assertEqual(self.suites, ["a.test.mjs"])
        self.assertFalse(self.shards)
        (self.root / "compiler/added.test.mjs").touch()
        self.plan()
        self.assertEqual(self.suites, ["added.test.mjs"])
        for name in ("bun", "compiler/differential/runner.mjs"):
            (self.root / name).write_text("new")
            self.plan()
            self.assertEqual(self.suites, ["differential.test.mjs"])
            self.assertEqual(len(self.shards), verify.SHARDS)
        (self.root / "out/runtime/tlrun.map").write_text("new")
        self.plan()
        self.assertEqual(len(self.suites), 4)
        self.assertFalse(self.shards)
        for name in ("node", "compiler/compile.ts", "compiler/diagnostic-schema.json", "compiler/new.ts",
                     "compiler/node_modules/typescript/lib/tsc", "benchmarks/trees/fixture.ts",
                     "out/runtime/tlcompile", "out/runtime/dist/tlrun", "out/runtime/dist/snapshot_frozen.bin",
                     "out/runtime/icudtl.dat", "scripts/run_image.sh", "patches/v8.patch"):
            with self.subTest(name=name):
                (self.root / name).write_text("new")
                self.plan()
                self.assertEqual(len(self.suites), 4)
                self.assertEqual(len(self.shards), verify.SHARDS)

    def test_failure_interruption_fresh_and_override(self):
        self.plan()
        with patch.dict(os.environ, TURBOLIGHT_COMPILE_HOST="/other"):
            self.plan()
            self.assertEqual(len(self.suites), 3)
            self.assertEqual(len(self.shards), verify.SHARDS)

        def fail(command):
            if "--test" in command:
                raise SystemExit(9)

        with self.assertRaises(SystemExit):
            self.plan(False, fail)
        self.assertEqual(json.loads(self.saved.read_text())["passed"], {})

        def interrupt(command):
            if "--shard" in command and command[-1].startswith("2/"):
                raise KeyboardInterrupt()

        with self.assertRaises(KeyboardInterrupt):
            self.plan(action=interrupt)
        self.plan()
        self.assertFalse(self.suites)
        self.assertEqual(self.shards, [f"{i}/{verify.SHARDS}" for i in range(2, verify.SHARDS + 1)])

    def test_changed_inputs_and_invalid_state(self):
        def edit(command):
            if "--test" in command:
                (self.root / "compiler/node_modules/typescript/lib/tsc").write_text("changed")

        with self.assertRaisesRegex(SystemExit, "Verification input changed"):
            self.plan(action=edit)
        self.assertFalse(self.saved.exists())
        with state.results(self.output, False, verify.parse(["full"]).files):
            with self.assertRaisesRegex(SystemExit, "Another verification"):
                self.plan()
        self.plan()
        data = json.loads(self.saved.read_text())
        data["passed"]["compiler/a.test.mjs"] = "changed"
        self.saved.write_text(json.dumps(data))
        with self.assertRaisesRegex(SystemExit, "Invalid verification state"):
            self.plan()


if __name__ == "__main__":
    unittest.main()
