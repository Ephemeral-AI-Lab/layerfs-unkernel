# unkernel-895 — LayerFS + SQLite inside an unkernel guest, against Docker arm64

> Spike for Ephemeral-AI-Lab/layerfs#895. No product change. All times are
> diagnostics (one machine, 1–2 samples, caches as setup leaves them).

**Outcome: LayerFS runs unchanged in unkernel (init, mount, edit, Commit,
unmount, remount, read back) once three guest settings are made, but a LayerFS
Sandbox cannot start (the kernel lacks `NF_TABLES_INET`). On a small subset the
guest is a median 10.5× slower than Docker arm64 on the same Mac (range
0.7×–48×). The cost is user-space CPU emulation, spread across SQLite (32 % of
guest CPU), allocation, storage decoding and process start-up; the kernel,
syscalls and host disk flushes are not the bottleneck.**

## Setup

| | unkernel | Baseline |
| --- | --- | --- |
| Host | Apple M3 Max, macOS, Node v24.21.0 | same Mac, Docker Desktop (linuxkit 6.12.76, hardware VM) |
| Runtime | `unkernel@0.3.0-261202-b033dc7`, Linux 7.3.4 in wasm, 4 vCPUs, 3 GiB, JIT on, no network | container `--cpus 4 --memory 3g`, `/dev/fuse`, `SYS_ADMIN` |
| Userland | Debian 13 distro image + `fuse3`, `git` (apt) | **the guest's own root file system**, exported and `docker import`ed (`lfs895-guest-root:trixie`) |
| LayerFS | `fc5fe794c0` (origin/main), release, aarch64-linux-gnu, built with `tools/worktree.py` | same three binaries |
| Store | SQLite on `/data`: ext4 on unkernel's file-backed data disk (sparse 4 GiB) | SQLite on `/data`: ext4 Docker volume |
| Mode | `workspace mount --host` as the ordinary user (the guest is the sandbox) | same |

Guest settings LayerFS needed (none are product changes):
1. `apt install fuse3` — the image has no `fusermount3`.
2. `ln -s /proc/self/mounts /etc/mtab` — without it `fusermount3 -u` fails and
   unmount stops at Detach.
3. An ordinary user: `--host` refuses root. The home must be `o+x` (0711).

Blocked: `sandbox create` stops at Create — *the Sandboxes' firewall table
inet layerfs could not be written*. unkernel's defconfig has `NF_TABLES_IPV4`,
`NFT_NAT`, `NFT_MASQ` but not `NF_TABLES_INET`. Image copy itself worked: a
`docker` host command forwards the guest's Docker calls to the Mac.

## Results (median ms; full table in [results/full-comparison.md](results/full-comparison.md))

| Case | Phase | Docker | unkernel | ÷ |
| --- | --- | ---: | ---: | ---: |
| cycles (×20) | mount / exec / commit / unmount | 13 / 6 / 7 / 11 | 122 / 86 / 124 / 89 | 8–18× |
| calls | file write / read / grep (10k files) | 8 / 3 / 102 | 170 / 48 / 1,823 | 16–21× |
| create1k | exec / **commit** | 190 / 61 | 2,007 / **2,924** | 10.5× / **48×** |
| create10k | exec / **commit** | 2,018 / 580 | 22,534 / **25,626** | 11× / **44×** |
| read10k | walk / read | 544 / 1,262 | 6,131 / 9,175 | 11× / 7× |
| edit100m | seq read 100 MiB / 4 KiB edit Commit | 419 / 12 | 4,714 / 142 | 11× / 12× |
| write100m | exec / commit | 268 / 81 | 1,378 / 644 | 5× / 8× |
| gitstatus | first / second `git status` | 128 / 27 | 1,870 / 402 | 15× |

Whole subset: 16.8 s in Docker, 216 s in unkernel. Store bytes match (110 MB both).
Boot 0.45 s; Node peak RSS 1.4 GB.

## Why it is slower ([results/diag-comparison.md](results/diag-comparison.md), [results/profile.txt](results/profile.txt))

| Probe | Docker | unkernel | ÷ | Reading |
| --- | ---: | ---: | ---: | --- |
| 64 B `read` ×200k | 69 | 114 | 1.7× | syscalls and kernel ≈ native |
| gzip 32 MiB | 106 | 279 | 2.6× | hot loops JIT well |
| sha256 32 MiB | 19 | 196 | 10× | |
| bash loop 200k | 341 | 13,755 | 40× | branchy code is worst |
| `layerfs --version` ×20 | 30 | 372 | 12× | 18.6 ms per start of the 33 MB PIE |
| 4 KiB write + flush ×200 | 160 | 1,927 | 12× | ~9.6 ms per flush (host `F_FULLFSYNC`) |

- **Flushes ruled out:** the same cases with the data disk in snapshot mode
  (writes in memory, no host flush) are within 0–20 % — including the 44×
  Commit. 686 flushes in the 216 s run.
- **JIT:** off makes process start *faster* (245 vs 372 ms for 20 starts:
  compile cost is wasted on short processes) but LayerFS calls no faster
  (`file grep` 2.8× slower). Counters: 22,417 blocks compiled, 20,594 freed.
- **Profile** (42 s of read10k + create1k + calls; 4 CPUs mostly idle: the path
  is serial). User time by process: FUSE threads `fuser-0/1` 55 %, `layerfs`
  CLI processes 30 %, Commit thread 6 %. Kernel time is 10 % of busy samples.

| Share of guest user CPU | Bucket |
| ---: | --- |
| **32.0 %** | SQLite (`sqlite3VdbeExec`, B-tree, rusqlite statement cache), in daemon and CLI |
| 7.8 % | glibc malloc/free internals |
| 7.5 % | content tree / VFS lookups |
| 6.4 % | `layerfs_storage` decode/read (`framed_record`) |
| 5.9 % | Rust alloc/collections |
| 5.3 % | metrics and timing per DB operation (`DatabaseWork::accumulate/since`, `metrics::query`, `Timespec::now`) |
| 4.9 % | memcpy/memset |
| 4.0 % | dynamic loader and PLT stubs (start-up of each process) |
| 3.5 % | FUSE request path |
| 1.6 % | outlined atomics (`__aarch64_ldadd8_*`) |
| 1.4 % | BLAKE3 — the **portable** implementation (`blake3::portable::compress_in_place`) |
| 0.9 % (18 % of instructions) | `layerfs_storage::pack::layout::record_range` |

## Files

`guest.mjs` boot and exec helpers · `bench.sh` the subset (runs unchanged in
both) · `run-unkernel.mjs`, `run-docker.sh` runners · `diag.sh` probes ·
`profile.mjs` profiler run · `summarize.py` tables · `export-root.mjs` guest
root → Docker image · `run-all.sh` the sequence used · `results/raw/` raw
outputs (ignored).

Reproduce: `npm install`, copy the three binaries into `bin/`, then
`node run-unkernel.mjs state/data.img` and `./run-docker.sh` (the guest needs
`fuse3`: one boot with `NET=1 node gsh.mjs state/data.img -c 'apt-get update && apt-get install -y fuse3 git'`).
