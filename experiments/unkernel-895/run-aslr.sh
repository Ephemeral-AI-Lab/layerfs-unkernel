#!/bin/bash
# kwemu decodes a PIE binary again at each new load base, and keeps one code
# cache per CPU (unkernel .agents/a64/performance.md). Test without a rebuild:
# guest ASLR off (same base every run), 1 CPU, and both. Waits for run-after.sh.
set -u
cd "$(dirname "$0")"; R=results/raw; IMG=state/probe-data.img
NOASLR='sysctl -w kernel.randomize_va_space=0'
for v in "aslr0:$NOASLR:4" "cpu1::1" "aslr0-cpu1:$NOASLR:1"; do
  name=${v%%:*}; rest=${v#*:}; prep=${rest%:*}; cpus=${rest##*:}
  SCRIPT=diag.sh CPUS=$cpus ROOTPREP="$prep" node run-unkernel.mjs $IMG $R/unkernel-diag-$name.txt > $R/unkernel-diag-$name.log 2>&1; echo "diag-$name exit $?"
  CASES="calls cycles create1k read10k" CPUS=$cpus ROOTPREP="$prep" node run-unkernel.mjs $IMG $R/unkernel-$name.txt > $R/unkernel-$name.log 2>&1; echo "bench-$name exit $?"
done
echo ASLRDONE
