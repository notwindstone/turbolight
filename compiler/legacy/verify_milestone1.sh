#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$ROOT/tools/node-v26.15.0-linux-x64/bin/node"
D8_BIN="$ROOT/v8/out/x64.release/d8"
FIXTURE_TS="$ROOT/benchmarks/milestone1/fixture.ts"
FIXTURE_JS="$ROOT/benchmarks/milestone1/fixture.js"
HINTS_FILE="$SCRIPT_DIR/fixture.hints"

echo "=== 1. Extract TypeScript static hints from fixture.ts ==="
"$NODE_BIN" "$SCRIPT_DIR/extract_hints.mjs" "$FIXTURE_TS" "$HINTS_FILE"
cat "$HINTS_FILE"

echo ""
echo "=== 2. Default behavior (no TURBOLIGHT_HINTS_FILE): cold compile ==="
DEFAULT_OUT="$("$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation --trace-deopt "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
const res = f.run(10, 0.01);
print("RESULT=" + res + " OUTER=" + f.outer.value);
' 2>&1)"
echo "$DEFAULT_OUT"
echo "$DEFAULT_OUT" | grep -q "Insufficient type feedback for compare operation"
echo "$DEFAULT_OUT" | grep -q "bytecode offset 6"
echo "$DEFAULT_OUT" | grep -q "RESULT=10.999791120668457"
echo "[PASS] Default behavior preserved (bails out at @6 compare op)."

echo ""
echo "=== 3. AOT hint mode (0 warmup, 0 iterations): zero deopts ==="
ZERO_ITER_OUT="$(TURBOLIGHT_HINTS_FILE="$HINTS_FILE" TURBOLIGHT_TRACE_HINTS=1 \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation --trace-deopt "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
const res = f.run(0, 0.01);
print("RESULT=" + res + " OUTER=" + f.outer.value);
' 2>&1)"
echo "$ZERO_ITER_OUT"
echo "$ZERO_ITER_OUT" | grep -q "\[turbolight-hints\] applied CMPOP run LessThan #0 @6 -> Number"
if echo "$ZERO_ITER_OUT" | grep -q "\[bailout "; then
  echo "[FAIL] Unexpected deopt on 0-iteration call!"
  exit 1
fi
echo "$ZERO_ITER_OUT" | grep -q "RESULT=0 OUTER=1.25"
echo "[PASS] 0-iteration call ran in cold-compiled TurboFan with ZERO deopts."

echo ""
echo "=== 4. AOT hint mode (0 warmup, 1000 iterations): full loop, zero deopts, exact Ignition match ==="
IGNITION_REF="$("$D8_BIN" "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
const res = f.run(1000, 0.01);
print("RESULT=" + res + " OUTER=" + f.outer.value);
')"
HINT_OUT="$(TURBOLIGHT_HINTS_FILE="$HINTS_FILE" TURBOLIGHT_TRACE_HINTS=1 \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation --trace-deopt "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
const res = f.run(1000, 0.01);
print("RESULT=" + res + " OUTER=" + f.outer.value);
' 2>&1)"
echo "$HINT_OUT"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_LOAD run .value -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_DEFINE run .x -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_DEFINE run .y -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_LOAD run .x -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_LOAD run .y -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] specialized PROP_STORE run .value -> Double field"
echo "$HINT_OUT" | grep -q "\[turbolight-hints\] lowered CreateObjectLiteral in run (2 Double in-object fields"
if echo "$HINT_OUT" | grep -q "\[bailout "; then
  echo "[FAIL] Unexpected deopt on full 1000-iteration cold call!"
  exit 1
fi
echo "$HINT_OUT" | grep -Fq "$IGNITION_REF"
echo "[PASS] Full 1000-iteration loop ran cold with ZERO deopts and matched Ignition ($IGNITION_REF)."

echo ""
echo "=== 5. Verify emitted x64 code: offset-based outer.value load/store & zero inner allocation in hot loop ==="
DISASM_FILE="$ROOT/logs/cold_full_fixture_disasm.log"
TURBOLIGHT_HINTS_FILE="$HINTS_FILE" \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation \
  --print-opt-code --print-opt-code-filter=run "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
const res = f.run(1000, 0.01);
print("RESULT=" + res + " OUTER=" + f.outer.value);
' > "$DISASM_FILE" 2>&1

# Extract the main hot loop (starting at the loop header's 2nd vucomisd through its StackGuard check).
HOT_LOOP="$(awk '/vucomisd/{n++; if (n==2) flag=1} flag{print} /cmpb \[r13-0x4f\]/{if (flag) {getline; print; exit}}' "$DISASM_FILE")"
echo "$HOT_LOOP"
echo "$HOT_LOOP" | grep -qE "vmovsd xmm[0-9]+,\[r[a-z0-9]+\+0x3\]"
echo "$HOT_LOOP" | grep -qE "vmovsd \[r[a-z0-9]+\+0x3\],xmm[0-9]+"
if echo "$HOT_LOOP" | grep -qE "new_allocation_info_top_address|AllocateInYoungGeneration|CreateObjectLiteral"; then
  echo "[FAIL] Found allocation inside hot loop!"
  exit 1
