#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd -- "$here/../.." && pwd)"
d8="$root/v8/out/x64.release/d8"
fixture="$root/benchmarks/milestone1/fixture"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

unset TURBOLIGHT_HINTS_FILE TURBOLIGHT_TRACE_HINTS
node="$root/tools/node-v26.15.0-linux-x64/bin/node"
"$node" "$here/compile.mjs" --compat "$fixture.ts" makeMilestoneFixture run '[1.25]' "$scratch/build"

exercise='
  const f = app.makeMilestoneFixture(1.25);
  const artifact = globalThis.arguments[0];
  if (artifact) Turbolight.loadAot(f.run, artifact);
  function checkTier(expected) {
    if (artifact && Turbolight.isOptimized(f.run) !== expected) {
      throw new Error("Unexpected tier: " + Turbolight.codeKind(f.run));
    }
  }
  checkTier(true);
  print(f.run(1000, 0.01), f.outer.value);
  checkTier(true);
  print(f.run("5", 0.01), f.outer.value);
  checkTier(false);
  print(f.run(10, 0.25), f.outer.value);
  checkTier(false);
'
"$d8" --jitless --module "$scratch/build/load.mjs" -e "$exercise" > "$scratch/expected"
"$d8" --no-sparkplug --no-maglev --no-turbofan --module "$scratch/build/load.mjs" \
  -e "$exercise" -- "$scratch/build/entry.aot" > "$scratch/actual"
diff -u "$scratch/expected" "$scratch/actual"
echo "PASS: TypeScript to native code, guard failure and subsequent call matched Ignition"
