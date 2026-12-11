#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd -- "$here/../.." && pwd)"
node="$root/tools/node-v26.15.0-linux-x64/bin/node"
bun="$root/tools/bun-linux-x64/bun"
d8="$root/v8/out/x64.release/d8"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
unset TURBOLIGHT_HINTS_FILE TURBOLIGHT_TRACE_HINTS
"$node" "$root/compiler/ts-hints/compile.mjs" "$here/fixture.ts" makeMilestoneFixture run '[1.25]' "$scratch/build"
cd "$scratch/build"
cat > measure.mjs <<'JS'
import { makeMilestoneFixture } from "./module.mjs";

const native = globalThis.arguments?.[0];
const f = makeMilestoneFixture(1.25);
if (native) Turbolight.loadAot(f.run, native);
function checkTier() {
  if (native && !Turbolight.isOptimized(f.run)) throw new Error("Lost native entry");
}
checkTier();
const start = performance.now();
const first = f.run(1_000_000, 0.01);
const cold = performance.now() - start;
checkTier();
let result;
const times = [];
for (let sample = 0; sample < 7; sample++) {
  const t = performance.now();
  result = f.run(10_000_000, 0.01);
  times.push(performance.now() - t);
  checkTier();
}
times.sort((a, b) => a - b);
console.log(cold.toFixed(3), times[3].toFixed(3), first, result, f.outer.value);
JS

echo "Node $("$node" -v), Bun $("$bun" -v), $("$d8" --version)"
echo "engine first_ms_1M median_ms_10M first_sum last_sum final_value"
measure() {
  local label="$1" row
  shift
  row="$("$@")"
  echo "$label $row"
  local values="${row#* }"
  values="${values#* }"
  if [[ -z "${reference:-}" ]]; then reference="$values"; fi
  [[ "$values" == "$reference" ]] || { echo "Result mismatch" >&2; exit 1; }
}
for round in 1 2 3; do
  measure AOT "$d8" --no-sparkplug --no-maglev --no-turbofan --module measure.mjs -- entry.aot
  measure d8 "$d8" --module measure.mjs
  measure Node "$node" measure.mjs
  measure Bun "$bun" measure.mjs
done