fi
echo "[PASS] Hot loop uses direct float64 [reg+0x3] load/store for outer.value and has ZERO allocation for inner."

check_case() {
  local label="$1"
  local pre_js="$2"
  local call_js="$3"
  local mode="$4" # "pre" or "post"

  local ref_code="
const f = makeMilestoneFixture(1.25);
$pre_js
try {
  const r = $call_js;
  print('OUT=' + Object.is(r, -0) + '|' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name + ':' + e.message);
}"
  local ref_out
  ref_out="$("$D8_BIN" "$FIXTURE_JS" -e "$ref_code")"

  local test_code
  if [[ "$mode" == "pre" ]]; then
    test_code="
const f = makeMilestoneFixture(1.25);
$pre_js
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
try {
  const r = $call_js;
  print('OUT=' + Object.is(r, -0) + '|' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name + ':' + e.message);
}"
  else
    test_code="
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
f.run(0, 0.01);
$pre_js
try {
  const r = $call_js;
  print('OUT=' + Object.is(r, -0) + '|' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name + ':' + e.message);
}"
  fi

  local got_out
  got_out="$(TURBOLIGHT_HINTS_FILE="$HINTS_FILE" \
    "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation \
    --trace-deopt "$FIXTURE_JS" -e "$test_code" 2>&1)"
  if ! echo "$got_out" | grep -Fq "$ref_out"; then
    echo "[FAIL] $label ($mode): expected '$ref_out', got:"
    echo "$got_out"
    exit 1
  fi
  echo "[PASS] $label ($mode): matched Ignition ($ref_out)"
}

echo ""
echo "=== 6. Guarded failure & special input safety checks (vs Ignition) ==="
check_case "string iterations=\"0\"" "" 'f.run("0", 0.01)' "pre"
check_case "string iterations=\"5\"" "" 'f.run("5", 0.01)' "pre"
check_case "string delta=\"0.01\"" "" 'f.run(5, "0.01")' "pre"
check_case "object delta with valueOf" "" 'f.run(5, { valueOf() { return 0.01; } })' "pre"
check_case "object delta throwing in valueOf" "" 'f.run(5, { valueOf() { throw new Error("boom"); } })' "pre"
check_case "NaN delta" "" 'f.run(5, NaN)' "pre"
check_case "Infinity delta" "" 'f.run(5, Infinity)' "pre"
check_case "negative zero delta" "" 'f.run(5, -0)' "pre"
check_case "outer.value string (Tagged)" 'f.outer.value = "1.5";' 'f.run(5, 0.01)' "pre"
check_case "outer.value deleted (dict)" 'delete f.outer.value;' 'f.run(5, 0.01)' "pre"
check_case "outer.value accessor" 'Object.defineProperty(f.outer, "value", { get() { return 2.5; }, set(v) { this._v = v; }, configurable: true });' 'f.run(5, 0.01)' "pre"
check_case "outer.value non-writable" 'Object.defineProperty(f.outer, "value", { writable: false });' 'f.run(5, 0.01)' "pre"
check_case "outer.value string (Tagged)" 'f.outer.value = "1.5";' 'f.run(5, 0.01)' "post"
check_case "outer.value deleted (dict)" 'delete f.outer.value;' 'f.run(5, 0.01)' "post"
check_case "outer.value accessor" 'Object.defineProperty(f.outer, "value", { get() { return 2.5; }, set(v) { this._v = v; }, configurable: true });' 'f.run(5, 0.01)' "post"
check_case "outer.value extra prop (map transition)" 'f.outer.extra = 99;' 'f.run(5, 0.01)' "post"
check_case "outer.value non-writable" 'Object.defineProperty(f.outer, "value", { writable: false });' 'f.run(5, 0.01)' "post"

echo ""
echo "=== 7. Performance sanity check (in-process cold TurboFan vs warmed TurboFan in d8) ==="
echo "--- Cold-compiled (0 warmup, 50M iterations) ---"
TURBOLIGHT_HINTS_FILE="$HINTS_FILE" \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
const t0 = performance.now();
const res = f.run(50_000_000, 0.01);
const t1 = performance.now();
print("COLD_MS=" + (t1 - t0).toFixed(2) + " RESULT=" + res + " OUTER=" + f.outer.value);
'
echo "--- Warmed TurboFan (1000 warmup, 50M iterations) ---"
"$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation "$FIXTURE_JS" -e '
const f = makeMilestoneFixture(1.25);
%PrepareFunctionForOptimization(f.run);
f.run(1000, 0.01);
%OptimizeFunctionOnNextCall(f.run);
f.outer.value = 1.25;
const t0 = performance.now();
const res = f.run(50_000_000, 0.01);
const t1 = performance.now();
print("WARM_MS=" + (t1 - t0).toFixed(2) + " RESULT=" + res + " OUTER=" + f.outer.value);
'

echo ""
echo "ALL MILESTONE 1 COLD-COMPILATION CHECKS PASSED!"
