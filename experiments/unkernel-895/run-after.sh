#!/bin/bash
# After run-all.sh: in-memory data disk (no host flush) for the same cases as
# unkernel-diskstore, then the sampling profiler. One run at a time.
set -u
cd "$(dirname "$0")"; R=results/raw; IMG=state/probe-data.img
CASES="calls create1k create10k" SNAPSHOT=1 node run-unkernel.mjs $IMG $R/unkernel-memdisk.txt > $R/unkernel-memdisk.log 2>&1; echo "unkernel-memdisk exit $?"
node profile.mjs $IMG $R/unkernel-profile.txt > $R/unkernel-profile.log 2>&1; echo "unkernel-profile exit $?"
echo AFTERDONE
