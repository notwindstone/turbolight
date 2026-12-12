#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd -- "$here/../.." && pwd)"
node="$root/tools/node-v26.15.0-linux-x64/bin/node"
bun="$root/tools/bun-linux-x64/bun"
d8="$root/v8/out/x64.release/d8"
runner="$root/v8/out/x64.release/runtime/dist/tlrun"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
unset TURBOLIGHT_HINTS_FILE TURBOLIGHT_TRACE_HINTS
case "${1:-}" in
  "") compile=("$here/fixture.ts" makeMilestoneFixture run '[1.25]') ;;
  --wide|--wide-control)
    compile=(--explain --no-inline "$here/../wide/fixture.ts" --module run '[]')
    if [[ "$1" == "--wide-control" ]]; then compile=(--no-unboxed-calls "${compile[@]}"); fi ;;
  --mixed) compile=("$here/../mixed/fixture.ts" --module run '[]') ;;
  --module) compile=("$here/../module/fixture.ts" --module run '[]') ;;
  --module-unboxed) compile=(--explain --no-inline "$here/../module/fixture.ts" --module run '[]') ;;
  --returns|--returns-control|--returns-inline)
    compile=(--explain "$here/../returns/fixture.ts" --module run '[]')
    if [[ "$1" != "--returns-inline" ]]; then compile=(--no-inline "${compile[@]}"); fi
    if [[ "$1" == "--returns-control" ]]; then compile=(--no-unboxed-calls "${compile[@]}"); fi ;;
  --escape|--escape-tagged|--escape-inline|--escape-control)
    compile=(--explain "$here/../escape/fixture.ts" --module run '[]')
    if [[ "$1" != "--escape-inline" ]]; then compile=(--no-inline "${compile[@]}"); fi
    if [[ "$1" == "--escape-tagged" ]]; then compile=(--no-unboxed-calls "${compile[@]}"); fi
    if [[ "$1" == "--escape-control" ]]; then compile=(--no-scalar-calls "${compile[@]}"); fi ;;
  --intrinsics) compile=("$here/../intrinsics/fixture.ts" --module run '[]') ;;
  *) echo "Usage: $0 [--wide|--wide-control|--mixed|--module|--module-unboxed|--intrinsics|--escape|--escape-tagged|--escape-inline|--escape-control|--returns|--returns-control|--returns-inline] [--compat]" >&2; exit 1 ;;
esac
if [[ $# -gt 2 || ( $# -eq 2 && "$2" != "--compat" ) ]]; then
  echo "Expected --compat after benchmark selection" >&2
  exit 1
fi
if [[ "${2:-}" == "--compat" ]]; then compile=(--compat "${compile[@]}"); fi
start_ns=$(date +%s%N)
"$node" "$root/compiler/ts-hints/compile.mjs" "${compile[@]}" "$scratch/build" 2>"$scratch/log" || { cat "$scratch/log" >&2; exit 1; }
cat "$scratch/log" >&2
case "${1:-}" in
  --wide) grep -q '^field-demand=100000001 parameters=2 results=2$' "$scratch/log" ;;
  --returns) grep -q '^unboxed-call=step f64=2 result=f64,f64$' "$scratch/log" ;;
  --escape) grep -q '^unboxed-call=score f64=2 ' "$scratch/log" ;;
  --escape-tagged) grep -q '^scalar-call=score fields=2 ' "$scratch/log" ;;
  --module-unboxed) grep -q '^unboxed-call=step f64=2 ' "$scratch/log" ;;
esac
echo "AOT build $(( ($(date +%s%N) - start_ns) / 1000000 )) ms"
cd "$scratch/build"
cat > measure.js <<'JS'
const f = globalThis.app.makeMilestoneFixture?.(1.25) ?? globalThis.app;
const start = performance.now();
const first = f.run(1_000_000, 0.01);
const cold = performance.now() - start;
let result;
const times = [];
for (let sample = 0; sample < 7; sample++) {
  const t = performance.now();
  result = f.run(10_000_000, 0.01);
  times.push(performance.now() - t);
}
times.sort((a, b) => a - b);
console.log("-", cold.toFixed(3), times[3].toFixed(3), first, result, f.run(1, 0.25));
JS

cat > measure.mjs <<'JS'
import "./load.mjs";
import "./measure.js";
JS

# Measure the real deployment executable. The last untimed call probes the
# state carried across invocations, including a change in delta.
cat > measure_runner.py <<'PYTHON'
import re
import statistics
import subprocess
import sys

run = subprocess.run([sys.argv[1], "--trace", "app.tli", "[1000000,0.01]",
                      *(["[10000000,0.01]"] * 7), "[1,0.25]"],
                     capture_output=True, text=True)
if run.returncode:
    sys.exit(run.stderr)
load = re.search(r"load_us=(\d+) native=1", run.stderr)
times = [int(n) / 1e6 for n in re.findall(
    r"call_ns=(\d+) native=1 feedback=0 unchanged=1", run.stderr)]
values = run.stdout.splitlines()
if sys.argv[2] in ("--wide", "--wide-control", "--escape", "--escape-tagged", "--escape-control", "--module-unboxed", "--returns", "--returns-control") and "inlinees=0\n" not in run.stderr:
    sys.exit("Unexpected inlining: " + run.stderr)
if sys.argv[2] and "initializer_native=1" not in run.stderr:
    sys.exit("Initializer lost native tier: " + run.stderr)
if sys.argv[2] in ("--module", "--escape-inline", "--returns-inline") and "inlinees=1\n" not in run.stderr:
    sys.exit("Expected one inlinee: " + run.stderr)
if not load or len(times) != 9 or len(values) != 9:
    sys.exit("Unexpected runtime state: " + run.stderr)
print(f"{int(load[1])/1000:.3f} {times[0]:.3f} {statistics.median(times[1:8]):.3f}",
      values[0], values[7], values[8])
PYTHON

echo "Node $("$node" -v), Bun $("$bun" -v), $("$d8" --version)"
echo "engine image_load_ms first_ms_1M median_ms_10M first_sum last_sum state_probe"
measure() {
  local label="$1" row
  shift
  row="$("$@")"
  echo "$label $row"
  local values="${row#* }"
  values="${values#* }"
  values="${values#* }"
  if [[ -z "${reference:-}" ]]; then reference="$values"; fi
  [[ "$values" == "$reference" ]] || { echo "Result mismatch" >&2; exit 1; }
}
for round in 1 2 3; do
  measure AOT python3 measure_runner.py "$runner" "${1:-}"
  measure d8 "$d8" --module measure.mjs
  measure Node "$node" measure.mjs
  measure Bun "$bun" measure.mjs
done
