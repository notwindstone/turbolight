"""Integration tests for the incremental build and exported V8 patch."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from build_runtime import templates
from tool_paths import NINJA


class V8Patch(unittest.TestCase):
    def test_round_trip(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            script = root / "scripts/export_v8_patch.sh"
            script.parent.mkdir()
            shutil.copy(Path(__file__).with_name(script.name), script)
            (root / "patches").mkdir()
            checkout = root / "v8"
            src = checkout / "src/compiler"
            src.mkdir(parents=True)

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=checkout, text=True).strip()

            def export(*args, fails=False):
                result = subprocess.run(["bash", script, *args], cwd=root, text=True,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                self.assertEqual(result.returncode == 0, not fails, result.stdout)
                return result.stdout

            git("init", "-q")
            (checkout / "BUILD.gn").touch()
            outside = checkout / "DEPS"
            outside.touch()
            source = src / "existing.cc"
            source.write_text("original\n")
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "pin")
            pin = git("rev-parse", "HEAD")
            (root / "v8-pin.json").write_text(json.dumps({"commit": pin}))
            git("config", "diff.noprefix", "true")
            git("config", "color.ui", "always")
            source.write_text("staged\n")
            git("add", ".")
            source.write_text("built\n")
            (src / "turbolight-test.cc").write_text("new\n")
            (src / "turbolight-test.h").write_text("header\n")
            self.assertIn(pin, export())
            self.assertIn(pin, export("--check"))
            patch = root / "patches/v8.patch"
            saved = patch.read_bytes()
            source.write_text("changed again\n")
            self.assertIn("./tl patch", export("--check", fails=True))
            self.assertEqual(patch.read_bytes(), saved)
            self.assertIn("changed again", export("--review"))
            self.assertIn(pin, export("--check"))
            stamp = patch.stat().st_mtime_ns
            self.assertIn("No V8 edits", export("--review"))
            self.assertEqual(patch.stat().st_mtime_ns, stamp)
            source.write_text("built\n")
            export("--review")
            self.assertEqual(patch.read_bytes(), saved)
            # Simulate a partial export that applies cleanly. Never publish it.
            original = script.read_text()
            script.write_text(original.replace('write_patch >', 'true >'))
            source.write_text("edit\n")
            export("--review", fails=True)
            self.assertEqual(patch.read_bytes(), saved)
            script.write_text(original)
            source.write_text("built\n")
            (src / "uncovered.cc").touch()
            for args in [(), ("--check",), ("--review",)]:
                self.assertIn("uncovered.cc", export(*args, fails=True))
            (src / "uncovered.cc").unlink()
            outside.write_text("edited\n")
            (checkout / "new file").touch()
            for args in [(), ("--check",), ("--review",)]:
                message = export(*args, fails=True)
                self.assertIn("DEPS", message)
                self.assertIn("new file", message)
            self.assertIn("DEPS", export("--snapshot"))
            self.assertIn("new file", export("--diff", patch))
            self.assertEqual(patch.read_bytes(), saved)
            self.assertEqual(git("show", ":src/compiler/existing.cc"), "staged")


class IncrementalBuild(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root / "v8/out/x64.release"
        (self.out / "obj").mkdir(parents=True)
        self.scripts = self.root / "scripts"
        self.scripts.mkdir()
        for name in ("build.py", "build_runtime.py", "build_d8.sh", "tool_paths.py"):
            shutil.copy(Path(__file__).with_name(name), self.scripts)
        self.ninja = self.root / "v8/third_party/ninja/ninja"
        self.ninja.parent.mkdir(parents=True)
        self.ninja.symlink_to(NINJA)
        # A PATH lookup, even for command extraction, must fail the test.
        decoy = self.root / "ninja"
        decoy.write_text("#!/bin/sh\nexit 95\n")
        decoy.chmod(0o755)
        self.env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}")
        sources = self.root / "runtime"
        sources.mkdir()
        for name in ("main.cc", "disabled.cc", "tlrun.order", "freeze-intrinsics.js"):
            (sources / name).touch()
        (self.root / "v8/src/compiler").mkdir(parents=True)
        (self.root / "v8/src/compiler/turbofan-disabled.cc").touch()
        self.header = self.out / "loop.h"
        self.header.touch()
        (self.out / "pipeline.cc").write_text('#include "loop.h"\n')
        (self.out / "empty.cc").touch()
        for name in ("icudtl.dat", "libtest.rlib", "ordered.stamp"):
            (self.out / name).touch()
        # Real depfiles, cheap stand-ins for the linker and snapshot generator.
        rules = [
            "rule cxx",
            "  command = c++ -MMD -MF $out.d -c $in -o $out",
            "  depfile = $out.d",
            "  deps = gcc",
            "rule link",
            """  command = sh -c 'touch "$$0"' ./$out""",
            "rule snapshot",
            """  command = sh -c 'touch "$$0"; if test "$$1" = --embedded_src; then touch "$$2"; fi' snapshot_blob.bin --embedded_src gen/embedded.S ./mksnapshot""",
            "build gen/embedded.S snapshot_blob.bin: snapshot mksnapshot",
        ]
        for obj in templates:
            if obj.endswith(".o"):
                source = "pipeline.cc" if obj.endswith("/pipeline.o") else "empty.cc"
                rules.append(f"build {obj}: cxx {source}")
        for target, inputs in [("d8", "obj/v8_compiler/pipeline.o obj/d8/d8.o | libtest.rlib || ordered.stamp"),
                               ("mksnapshot", "obj/v8_initializers/code-stub-assembler.o")]:
            (self.out / f"obj/{target}.ninja").write_text(f"build ./{target}: link {inputs}\n")
            rules.append(f"subninja obj/{target}.ninja")
        (self.out / "build.ninja").write_text("\n".join(rules) + "\n")

    def build(self, *args, script="build.py", fails=False):
        program = self.scripts / script
        command = [sys.executable, program] if script.endswith(".py") else [program]
        result = subprocess.run([*command, *args], cwd=self.root, env=self.env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode == 0, not fails, result.stdout)
        return result.stdout

    def test_incremental(self):
        self.build()
        manifest = self.out / "runtime/build.ninja"
        timestamp = manifest.stat().st_mtime_ns
        self.assertEqual(self.build().count("no work to do"), 2)
        self.assertEqual(manifest.stat().st_mtime_ns, timestamp)
        self.header.write_text("// changed\n")
        plan = self.build("-n", "--explain")
        self.assertIn("loop.h", plan)
        self.assertIn("deferred", plan)
        change = self.build()
        self.assertIn("CXX runtime/host-pipeline.o", change)
        self.assertIn("BUILD runtime/tlcompile", change)
        self.assertNotIn("BUILD runtime/tlrun", change)
        saved_runner = self.root / "saved-runner"
        runner = self.out / "runtime/dist/tlrun"
        saved_runner.hardlink_to(runner)
        (self.root / "runtime/main.cc").write_text("// changed\n")
        for options in [("-n",), ()]:
            change = self.build(*options)
            self.assertIn("CXX runtime/main.o", change)
            self.assertIn("BUILD runtime/dist/tlrun", change)
            self.assertNotIn("runtime/tlcompile", change)
        self.assertFalse(saved_runner.samefile(runner))
        self.assertEqual(self.build("-n").count("no work to do"), 2)

    def test_preview_changed_link_inputs(self):
        self.build()
        response = self.out / "runtime/tlcompile.rsp"
        response.write_text("obsolete")
        os.utime(response, (1, 1))  # Only the planned content change should force a relink.
        self.assertIn("BUILD runtime/tlcompile", self.build("-n"))
        self.assertEqual(response.read_text(), "obsolete")
        self.assertIn("BUILD runtime/tlcompile", self.build())
        self.assertIn("runtime/host-pipeline.o", response.read_text())
        self.assertEqual(self.build().count("no work to do"), 2)

    def test_link_libraries(self):
        self.build()
        (self.out / "ordered.stamp").write_text("order only")
        self.assertEqual(self.build().count("no work to do"), 2)
        (self.out / "libtest.rlib").write_text("new library")
        change = self.build()
        self.assertIn("BUILD runtime/tlcompile", change)
        self.assertIn("BUILD runtime/tlrun", change)
        self.assertNotIn("CXX", change)
        self.assertNotIn("libtest.rlib", (self.out / "runtime/tlcompile.rsp").read_text())

    def test_targets_and_legacy_scripts(self):
        self.assertNotIn("deferred", self.build("-n", "d8"))
        self.build(script="build_d8.sh")
        self.assertTrue((self.out / "d8").is_file())
        self.assertFalse((self.out / "runtime").exists())
        self.assertIn("BUILD runtime/tlcompile", self.build("-n"))
        self.assertFalse(any(p.is_file() for p in (self.out / "runtime").rglob("*")))
        self.build("tlcompile")
        self.assertTrue((self.out / "runtime/snapshot_frozen.bin").is_file())
        self.assertFalse((self.out / "runtime/tlrun").exists())
        self.build("tlrun")
        self.assertTrue((self.out / "runtime/dist/tlrun").is_file())
        self.build("runtime/tlrun-plain", script="build_runtime.py")
        self.assertTrue((self.out / "runtime/tlrun-plain").is_file())

    def test_incompatible_logs(self):
        (self.out / "runtime").mkdir()
        for name, data in [(".ninja_log", b"# ninja log v7\nkeep me\n"),
                           (".ninja_deps", b"# ninjadeps\n\x05\0\0\0")]:
            for directory in (self.out, self.out / "runtime"):
                log = directory / name
                log.write_bytes(data)
                for args in [(), ("-n",)]:
                    self.assertIn(str(log), self.build(*args, fails=True))
                    self.assertEqual(log.read_bytes(), data)
                    self.assertFalse((self.out / "d8").exists())
                if directory != self.out:
                    self.assertIn("just the runtime", self.build(fails=True))
                    self.build("-n", "d8")
                    self.assertEqual(log.read_bytes(), data)
                log.unlink()

    def test_manual_ninja(self):
        launcher = self.scripts / "bin/ninja"
        launcher.parent.mkdir()
        shutil.copy(Path(__file__).parent / "bin/ninja", launcher)
        env = dict(self.env, PATH=f"{launcher.parent}:{self.env['PATH']}")
        def manual(*args):
            return subprocess.run(["ninja", *args], cwd=self.out, env=env, text=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

        self.assertIn("pipeline.cc", manual("-n", "d8").stdout)
        log = self.out / ".ninja_log"
        original = b"# ninja log v7\nkeep me\n"
        log.write_bytes(original)
        blocked = manual("-n", "d8")
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("Incompatible", blocked.stdout)
        self.assertEqual(log.read_bytes(), original)
        self.ninja.unlink()
        self.assertIn("Missing executable", manual("--version").stdout)

    def checkpoint_project(self):
        """Build, pin and export the tiny project used by the other tests."""
        for name in ("checkpoint.py", "export_v8_patch.sh"):
            shutil.copy(Path(__file__).with_name(name), self.scripts)

        def commit(root):
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True).strip()

            git("init", "-q")
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "pin")
            return git("rev-parse", "HEAD")

        v8 = self.root / "v8"
        (v8 / ".gitignore").write_text("/third_party/\n/out/\n")
        pin = commit(v8)
        (self.root / "v8-pin.json").write_text(json.dumps({"commit": pin}))
        (self.root / "patches").mkdir()
        (self.root / "patches/v8.patch").touch()
        (self.root / ".gitignore").write_text("/v8/\n/build-*/\nnode_modules/\n__pycache__/\n")
        modules = self.root / "compiler/node_modules"
        (modules / "typescript").mkdir(parents=True)
        (modules / "typescript/package.json").write_text("{}")
        (modules / ".bin").mkdir()
        (modules / ".bin/tsserver").symlink_to("../typescript/missing")
        (self.root / "compiler/compile.mjs").touch()
        commit(self.root)
        self.build()
        (self.out / "args.gn").touch()
        for binary in ("tlcompile", "dist/tlrun"):
            (self.out / "runtime" / binary).chmod(0o755)
        return self.root / "build-checkpoints"

    def checkpoint(self, *args, **kwargs):
        return self.build(*args, script="checkpoint.py", **kwargs)

    def test_checkpoint(self):
        saved = self.checkpoint_project()
        driver = self.root / "compiler/compile.mjs"
        driver.write_text("staged\n")
        subprocess.run(["git", "add", driver], cwd=self.root, check=True)
        driver.write_text("working\n")
        (self.root / "compiler/new.ts").touch()
        (self.root / "tl").touch()
        (self.root / "personal").touch()
        source = self.root / "v8/src/compiler/turbolight-new.h"
        source.write_text("saved\n")
        self.checkpoint("before")
        before = saved / "before"
        self.assertEqual(before, (saved / "previous").resolve())
        self.assertTrue(json.loads((before / "manifest.json").read_text())["build_current"])
        patch = (before / "project.patch").read_text()
        self.assertIn("+working", patch)
        self.assertIn("compiler/new.ts", patch)
        self.assertIn("a/tl b/tl", patch)
        self.assertNotIn("personal", patch)
        staged = subprocess.check_output(["git", "show", ":compiler/compile.mjs"], cwd=self.root)
        self.assertEqual(staged, b"staged\n")
        self.assertEqual(self.checkpoint("--diff", "previous"), "")
        driver.write_text("later\n")
        source.write_text("later\n")
        (self.out / "runtime/tlcompile").write_bytes(b"changed")
        self.assertEqual((before / "compiler/compile.mjs").read_text(), "working\n")
        self.assertEqual((before / "tlcompile").read_bytes(), b"")
        self.assertIn("-saved\n+later", self.checkpoint("--diff", "before"))
        # A local re-export must not hide engine edits relative to parent HEAD.
        subprocess.run(["bash", self.scripts / "export_v8_patch.sh"], cwd=self.root, check=True,
                       stdout=subprocess.PIPE)
        self.assertIn("+later", self.checkpoint("--diff"))
        source.unlink()
        self.assertIn("deleted file", self.checkpoint("--diff", "before"))
        for name, change in [("runtime", self.root / "runtime/main.cc"), ("engine", self.header)]:
            change.write_text("// edited\n")
            self.assertIn("pending build work", self.checkpoint(name))
            self.assertEqual((saved / "previous").resolve(), saved / name)
            self.assertIn("pending build work", self.checkpoint("--diff", "previous"))

    def test_checkpoint_validation(self):
        saved = self.checkpoint_project()
        self.assertIn("Save a build first", self.checkpoint("--diff", "previous", fails=True))
        self.checkpoint("safe")
        for name in ("previous", "../other", "/tmp/other"):
            self.assertIn("Invalid checkpoint name", self.checkpoint(name, fails=True))
        self.assertIn("already exists", self.checkpoint("safe", fails=True))
        (self.out / "runtime/dist/snapshot_blob.bin").write_bytes(b"mismatch")
        self.assertIn("different snapshot_blob.bin", self.checkpoint("broken", fails=True))
        self.assertEqual((saved / "previous").resolve(), saved / "safe")
        self.assertFalse((saved / "broken").exists())
        (self.root / "v8-pin.json").write_text(json.dumps({"commit": "other"}))
        self.assertIn("differs", self.checkpoint("--diff", "previous", fails=True))
        driver = saved / "safe/compiler/compile.mjs"
        driver.write_text("tampered")
        self.assertIn("integrity", self.checkpoint("--diff", "safe", fails=True))
        driver.unlink()
        self.assertIn("Missing checkpoint file", self.checkpoint("--diff", "previous", fails=True))
        driver.symlink_to(self.root / "compiler/compile.mjs")
        self.assertIn("Unexpected link", self.checkpoint("--diff", "previous", fails=True))

    def test_missing_or_changed_tool(self):
        self.ninja.unlink()
        self.assertIn("Missing executable", self.build(fails=True))
        self.ninja.write_text("#!/bin/sh\necho 1.13.2\n")
        self.ninja.chmod(0o755)
        self.assertIn("expected 1.12.1", self.build(fails=True))


if __name__ == "__main__":
    unittest.main()
