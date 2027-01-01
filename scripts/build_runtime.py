#!/usr/bin/env python3
"""Generate the deployment graph from the pinned x64 release object graph."""

from pathlib import Path
import shlex
import subprocess

RUNTIME_DATA = ("snapshot_blob.bin", "snapshot_frozen.bin", "icudtl.dat")

base = "obj/v8_base_without_compiler/"
runtime_names = ("isolate", "log", "compiler", "runtime-compiler", "runtime-test", "baseline", "stack-guard",
                 "code-serializer", "js-function", "deoptimizer", "regexp", "wasm-js")
host_objects = [
    base + "deoptimizer.o",
    base + "log.o",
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
csa = "obj/v8_initializers/code-stub-assembler.o"


templates = list(dict.fromkeys([
    *(base + name + ".o" for name in runtime_names),
    *host_objects, csa, base + "bootstrapper.o", "obj/d8/d8.o",
    "obj/v8_compiler/turbolight-aot.o", "obj/v8_compiler/turbolight-install.o",
    "obj/third_party/abseil-cpp/absl/base/base/spinlock.o",
    "obj/third_party/abseil-cpp/absl/synchronization/synchronization/mutex.o",
    "mksnapshot", "gen/embedded.S", "obj/v8_snapshot/embedded.o", "d8",
]))


def commands(ninja):
    # Load the GN graph once. Ninja -s prints the final command for each
    # distinct target in the requested order, without its prerequisites.
    output = subprocess.check_output([ninja, "-t", "commands", "-s", *templates], text=True)
    return dict(zip(templates, output.splitlines(), strict=True))


def generate(ninja, dry_run):
    templates = commands(ninja)

    def command(target):
        return shlex.split(templates[target])

    def update(path, content):
        if path.exists() and path.read_text() == content:
            return
        if dry_run:
            # A missing or changed response file will force a relink.
            lines.append(f"build {path}: phony force_rsp_update")
        else:
            path.write_text(content)

    dest = Path("runtime")
    if not dry_run:
        (dest / "dist").mkdir(parents=True, exist_ok=True)
    lines = ["builddir = runtime", "build force_rsp_update: phony", "rule compile", "  command = $cmd", "  description = CXX $out",
             "  depfile = $out.d", "  deps = gcc", "rule run", "  command = $cmd",
             "  description = BUILD $out"]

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
    for name in runtime_names:
        obj = base + name + ".o"
        overrides[obj] = compile_object(obj, name)

    # Share the monotonic-clock lock implementations between tlrun and
    # tlcompile. Keep d8 and the snapshot generators on stock Abseil.
    locks = {}

    def override_abseil(component, source):
        name = Path(source).stem
        obj = f"obj/third_party/abseil-cpp/absl/{component}/{component}/{name}.o"
        original = "../../third_party/abseil-cpp/absl/" + source
        patch = f"../../../patches/abseil-{name}.patch"
        private = f"runtime/{name}.cc"
        edge(private, [original, patch],
             ["patch", "--force", "--fuzz=0", "--reject-file=-", "-o", private, original, patch])
        locks[obj] = compile_object(obj, name, private)

    override_abseil("base", "base/internal/spinlock.cc")
    override_abseil("synchronization", "synchronization/mutex.cc")
    overrides.update(locks)

    generator = compile_object(csa, "code-stub-assembler")

    def link(original, target, replace, extra=()):
        # Only explicit inputs belong in the response file. Libraries passed
        # separately by GN must still invalidate the link when they change.
        rules = Path(f"obj/{original}.ninja").read_text().splitlines()
        rule = next(l for l in rules if l.startswith(f"build ./{original}: link "))
        explicit, _, implicit = rule.partition(" || ")[0].partition(" | ")
        inputs = explicit.split()[3:]
        inputs = [new for old in inputs if (new := replace(old))] + list(extra)
        args = [a.replace("./" + original, target) for a in command(original)
                if original != "d8" or a != "-rdynamic"]
        rsp = Path(target + ".rsp")
        content = " ".join(inputs)
        update(rsp, content)
        dependencies = [str(rsp), *implicit.split()]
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
        for obj in host_objects
    }
    host_overrides.update(locks)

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
    # Replace the directory entry so saved hard links retain the old deployment.
    distribution = ("tlrun", *RUNTIME_DATA)
    for name in distribution:
        edge("runtime/dist/" + name, ["runtime/" + name],
             ["cp", "--remove-destination", "runtime/" + name, "runtime/dist/" + name])
    data = " ".join("runtime/" + name for name in RUNTIME_DATA)
    lines.extend([
        "build tlcompile: phony runtime/tlcompile " + data,
        "build tlrun: phony " + " ".join("runtime/dist/" + name for name in distribution),
        "build tlrun-plain: phony runtime/tlrun-plain " + data,
        "default tlcompile tlrun",
    ])
    manifest = "\n".join(lines) + "\n"
    if not dry_run:
        update(dest / "build.ninja", manifest)
    return manifest


if __name__ == "__main__":
    # Compatibility entry point for existing build and profiling commands.
    from build import main
    main()
