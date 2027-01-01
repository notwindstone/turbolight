#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "$#:${1:-}" in
  0:|1:--check|1:--snapshot|2:--diff) ;;
  *)
    echo "usage: bash scripts/export_v8_patch.sh [--check|--snapshot|--diff BASE.patch]" >&2
    exit 2
    ;;
esac
pin=$(python3 -c 'import json; print(json.load(open("v8-pin.json"))["commit"])')
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"
git -C v8 read-tree "$pin"

write_patch() {
  git -C v8 diff --cached --binary --no-ext-diff --no-textconv --no-color \
    --src-prefix=a/ --dst-prefix=b/ "$pin"
}

# Apply a baseline to a clean index, even when the checkout is patched.
# Read the working tree into the same temporary index for a source-level
# diff that also covers new files and removed files.
mode=${1:-export}
if [[ $mode == --check || $mode == --diff ]]; then
  patch=${2:-patches/v8.patch}
  if [[ ! -f $patch ]]; then
    echo "Missing V8 patch: $patch" >&2
    exit 1
  fi
  if [[ -s $patch ]]; then
    git -C v8 apply --cached --whitespace=nowarn < "$patch"
  fi
  baseline=$(git -C v8 write-tree)
fi
git -C v8 add -A -- .
case "$mode" in
  --diff) git -C v8 diff --cached "$baseline"; exit ;;
  --snapshot) write_patch; exit ;;
esac

# Export and verification enforce the same scope. Private snapshots and
# review diffs above include even work outside it, e.g. a new source file.
uncovered=$(git -C v8 diff --cached --no-renames --name-only "$pin" -- . ':!BUILD.gn' ':!src')
new=$(git -C v8 diff --cached --no-renames --name-only --diff-filter=A "$pin" -- src \
      ':(exclude,glob)src/compiler/turbolight-*.cc' ':(exclude,glob)src/compiler/turbolight-*.h')
if [[ -n $uncovered || -n $new ]]; then
  echo "V8 files outside the patch scope:" >&2
  [[ -z $uncovered ]] || echo "$uncovered" >&2
  [[ -z $new ]] || echo "$new" >&2
  exit 1
fi
git -C v8 diff --cached --check "$pin"
if [[ $mode == --check ]]; then
  git -C v8 diff --cached --exit-code "$baseline"
  echo "Verified patches/v8.patch against $pin and the V8 checkout"
  exit 0
fi
write_patch > "$scratch/v8.patch"
mv "$scratch/v8.patch" patches/v8.patch
