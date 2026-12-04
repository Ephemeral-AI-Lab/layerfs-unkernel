#!/bin/bash
set -u
export LAYERFS_ROOT=${LAYERFS_ROOT:-/data/lfs/root}
L=${L:-/data/lfs/bin/layerfs}
step() { local t0=$(date +%s%N); "$@"; local rc=$?; echo "STEP rc=$rc ms=$(( ($(date +%s%N)-t0)/1000000 )) :: $*" >&2; return $rc; }
rm -rf "$LAYERFS_ROOT"; mkdir -p "$LAYERFS_ROOT"; chmod 711 "$LAYERFS_ROOT"
mkdir -p /data/lfs/seed && echo seed > /data/lfs/seed/README
step $L home init || exit 1
step $L machine update linux-host --daemon "$(dirname $L)/layerfs-daemon" || exit 1
step $L store create st || exit 1
step $L project init st/p /data/lfs/seed || exit 1
step $L branch fork st/p work || exit 1
step $L workspace mount st/p work --host --json || exit 1
step $L workspace exec host:work 'echo hello > hello.txt; cat README; ls -la' || exit 1
step $L workspace commit host:work -m smoke || exit 1
step $L workspace unmount host:work || exit 1
step $L workspace mount st/p work --host || exit 1
step $L workspace exec host:work 'cat hello.txt' || exit 1
step $L workspace unmount host:work || exit 1
step $L file read st/p work /hello.txt
