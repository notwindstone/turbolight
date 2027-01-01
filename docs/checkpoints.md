# Comparison checkpoints

Save a working build before editing the frontend, runtime or V8. Run these
commands from the [configured checkout](../DEVELOPMENT.md).

```sh
python3 scripts/build.py
./tl checkpoint baseline
```

The command prints the saved directory. Use a new name for each checkpoint
or omit the name for a UTC timestamp. Names start with a letter or digit
and may also contain dots, hyphens and underscores. The reserved name
`previous` follows the latest successful save.

The checkpoint command takes the [build lock](../scripts/build.py), previews
both graphs and copies existing outputs without rebuilding. Avoid editing
source files during the copy. If Ninja reports pending work, the command
saves the existing files with a warning and sets `build_current` to false.
This can preserve the last binaries after an edit. The saved source then
may describe a different build. For a reproducible baseline, build first
and save again under a new name.

## Compare a change

After editing and rebuilding, use the named checkpoint to repeat comparisons
even if another save updates `previous`.

```sh
./tl benchmark runtime trees --against baseline --rounds 5 --json build-results/trees.json
./tl benchmark scaling --against baseline --rounds 3 --json build-results/scaling.json
```

The [benchmark drivers](../benchmarks/optimization/README.md#resume-and-compare)
compare complete configurations. For compatible releases the runtime
suite also tests the saved host and runner separately. See
[release verification](verification.md#release-measurements) for the
combined correctness and performance workflow.

## Review V8 changes

```sh
./tl diff
./tl diff baseline
```

The first command compares the V8 checkout to the patch committed in the
parent repository at `HEAD`. The second compares it to the engine sources
saved in `baseline`. Both show changes to individual V8 files, including new
and removed files. Re-exporting `patches/v8.patch` leaves these comparisons
intact. The baseline and checkout must share a V8 pin.

The same commands are available as `python3 scripts/checkpoint.py --diff`
and `python3 scripts/checkpoint.py --diff baseline`. Follow the
[export and verification steps](../DEVELOPMENT.md#exporting-v8-changes)
before committing engine changes.

## What is saved

Each directory under the ignored `build-checkpoints/` contains independent
copies of the following files. Allow about 134 MiB for a typical release.

| Files | Purpose |
| --- | --- |
| `compiler/` | Frontend and installed packages, excluding Bun's generated `.bin` shortcuts |
| `tlcompile`, snapshots and ICU | Host for the saved frontend |
| `dist/` | Matching runner, snapshots and ICU |
| `args.gn`, `manifest.json` | GN arguments, parent and V8 revisions, V8 pin, tool versions, build status and SHA-256 hashes |
| `project.patch` | Parent working files relative to the saved revision, including tracked edits and new non-ignored files under `compiler/`, `runtime/`, `scripts/`, `patches/`, `benchmarks/`, `tl` and `v8-pin.json` |
| `v8.patch` | Actual V8 working files relative to the pin, including non-ignored additions outside the export scope |

Checkpoint creation uses temporary Git indexes. The patches represent the
files on disk and omit staging history. The V8 patch excludes ignored
dependencies and build products. To reconstruct the sources in fresh
checkouts, apply the nonempty parent patch at the recorded revision and
the saved `v8.patch` directly to the clean pinned engine. Applying the
parent repository's exported patch as well would apply the edits twice.

The CLI validates saved files before using a checkpoint. Keep experiment
results outside the saved directory. To run an individual saved compiler
manually, pass its host explicitly and use its matching runner.

```sh
saved="$PWD/build-checkpoints/baseline"
work=$(mktemp -d)
tools/node-v26.15.0-linux-x64/bin/node "$saved/compiler/compile.mjs" \
  --host "$saved/tlcompile" benchmarks/trees/fixture.ts --module run '[]' "$work/demo"
"$saved/dist/tlrun" "$work/demo/app.tli" '[2,0.25]'
```

The expected result is `16.75`.
