"""Tool locations relative to this checkout, independent of PATH and cwd."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = ROOT / "tools/node-v26.15.0-linux-x64/bin/node"
BUN = ROOT / "tools/bun-linux-x64/bun"
OUT = ROOT / "v8/out/x64.release"
NINJA = ROOT / "v8/third_party/ninja/ninja"
