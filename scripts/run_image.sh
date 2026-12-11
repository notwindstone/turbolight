#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if (( $# < 1 || $# > 2 )); then
  echo 'Usage: run_image.sh <image.tli> [JSON entry argument array]' >&2
  exit 1
fi
exec "$root/v8/out/x64.release/d8" --no-sparkplug --no-maglev --no-turbofan -e '
  const args = JSON.parse(arguments[1]);
  if (!Array.isArray(args)) throw new TypeError("Expected an argument array");
  print(Turbolight.runImage(arguments[0], ...args));
' -- "$1" "${2:-[]}"
