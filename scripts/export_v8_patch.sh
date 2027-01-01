#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if (( $# > 1 )) || [[ $# == 1 && $1 != --check ]]; then
  echo "usage: bash scripts/export_v8_patch.sh [--check]" >&2
  exit 2
fi
pin=$(python3 -c 'import json; print(json.load(open("v8-pin.json"))["commit"])')
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"
git -C v8 read-tree "$pin"
if [[ $# == 1 ]]; then
  # Apply to a clean index at the pin, even when the checkout is patched.
  git -C v8 apply --cached ../patches/v8.patch
  git -C v8 diff --exit-code -- BUILD.gn src
else
  git -C v8 add -u -- BUILD.gn src
  git -C v8 add -- 'src/compiler/turbolight-*.cc' 'src/compiler/turbolight-*.h'
fi
git -C v8 diff --cached --check "$pin"
# A diff against an index alone misses new source files absent from it.
uncovered=$(git -C v8 ls-files --others --exclude-standard -- BUILD.gn src)
if [[ -n $uncovered ]]; then
  printf 'V8 files outside the patch:\n%s\n' "$uncovered" >&2
  exit 1
fi
if [[ $# == 1 ]]; then
  echo "Verified patches/v8.patch against $pin and the V8 checkout (BUILD.gn and src)"
  exit 0
fi
git -C v8 diff --cached --binary "$pin" > "$scratch/v8.patch"
mv "$scratch/v8.patch" patches/v8.patch
