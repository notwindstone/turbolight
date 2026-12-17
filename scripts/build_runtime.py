#!/usr/bin/env python3
"""Build a deployment executable from the pinned x64 release object graph.

Use the host's exact ABI, GN compiler options and generated headers. Ninja
tracks the runtime-specific objects separately. Never replace host objects.
"""
from pathlib import Path
import os
import shlex
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "v8/out/x64.release"
os.chdir(OUT)
dest = Path("runtime")
dest.mkdir(exist_ok=True)
base = "obj/v8_base_without_compiler/"
lines = ["builddir = runtime", "rule compile", "  command = $cmd", "  description = CXX $out",
         "  depfile = $out.d", "  deps = gcc", "rule run", "  command = $cmd",
         "  description = BUILD $out"]


def command(target):
    return shlex.split(subprocess.check_output(
        ["ninja", "-t", "commands", "-s", target], text=True))


def edge(output, inputs, args, rule="run"):
    lines.extend([f"build {output}: {rule} {' '.join(inputs)}",
                  "  cmd = " + shlex.join(args).replace("$", "$$")])


def compile_object(template, name, source=None, extra=()):
    args = command(template)
    output = "runtime/" + name + ".o"
    i = args.index("-c") + 1
    args[i] = source or args[i]
    args = [a.replace(template, output) for a in args]
    args.append("-DTURBOLIGHT_HOST" if name.startswith("host") else "-DTURBOLIGHT_RUNTIME")
    edge(output, [args[i]], args + list(extra), "compile")
    return output


overrides = {}
for name in ("isolate", "log", "compiler", "runtime-compiler", "runtime-test", "baseline", "stack-guard",
             "code-serializer", "js-function", "deoptimizer", "regexp", "wasm-js"):
    obj = base + name + ".o"
    overrides[obj] = compile_object(obj, name)


def override_abseil(component, source):
    # Abseil is a separate DEPS checkout. Patch only the runner's private
    # copies so d8, tlcompile and the snapshot generators use stock objects.
    name = Path(source).stem
    obj = f"obj/third_party/abseil-cpp/absl/{component}/{component}/{name}.o"
    original = "../../third_party/abseil-cpp/absl/" + source
    patch = f"../../../patches/abseil-{name}.patch"
    private = f"runtime/{name}.cc"
    edge(private, [original, patch],
         ["patch", "--force", "--fuzz=0", "--reject-file=-", "-o", private, original, patch])
    overrides[obj] = compile_object(obj, name, private)


override_abseil("base", "base/internal/spinlock.cc")
override_abseil("synchronization", "synchronization/mutex.cc")

csa = "obj/v8_initializers/code-stub-assembler.o"
generator = compile_object(csa, "code-stub-assembler")


def finish():
    (dest / "build.ninja").write_text("\n".join(lines) + "\n")
    result = subprocess.run(["ninja", "-f", "runtime/build.ninja", "-j", "2",
                             *sys.argv[1:]])
    sys.exit(result.returncode)


def link(original, target, replace, extra=()):
    # Read the explicit linker inputs, excluding GN's order-only dependencies.
    rules = Path(f"obj/{original}.ninja").read_text().splitlines()
    rule = next(l for l in rules if l.startswith(f"build ./{original}: link "))
    inputs = rule.split(" |")[0].split()[3:]
    inputs = [new for old in inputs if (new := replace(old))] + list(extra)
    args = [a.replace("./" + original, target) for a in command(original)
            if original != "d8" or a != "-rdynamic"]
    rsp = Path(target + ".rsp")
    content = " ".join(inputs)
    if not rsp.exists() or rsp.read_text() != content:
        rsp.write_text(content)
    dependencies = [str(rsp)]
    if target == "runtime/tlrun":
        args += ["-Wl,--error-limit=0", "-Wl,-Map=runtime/tlrun.map"]
        # Only the deployed runner uses the offline Linux x64 startup profile.
        order = "../../../runtime/tlrun.order"
        args += [f"-Wl,--symbol-ordering-file={order}", "-Wl,--no-warn-symbol-ordering"]
        dependencies.append(order)
    edge(target, inputs + dependencies, args)


# Embedded bytecode handlers are generated at build time. Use a separate
# generator so the compiler host keeps its original profiling behavior.
link("mksnapshot", "runtime/mksnapshot", lambda obj: generator if obj == csa else obj)
snapshot = command("gen/embedded.S")
snapshot = [{"./mksnapshot": "./runtime/mksnapshot", "gen/embedded.S": "runtime/embedded.S",
             "snapshot_blob.bin": "runtime/snapshot_blob.bin"}.get(a, a) for a in snapshot]
