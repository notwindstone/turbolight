#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
case "$#:${1:-}" in
  0:|1:--check|1:--review|1:--snapshot|2:--diff) ;;
  *)
    echo "usage: bash scripts/export_v8_patch.sh [--check|--review|--snapshot|--diff BASE.patch]" >&2
    exit 2
    ;;
esac
pin=$(python3 -c 'import json; print(json.load(open("v8-pin.json"))["commit"])')
mode=${1:-export}
# Export next to the destination so publication is an atomic rename.
if [[ $mode == export || $mode == --review ]]; then
  scratch=$(mktemp -d "$PWD/patches/.export.XXXXXXXX")
else
  scratch=$(mktemp -d)
fi
trap 'rm -r -- "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"
git -C v8 read-tree "$pin"

write_patch() {
  git -C v8 diff --cached --binary --no-ext-diff --no-textconv --no-color \
    --src-prefix=a/ --dst-prefix=b/ "$pin"
}

apply_patch() {
  if [[ -s $1 ]]; then
    git -C v8 apply --cached --whitespace=nowarn < "$1"
  fi
}

# Apply a baseline to a clean index, even when the checkout is patched.
# Read the working tree into the same temporary index for a source-level
# diff that also covers new files and removed files.
if [[ $mode == --check || $mode == --diff || $mode == --review ]]; then
  patch=${2:-patches/v8.patch}
  if [[ ! -f $patch ]]; then
    echo "Missing V8 patch: $patch" >&2
    exit 1
  fi
  if [[ $mode == --review ]]; then
    cp "$patch" "$scratch/before"
    patch="$scratch/before"
  fi
  apply_patch "$patch"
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
  if ! git -C v8 diff --cached --exit-code "$baseline"; then
    echo "V8 checkout differs from patches/v8.patch. Use ./tl patch to export intentional edits." >&2
    exit 1
  fi
elif [[ $mode == --review && $(git -C v8 write-tree) == "$baseline" ]]; then
  echo "No V8 edits since the last export."
else
  if [[ $mode == --review ]]; then
    git -C v8 diff --cached "$baseline"
  fi
  write_patch > "$scratch/v8.patch"
  # Verify the candidate before touching the parent checkout. A patch that
  # applies but drops part of the working tree must also fail.
  expected=$(git -C v8 write-tree)
  git -C v8 read-tree "$pin"
  apply_patch "$scratch/v8.patch"
  git -C v8 diff --cached --exit-code "$expected"
  if [[ $mode == --review ]] && ! cmp -s "$scratch/before" patches/v8.patch; then
    echo "patches/v8.patch changed during export. Review the changes and retry." >&2
    exit 1
  fi
  mv "$scratch/v8.patch" patches/v8.patch
fi
echo "Verified patches/v8.patch against $pin and the V8 checkout"
