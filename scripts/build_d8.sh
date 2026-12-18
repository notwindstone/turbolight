#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
JOBS=2
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/build_d8.log"
STATUS_FILE="$LOG_DIR/build_d8.status"
PID_FILE="$LOG_DIR/build_d8.pid"

mkdir -p "$LOG_DIR"

echo "$$" > "$PID_FILE"
{
  echo "state=RUNNING"
  echo "pid=$$"
  echo "started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "target=out/x64.release/d8"
  echo "jobs=$JOBS"
} > "$STATUS_FILE"

if python3 "$ROOT/scripts/build.py" -j "$JOBS" d8 > "$LOG_FILE" 2>&1; then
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
