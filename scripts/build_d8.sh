#!/usr/bin/env bash
set -euo pipefail

ROOT="/home/user/turbolight"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/build_d8.log"
STATUS_FILE="$LOG_DIR/build_d8.status"
PID_FILE="$LOG_DIR/build_d8.pid"

mkdir -p "$LOG_DIR"
export PATH="$ROOT/tools/depot_tools:$PATH"

echo "$$" > "$PID_FILE"
{
  echo "state=RUNNING"
  echo "pid=$$"
  echo "started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "target=out/x64.release/d8"
  echo "jobs=2"
} > "$STATUS_FILE"

cd "$ROOT/v8"

if ninja -C out/x64.release -j 2 d8 > "$LOG_FILE" 2>&1; then
  {
    echo "state=SUCCEEDED"
    echo "pid=$$"
    echo "finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "target=out/x64.release/d8"
    echo "binary=$ROOT/v8/out/x64.release/d8"
  } > "$STATUS_FILE"
else
  rc=$?
  {
    echo "state=FAILED"
    echo "exit_code=$rc"
    echo "pid=$$"
    echo "finished_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "target=out/x64.release/d8"
  } > "$STATUS_FILE"
  exit "$rc"
fi