edge("runtime/icudtl.dat", ["icudtl.dat"], ["cp", "icudtl.dat", "runtime/icudtl.dat"])
edge("runtime/embedded.S runtime/snapshot_blob.bin",
     ["runtime/mksnapshot", "runtime/icudtl.dat"], snapshot)
# Only the frozen generator installs feature-gated globals before serializing.
# Both profiles share one set of embedded builtins and the same V8 ABI.
bootstrapper = base + "bootstrapper.o"
overrides[bootstrapper] = compile_object(bootstrapper, "bootstrapper")
frozen_bootstrapper = compile_object(bootstrapper, "frozen-bootstrapper",
                                     extra=["-DTURBOLIGHT_FROZEN_SNAPSHOT"])
link("mksnapshot", "runtime/mksnapshot-frozen",
     lambda obj: {csa: generator, bootstrapper: frozen_bootstrapper}.get(obj, obj))
freeze_script = "../../../runtime/freeze-intrinsics.js"
frozen_blob = "runtime/snapshot_frozen.bin"
frozen = [{"./runtime/mksnapshot": "./runtime/mksnapshot-frozen",
           "runtime/snapshot_blob.bin": frozen_blob}.get(a, a) for a in snapshot]
i = frozen.index("--embedded_src")
del frozen[i:i + 2]
edge(frozen_blob, ["runtime/mksnapshot-frozen", "runtime/icudtl.dat", freeze_script],
     frozen + [freeze_script])
embedded = "obj/v8_snapshot/embedded.o"
overrides[embedded] = compile_object(embedded, "embedded", "runtime/embedded.S")

image = compile_object("obj/v8_compiler/turbolight-aot.o", "image")
loader = compile_object("obj/v8_compiler/turbolight-install.o", "loader")
disabled = compile_object(base + "compiler.o", "disabled", "../../../runtime/disabled.cc")
stub = compile_object(base + "compiler.o", "turbofan-disabled",
                      "../../src/compiler/turbofan-disabled.cc")
main = compile_object("obj/d8/d8.o", "main", "../../../runtime/main.cc")


def deployment(obj):
    if obj.startswith(("obj/d8/", "obj/v8_compiler/")):
        return None
    if obj.startswith(base):
        name = Path(obj).stem
        if name.startswith(("maglev-", "turbolev-", "baseline-", "liftoff-")):
            if name != "maglev-safepoint-table":
                return None
        if name in {"maglev", "optimizing-compile-dispatcher", "tiering-manager", "regexp-macro-assembler-x64"}:
            return None
    return overrides.get(obj, obj)


# The cache and native code must see the deployment read-only heap layout.
# Build a full host against those same builtins. Do not ship this binary.
host = compile_object("obj/d8/d8.o", "host")
host_overrides = {
    obj: compile_object(obj, "host-" + Path(obj).stem)
    for obj in [
        base + "deoptimizer.o",
        base + "runtime-compiler.o",
        "obj/v8_compiler/turbolight-emit.o",
        "obj/v8_compiler/pipeline.o",
        "obj/v8_compiler/simplified-lowering.o",
        "obj/v8_compiler/instruction-selector.o",
        "obj/v8_compiler/code-generator.o",
        "obj/v8_compiler/code-generator-x64.o",
        "obj/v8_compiler/js-create-lowering.o",
        "obj/v8_compiler/js-native-context-specialization.o",
        "obj/v8_compiler/compilation-dependencies.o",
        "obj/v8_compiler/bytecode-graph-builder.o",
        "obj/v8_compiler/js-generic-lowering.o",
        "obj/v8_compiler/turbolight-hints.o",
    ]
}


def host_object(obj):
    if obj == "obj/d8/d8.o":
        return host
    if obj in (embedded, bootstrapper):
        return overrides[obj]
    return host_overrides.get(obj, obj)


link("d8", "runtime/tlcompile", host_object)
runtime_objects = [image, loader, disabled, stub, main]
link("d8", "runtime/tlrun", deployment, runtime_objects)
link("d8", "runtime/tlrun-plain", deployment, runtime_objects)
# Only these files belong in the distribution directory.
(dest / "dist").mkdir(exist_ok=True)
distribution = ("tlrun", "snapshot_blob.bin", "snapshot_frozen.bin", "icudtl.dat")
for name in distribution:
    edge("runtime/dist/" + name, ["runtime/" + name],
         ["cp", "runtime/" + name, "runtime/dist/" + name])
# Keep the profiling control out of normal builds and the distribution.
lines.append("default runtime/tlcompile " + " ".join("runtime/dist/" + name for name in distribution))
finish()
