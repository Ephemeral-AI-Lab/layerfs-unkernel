#!/bin/bash
# Why is unkernel slower? Small probes, no LayerFS state; same script in both
# environments, as the ordinary user. Prints: RESULT diag <probe> 1 <ms> <rc>
set -u
DATA=${DATA:-/data}
L=${L:-$DATA/lfs/bin/layerfs}
W=$DATA/lfs/diag; rm -rf "$W"; mkdir -p "$W"; cd "$W"
now() { date +%s%N; }
t() { local p=$1; shift; local t0; t0=$(now); "$@" >/dev/null 2>&1; local rc=$?; echo "RESULT diag $p 1 $(( ($(now)-t0)/1000000 )) $rc"; }

# CPU in user space
t cpu_shell_loop_200k bash -c 'i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done'
head -c 33554432 /dev/zero > zero32m
t cpu_sha256_32m sha256sum zero32m
t cpu_gzip_32m bash -c 'gzip -1 -c zero32m > /dev/null'
# process start: a tiny binary and the 33 MB layerfs CLI
t spawn_true_x50 bash -c 'for i in $(seq 50); do /bin/true; done'
t spawn_layerfs_version_x20 bash -c "for i in \$(seq 20); do '$L' --version; done"
# syscalls
t sys_read64_200k dd if=/dev/zero of=/dev/null bs=64 count=200000
t sys_stat_ext4_10k bash -c 'mkdir s; for i in $(seq 1000); do : > s/f$i; done; for r in $(seq 10); do find s -type f -printf "%s\n"; done'
# disk: buffered writes vs a flush after every 4 KiB write
t disk_write_4k_x200_buffered dd if=/dev/zero of=w.bin bs=4k count=200 conv=notrunc
t disk_write_4k_x200_dsync dd if=/dev/zero of=d.bin bs=4k count=200 oflag=dsync
t disk_fsync_x50 bash -c 'for i in $(seq 50); do echo $i >> f.txt; sync f.txt; done'
cd /; rm -rf "$W"
echo DONE
