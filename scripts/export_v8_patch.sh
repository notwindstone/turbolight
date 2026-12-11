#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pin=$(python3 -c 'import json; print(json.load(open("v8-pin.json"))["commit"])')
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"
git -C v8 read-tree "$pin"
git -C v8 add -u -- BUILD.gn src
git -C v8 add -- src/compiler/turbolight-*.{cc,h}
git -C v8 diff --cached --check "$pin"
git -C v8 diff --cached --binary "$pin" > "$scratch/v8.patch"
mv "$scratch/v8.patch" patches/v8.patch
