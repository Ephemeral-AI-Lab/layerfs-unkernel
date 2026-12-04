#!/bin/bash
# Full subset + diagnostics, one at a time so runs never share the CPU.
set -u
cd "$(dirname "$0")"; R=results/raw; IMG=state/probe-data.img
SAMPLES=2 node run-unkernel.mjs $IMG $R/unkernel-full.txt > $R/unkernel-full.log 2>&1; echo "unkernel-full exit $?"
SAMPLES=2 ./run-docker.sh $R/docker-full.txt > $R/docker-full.log 2>&1; echo "docker-full exit $?"
SCRIPT=diag.sh node run-unkernel.mjs $IMG $R/unkernel-diag.txt > $R/unkernel-diag.log 2>&1; echo "unkernel-diag exit $?"
SCRIPT=diag.sh ./run-docker.sh $R/docker-diag.txt > $R/docker-diag.log 2>&1; echo "docker-diag exit $?"
SCRIPT=diag.sh JIT=0 node run-unkernel.mjs $IMG $R/unkernel-diag-nojit.txt > $R/unkernel-diag-nojit.log 2>&1; echo "unkernel-diag-nojit exit $?"
CASES="calls create1k" JIT=0 node run-unkernel.mjs $IMG $R/unkernel-nojit.txt > $R/unkernel-nojit.log 2>&1; echo "unkernel-nojit exit $?"
RAMPREP='set -e; mkdir -p /mnt/ram; truncate -s 1200M /tmp/ram.img; mkfs.ext4 -q -F /tmp/ram.img; mount -o loop /tmp/ram.img /mnt/ram; mkdir -p /mnt/ram/lfs/bin; cp /opt/lfs-bin/* /mnt/ram/lfs/bin/; chown -R user:user /mnt/ram/lfs; chmod 711 /mnt/ram'
CASES="calls create1k create10k" ROOTPREP="$RAMPREP" DATA=/mnt/ram node run-unkernel.mjs $IMG $R/unkernel-ramstore.txt > $R/unkernel-ramstore.log 2>&1; echo "unkernel-ramstore exit $?"
CASES="calls create1k create10k" node run-unkernel.mjs $IMG $R/unkernel-diskstore.txt > $R/unkernel-diskstore.log 2>&1; echo "unkernel-diskstore exit $?"
echo ALLDONE
