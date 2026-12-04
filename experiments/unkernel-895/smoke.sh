#!/bin/bash
# E1/E2 smoke: home, sqlite Store, project, Branch, Sandbox, mount, edit,
# Commit, unmount, remount and read back. Each step timed.
set -u
export LAYERFS_ROOT=${LAYERFS_ROOT:-/data/lfs/root}
L=${L:-/data/lfs/bin/layerfs}
IMAGE=${IMAGE:-}
step() { local t0=$(date +%s%N); "$@"; local rc=$?; echo "STEP rc=$rc ms=$(( ($(date +%s%N)-t0)/1000000 )) :: $*" >&2; return $rc; }
rm -rf "$LAYERFS_ROOT"; mkdir -p "$LAYERFS_ROOT"; chmod 711 "$LAYERFS_ROOT"; chmod 711 /data /data/lfs
mkdir -p /data/lfs/seed && echo seed > /data/lfs/seed/README
step $L home init || exit 1
step $L machine update linux-host --daemon /data/lfs/bin/layerfs-daemon || exit 1
step $L store create st || exit 1
step $L project init st/p /data/lfs/seed || exit 1
step $L branch fork st/p work || exit 1
step $L sandbox create box ${IMAGE:+--image "$IMAGE"} --detail || exit 1
M=$(step $L workspace mount st/p work --sandbox box) || { echo "$M"; exit 1; }
echo "$M"
WS=$(echo "$M" | sed -n 's/.*"workspace": *"\([^"]*\)".*/\1/p')
step $L workspace exec "$WS" 'echo hello > hello.txt; cat README; ls -la' || exit 1
step $L workspace commit "$WS" -m smoke || exit 1
step $L workspace unmount "$WS" || exit 1
M=$(step $L workspace mount st/p work --sandbox box) || { echo "$M"; exit 1; }
WS=$(echo "$M" | sed -n 's/.*"workspace": *"\([^"]*\)".*/\1/p')
step $L workspace exec "$WS" 'cat hello.txt' || exit 1
step $L workspace unmount "$WS" || exit 1
step $L file read st/p work /hello.txt
step $L sandbox remove box
