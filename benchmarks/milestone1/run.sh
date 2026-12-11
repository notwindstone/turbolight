#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
BENCH="$SCRIPT_DIR/bench.js"
FIXTURE_JS="$SCRIPT_DIR/fixture.js"
NODE_BIN="$ROOT/tools/node-v26.15.0-linux-x64/bin/node"
BUN_BIN="$ROOT/tools/bun-linux-x64/bun"
D8_BIN="$ROOT/v8/out/x64.release/d8"

EXTRA_ARGS=("$@")

run_node_suite() {
  local label="$1"
  shift
  echo "=== $label ==="
  "$NODE_BIN" "$BENCH" "$@" --mode=correctness "${EXTRA_ARGS[@]}"
  "$NODE_BIN" "$BENCH" "$@" --mode=cold "${EXTRA_ARGS[@]}"
  "$NODE_BIN" "$BENCH" "$@" --mode=bench "${EXTRA_ARGS[@]}"
}

run_bun_suite() {
  local label="$1"
  shift
  echo "=== $label ==="
  "$BUN_BIN" "$BENCH" "$@" --mode=correctness "${EXTRA_ARGS[@]}"
  "$BUN_BIN" "$BENCH" "$@" --mode=cold "${EXTRA_ARGS[@]}"
  "$BUN_BIN" "$BENCH" "$@" --mode=bench "${EXTRA_ARGS[@]}"
}

echo "Node.js version: $("$NODE_BIN" --version)"
echo "Bun version:     $("$BUN_BIN" --version)"
echo ""

run_node_suite "Node.js v26.15.0 (JS)"
echo ""
run_node_suite "Node.js v26.15.0 (native TS)" --ts
echo ""
run_bun_suite "Bun 1.4.5 (JS)"
echo ""
run_bun_suite "Bun 1.4.5 (TS)" --ts

if [[ -x "$D8_BIN" ]]; then
  echo ""
  echo "=== V8 d8 (JS, warmed control) ==="
  "$D8_BIN" "$FIXTURE_JS" "$BENCH" -- --mode=correctness "${EXTRA_ARGS[@]}"
  "$D8_BIN" "$FIXTURE_JS" "$BENCH" -- --mode=cold "${EXTRA_ARGS[@]}"
  "$D8_BIN" "$FIXTURE_JS" "$BENCH" -- --mode=bench "${EXTRA_ARGS[@]}"
else
  echo ""
  echo "=== V8 d8 ==="
  echo "d8 not built yet at $D8_BIN"
fi
