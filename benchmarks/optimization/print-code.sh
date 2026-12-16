#!/bin/sh
set -eu
host="$(dirname "$0")/../../v8/out/x64.release/runtime/tlcompile"
if [ "${1:-}" = --no-sparkplug ]; then
  exec "$host" "$@"
fi
exec "$host" --print-opt-code --print-opt-code-filter=run "$@"
