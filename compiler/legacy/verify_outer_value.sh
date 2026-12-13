#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
NODE_BIN="$ROOT/tools/node-v26.15.0-linux-x64/bin/node"
D8_BIN="$ROOT/v8/out/x64.release/d8"
FIXTURE_TS="$SCRIPT_DIR/outer_value_fixture.ts"
FIXTURE_JS="$SCRIPT_DIR/outer_value_fixture.js"
HINTS_FILE="$SCRIPT_DIR/outer_value_fixture.hints"

echo "=== 1. Extract hints for focused outer_value_fixture.ts ==="
"$NODE_BIN" "$SCRIPT_DIR/extract_hints.mjs" "$FIXTURE_TS" "$HINTS_FILE"
cat "$HINTS_FILE"

echo ""
echo "=== 2. Default V8 behavior (no TURBOLIGHT_HINTS_FILE) ==="
DEFAULT_OUT="$("$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation --trace-deopt "$FIXTURE_JS" -e '
const f = makeOuterValueFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
print("RESULT=" + f.run(10, 0.01) + " OUTER=" + f.outer.value);
' 2>&1)"
echo "$DEFAULT_OUT"
echo "$DEFAULT_OUT" | grep -q "Insufficient type feedback for compare operation"
echo "$DEFAULT_OUT" | grep -q "bytecode offset 6"
echo "[PASS] Default V8 behavior preserved."

echo ""
echo "=== 3. Cold compile (0 warmup, 10 iterations): zero deopts, exact Ignition match ==="
IGNITION_REF="$("$D8_BIN" "$FIXTURE_JS" -e '
const f = makeOuterValueFixture(1.25);
print("RESULT=" + f.run(10, 0.01) + " OUTER=" + f.outer.value);
')"
COLD_OUT="$(TURBOLIGHT_HINTS_FILE="$HINTS_FILE" TURBOLIGHT_TRACE_HINTS=1 \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation --trace-deopt "$FIXTURE_JS" -e '
const f = makeOuterValueFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
print("RESULT=" + f.run(10, 0.01) + " OUTER=" + f.outer.value);
' 2>&1)"
echo "$COLD_OUT"
echo "$COLD_OUT" | grep -q "\[turbolight-hints\] specialized PROP_LOAD run .value -> Double field"
echo "$COLD_OUT" | grep -q "\[turbolight-hints\] specialized PROP_STORE run .value -> Double field"
if echo "$COLD_OUT" | grep -q "\[bailout "; then
  echo "[FAIL] Unexpected deopt in cold-compiled outer.value loop!"
  exit 1
fi
echo "$COLD_OUT" | grep -q "$IGNITION_REF"
echo "[PASS] Cold-compiled TurboFan ran full loop (load + store) with ZERO deopts and exact match ($IGNITION_REF)."

echo ""
echo "=== 4. Verify direct float64 field load & store in emitted x64 code ==="
DISASM_OUT="$(TURBOLIGHT_HINTS_FILE="$HINTS_FILE" \
  "$D8_BIN" --allow-natives-syntax --no-concurrent-recompilation \
  --print-opt-code --print-opt-code-filter=run "$FIXTURE_JS" -e '
const f = makeOuterValueFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
f.run(10, 0.01);
' 2>&1)"
echo "$DISASM_OUT" | grep -E "vmovsd xmm[0-9]+,\[r[a-z0-9]+\+0x3\]" | head -n 3
echo "$DISASM_OUT" | grep -E "vmovsd \[r[a-z0-9]+\+0x3\],xmm[0-9]+" | head -n 3
echo "$DISASM_OUT" | grep -qE "vmovsd xmm[0-9]+,\[r[a-z0-9]+\+0x3\]"
echo "$DISASM_OUT" | grep -qE "vmovsd \[r[a-z0-9]+\+0x3\],xmm[0-9]+"
echo "[PASS] Emitted x64 code contains direct unboxed float64 field load and store."

check_case() {
  local label="$1"
  local mutate_js="$2"
  local mode="$3" # "pre" (compile-time mismatch) or "post" (post-compile runtime mutation)

  local ref_code="
const f = makeOuterValueFixture(1.25);
$mutate_js
try {
  const r = f.run(3, 0.01);
  print('OUT=' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name);
}"
  local ref_out
  ref_out="$("$D8_BIN" "$FIXTURE_JS" -e "$ref_code")"

  local test_code
  if [[ "$mode" == "pre" ]]; then
    test_code="
const f = makeOuterValueFixture(1.25);
$mutate_js
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
try {
  const r = f.run(3, 0.01);
  print('OUT=' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name);
}"
  else
    test_code="
const f = makeOuterValueFixture(1.25);
%PrepareFunctionForOptimization(f.run);
%OptimizeFunctionOnNextCall(f.run);
f.run(0, 0.01);
$mutate_js
try {
  const r = f.run(3, 0.01);
  print('OUT=' + r + '|' + f.outer.value);
} catch (e) {
  print('ERR=' + e.name);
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
echo "=== 5. Deopt & semantic correctness on incompatible properties ==="
check_case "string value (Tagged)" 'f.outer.value = "1.5";' "pre"
check_case "deleted property (dict)" 'delete f.outer.value;' "pre"
check_case "accessor property" 'Object.defineProperty(f.outer, "value", { get() { return 2.5; }, set(v) { this._v = v; }, configurable: true });' "pre"
check_case "non-writable property" 'Object.defineProperty(f.outer, "value", { writable: false });' "pre"

check_case "string value (Tagged)" 'f.outer.value = "1.5";' "post"
check_case "deleted property (dict)" 'delete f.outer.value;' "post"
check_case "accessor property" 'Object.defineProperty(f.outer, "value", { get() { return 2.5; }, set(v) { this._v = v; }, configurable: true });' "post"
check_case "extra property (map transition)" 'f.outer.extra = 99;' "post"
check_case "non-writable property" 'Object.defineProperty(f.outer, "value", { writable: false });' "post"

echo ""
echo "ALL OUTER.VALUE VERIFICATION CHECKS PASSED!"
