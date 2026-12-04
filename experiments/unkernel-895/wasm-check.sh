#!/bin/bash
# cargo check every core/engine crate for wasm32-wasip1, one at a time.
# tools/worktree.py refuses --target, so (with the owner's approval) cargo runs
# directly on this worktree's registered resources: its private macOS cargo
# home and its own target, offline and locked.
set -u
cd "$(dirname "$0")/../.."
OUT=experiments/unkernel-895/results/wasm; mkdir -p "$OUT"
export CARGO_HOME=/Users/yifanxu/.cache/layerfs-worktrees/layerfs-unkernel-repo-a3ce7d38f67e/cargo-home-macos
export CARGO_TARGET_DIR=$PWD/target
for d in core/crates/* engine/crates/*; do
  c=$(basename "$d")
  cargo +1.85.1 check --offline --locked --target wasm32-wasip1 -j 6 -p "$c" > "$OUT/$c.log" 2>&1
  if [ $? -eq 0 ]; then echo "$c OK"; else
    n=$(grep -c '^error' "$OUT/$c.log"); first=$(grep -m1 -E '^error' "$OUT/$c.log" | cut -c1-150)
    echo "$c FAIL errors=$n first: $first"; fi
done
echo WASMDONE
