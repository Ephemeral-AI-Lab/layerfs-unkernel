# LayerFS on unkernel (#895): measurements and ranked optimization plan

**Outcome: LayerFS 2.0 runs in an unkernel guest with a SQLite Store (init, mount, edit, Commit, unmount, remount all work), at a median 10.5× the time of the same binaries in Docker linux/arm64 on the same Mac. The cost is emulated user-space CPU, not the wasm kernel, the disk or SQLite placement. The largest fixable pieces are one CLI process per call (PIE code decoded again each time) and the daemon's per-FUSE-request work.**

All times are diagnostics: one Mac (M3 Max), 1–2 samples per row, caches as setup leaves them. Identical unkernel runs differ by up to ±20–30% per phase, so only effects clearly above ~1.3× count.

## Setup

| Item | Value |
| --- | --- |
| LayerFS | `fc5fe794c0` (origin/main, 2026-12-03), release build for aarch64-linux-gnu from worktree `layerfs-unkernel` (branch `unkernel-spike-895`), unstripped |
| unkernel | npm `unkernel@0.3.0-261202-b033dc7`, Node 24.21.0, Debian 13 guest, 4 vCPUs, 3 GiB, 4 GiB sparse data disk (`/data`, ext4), no network during runs |
| Baseline | Docker Desktop (linuxkit 6.12.76), linux/arm64 container with the **guest's own root file system** (exported from the guest, `docker import`), `--cpus 4 --memory 3g`, `/data` on an ext4 volume |
| Store | SQLite on `/data` in both; LayerFS opens it WAL / `synchronous=NORMAL` |
| Mode | `workspace mount --host` as an ordinary user (see Limits: a Sandbox cannot start in the guest yet) |
| Harness | [bench.sh](bench.sh) (same script in both), [diag.sh](diag.sh), [profile.mjs](profile.mjs); raw output in `results/raw/` (ignored) |

Guest setup LayerFS needed beyond the stock unkernel Debian image: `apt install fuse3` (no `fusermount3`), `ln -sf /proc/self/mounts /etc/mtab` (unmount fails at Detach without it), `machine update linux-host --daemon …`, a home directory others can traverse (`chmod 711`, not 0700), and `--host` mounts as a non-root user.

## Results: unkernel vs Docker arm64

Median ms per phase (2 samples; `cycles` over 20, `calls` over 3–10 calls).

| Case | Phase | Docker | unkernel | Ratio |
| --- | --- | ---: | ---: | ---: |
| calls (Store calls, no FUSE) | file write (1 Commit each) | 8 | 170 | 21× |
| | file read | 3 | 48 | 16× |
| | file grep (10k files) | 102 | 1,823 | 18× |
| | commit list | 4.5 | 57 | 13× |
| cycles (one Branch, 10 cycles) | mount / exec / commit / unmount | 13 / 6 / 7 / 11 | 122 / 86 / 124 / 89 | 8–18× |
| create1k | exec / commit | 190 / 61 | 2,007 / 2,924 | 11× / **48×** |
| create10k | exec / commit | 2,018 / 580 | 22,534 / 25,626 | 11× / **44×** |
| read10k | walk (find) / read all (cat) | 544 / 1,262 | 6,131 / 9,175 | 11× / 7× |
| edit100m | seq read 100 MiB / 4 KiB edit + commit | 419 / 12 | 4,714 / 142 | 11× / 12× |
| write100m | exec (write 100 MiB) / commit | 268 / 81 | 1,378 / 644 | 5× / 8× |
| gitstatus (1k-file repo) | first / second `git status` | 128 / 27 | 1,870 / 402 | 15× |
| (no LayerFS) | same commands on plain ext4 | — | — | 1.8–19× |

Median over 39 phases: **10.5×** (min 0.7×, max 47.9×). Store size equal (110 MB both).

## Diagnosis: what is and is not the cause

| Suspect | Test | Result |
| --- | --- | --- |
| Host flushes (`fdatasync` = `F_FULLFSYNC` on macOS, on CPU 0's thread) | Same cases with the data disk in memory (`openDisk(…, {snapshot: true})`) | **Ruled out.** Median 1.0×; create10k Commit 21.7 s vs 23.0 s. 290–686 flushes per run. |
| Where SQLite lives | Store on `/data` ext4 (not overlay root or tmpfs); WAL/NORMAL | Correct placement; covered by the row above |
| The wasm kernel | Profiler: kernel vs user samples | **Not the cause.** Kernel ≈ 9% of busy samples; raw syscalls 1.3–1.7× native |
| Emulated user CPU | diag probes, plain ext4 rows | **Main cause.** Shell loop 37–40×, sha256 10×, gzip 2.3×; plain bash file creation 10× with no LayerFS |
| PIE CLI decoded again per process | Guest ASLR off (`kernel.randomize_va_space=0`): same load base each run | **Confirmed.** `layerfs --version` ×20: 372 → 206 ms (153 ms with 1 vCPU); short calls (mount, unmount, exec, commit list, file read) 20–30% faster; long daemon work unchanged |
| JIT | JIT off | Short calls slightly *faster* without it (spawn ×20: 245 vs 372 ms); long loops need it (grep 2.8×, gzip 5×). Blocks compile only after 2^17 interpreted instructions, so start-up code never reaches the JIT |
| vCPU count | 1 vs 4 vCPUs | Neutral within noise (device I/O is serialised on CPU 0; code caches are per CPU) |

**Profile** (unkernel sampling profiler, read10k + create1k + calls, 41.7 s, symbols from the unstripped binaries):

- By process: daemon FUSE threads (`fuser-0/1`) **51%** of user time, `layerfs` CLI processes **27%** (29 processes, several running SQLite in the CLI), Commit thread 5%.
- Flat profile, top symbol 4.3%. Groups: glibc malloc/free/morecore ≈ **9%**; libc memcpy/string (stripped local symbols) ≈ 4%; SQLite (CLI + daemon) ≈ **13%**; LayerFS per-request metrics (`DatabaseWork::accumulate/since`, `metrics::query`) plus outline atomics `__aarch64_ldadd8_*` ≈ **3%**, at 5–11× the time per instruction of average code; PLT stubs and `ld.so` ≈ 2.5%.
- BLAKE3 runs `blake3::portable`, not its NEON path.

## Ranked optimization plan

Effects marked *measured* come from the runs above; others are estimates to verify.

### Tier 1: architecture (largest)

1. **Stop starting a `layerfs` process per operation.** The CLI is 27% of user time. A no-op call costs 90–130 ms in the guest; fork+exec of a tiny binary costs about 1 ms. Send Store calls and Workspace exec/commit/mount to a long-lived process (the daemon, or a persistent SDK/CLI session) over its socket, and keep a small client for the shell. *Expected:* per-call floor from ~100 ms to a few ms plus the real work. This hits `calls`, `cycles` and every mount/unmount/commit. It also helps native hosts, a little.
2. **Cut the daemon's work per FUSE request** (51% of user time, ~300 µs per request).
   - Fewer requests for metadata: readdirplus on every directory read, negative-entry caching (`ino=0` with a TTL), `FOPEN_KEEP_CACHE` / `FOPEN_CACHE_DIR`, `FUSE_CACHE_SYMLINKS`, and TTLs much longer than today's 60 s with explicit `notify_inval_*` (LayerFS knows when content changes). *Expected:* a 10k-file walk from ~10k lookup/getattr requests to tens of READDIRPLUS replies.
   - Less work per request: the metrics accounting on every request (atomics plus timer calls) and allocation churn on the hot path.
3. **FUSE passthrough for file data** (Linux ≥ 6.9; the guest runs 7.3; `fuser` ≥ 0.16 has `open_backing`). After OPEN, reads, writes and mmap go to a backing file in the guest kernel, never through the emulated daemon. Sequential read is 11× today, and that cost is the daemon copying every byte (800 requests × 300 µs explains only 0.24 s of 4.7 s). Limits: needs a real backing file holding the whole content, `CAP_SYS_ADMIN`, and it cannot be combined with `--writeback`. A design question for how Workspaces store file content.
4. **Longer term: run the daemon outside the emulated CPU.** virtio-fs carries the FUSE protocol over a virtqueue. A virtio-fs device in the Node host, with the daemon running natively, would make every FUSE request native-speed. This is the only option that removes the emulation cost from the data path. It needs `CONFIG_VIRTIO_FS` and a device in unkernel, plus a virtio-fs transport in LayerFS (`fuse-backend-rs` has one; `fuser` does not). It changes the #895 premise ("the guest runs the unchanged daemon"), so it is an owner decision.

### Tier 2: build and code changes (cheap to try)

5. **Non-PIE (static) build** for the guest bundle: `-C relocation-model=static` with `+crt-static` (or musl + a better allocator). kwemu keeps decoded and compiled code at absolute addresses, so a binary at a fixed address reuses it across processes. *Measured proxy* (ASLR off): CLI start 1.8×, short calls 20–30%. Static linking also removes the PLT and `ld.so` costs (2.5%). Watch for rust-lang/rust#95926 (aarch64 static-pie).
6. **Inline LSE atomics:** build with `-C target-feature=+lse` so atomics are single instructions instead of the `__aarch64_ldadd8_*` outline helpers. kwemu implements LSE, and these helpers run at 5–11× the average cost per instruction.
7. **Allocator:** glibc malloc/free/morecore is ~9%. Try mimalloc or jemalloc in the daemon and CLI.
8. **BLAKE3 NEON:** enable the `blake3` crate's `neon` feature on aarch64; today it runs `portable`. Matters for large-file Commit (write100m Commit 8×).
9. **Find the small-file Commit cost** (37–48×, the worst ratio, and CPU-bound since flushes are ruled out). Next measurement: profile create10k Commit on its own. Suspects: per-file SQLite inserts and B-tree rebalancing (`balance_nonroot`, `sqlite3BtreeInsert` appear in the CLI), allocation churn, per-file hashing setup.
10. **Smaller code:** `lto = "fat"`, `codegen-units = 1`, `panic = "abort"` for the guest bundle; measure opt-level 3 vs `s`. Less code to decode; effect unmeasured.
11. **Less start-up work in the CLI:** answer `--version`/help before building the full command tree, and initialise tracing and config lazily. Smaller once item 1 lands.

### Tier 3: upstream unkernel requests

12. **`CONFIG_NF_TABLES_INET`**, so LayerFS Sandboxes can start: today `sandbox create` stops at "table inet layerfs could not be written". The alternative, writing the Sandbox firewall rules in the `ip` family, is a LayerFS product decision.
13. **`fuse3` and `/etc/mtab` in the Debian image** (two setup steps every FUSE user needs).
14. **A decode cache that does not depend on the load address** (keyed by file + offset), so PIE binaries and shared libraries reuse work across processes. kwemu's notes considered and rejected this because their non-PIE workloads did not need it; a PIE Rust CLI is the case their test did not cover. A bigger JIT cache or lower threshold would not help (their measurements).

### Not worth pursuing

Relaxing disk flushes, moving the SQLite Store, a bigger JIT pool, a lower JIT threshold, changing the vCPU count, FUSE over io_uring (syscalls are already near native, and `fuser` does not support it).

## Realistic target

Items 1 and 5 should bring short calls from ~100 ms toward ~10–20 ms. FUSE-heavy work (walks, reads, small-file Commit) stays near 7–11× unless the daemon leaves the data path (items 3–4) or Commit is made cheaper (item 9). Parity with Docker is not reachable while LayerFS code runs on the emulated CPU.

## Limits

- `--host` mounts, not Sandboxes (the guest kernel lacks `NF_TABLES_INET`). The Docker baseline uses the same mode.
- One host, few samples, warm caches; numbers are diagnostics, not qualified results. Docker's `nproc` reports 8 under a 4-CPU quota.
- The Docker baseline's disk does not flush to the Mac disk the way unkernel's does; the in-memory disk run shows this does not change the comparison.
- Browser hosts, the `cloudflare` Store, Sandbox namespaces, disks over 4 GiB (unkernel#137) and snapshots were not tested.

## Reproduce

```bash
cd ~/Ephemeral-AI-Lab/layerfs-unkernel/experiments/unkernel-895
npm install                                   # unkernel 0.3.0-261202-b033dc7
node probe.mjs state/data.img                 # E0 checks; first run downloads Debian (78 MB)
SAMPLES=2 node run-unkernel.mjs state/data.img results/raw/unkernel.txt
SAMPLES=2 ./run-docker.sh results/raw/docker.txt
python3 summarize.py results/raw/docker.txt results/raw/unkernel.txt
```

`bin/` must hold the aarch64-linux-gnu `layerfs`, `layerfs-daemon` and `layerfs-sandbox-helper` (built with `tools/worktree.py cargo --platform linux`), and the data image needs `fuse3` and `git` installed once (`NET=1 node gsh.mjs …`). The Docker baseline image comes from `node export-root.mjs state/data.img state/guest-root.tar && docker import --platform linux/arm64 state/guest-root.tar lfs895-guest-root:trixie`. Variants: `JIT=0`, `CPUS=1`, `SNAPSHOT=1`, `ROOTPREP='sysctl -w kernel.randomize_va_space=0'`, `SCRIPT=diag.sh`; `node profile.mjs <img> <out.txt>` for the profile.

## Follow-up: does the LayerFS engine compile to wasm? (2026-12-04)

Idea: compile the LayerFS engine to wasm so it runs on V8 at near-native speed on the host side of unkernel, and serve the Workspace into the guest through unkernel's `Fs` mount hook, instead of emulating the aarch64 daemon. Check: `cargo check --target wasm32-wasip1 -p <crate>` for each core/engine crate, directly on this worktree's registered cargo home and target (the launcher refuses `--target`; run with the owner's approval). Script: [wasm-check.sh](wasm-check.sh); logs in `results/wasm/` (ignored).

| Crate | Result | What blocks it |
| --- | --- | --- |
| layerfs-content, -history, -protocol, -vfs, -telemetry, -overlay, -os, -fuse | **compiles** (1.85.1) | — (fuse and os compile because their Linux code is `cfg`-gated, not because they work) |
| layerfs-storage | **compiles** with a wasm-capable C compiler | `zstd-sys` C code: Apple clang has no wasm backend; Homebrew `llvm@21` clang works (`CC_wasm32_wasip1`) and zstd ships its own `wasm-shim` headers |
| layerfs-persistence, -project, -store-service, -daemon | fail | (1) `wasip2` needs rustc ≥ 1.87 (repo pins 1.85.1); with 1.96: (2) the PostgreSQL client stack: `postgres`/`tokio-postgres` → `native-tls` → `openssl-sys`, and tokio's `net` feature (wasm supports only `sync, macros, io-util, rt, time`) |
| layerfs-nfs | fails | `std::os::unix` and `FileExt::read_at`; not needed on wasm |

Not yet proven: SQLite on wasm. `layerfs-overlay` enables rusqlite's `bundled` feature only on Linux and macOS, so on wasm it expects a system `libsqlite3`; a check does not link, so this was not exercised. A real build needs SQLite compiled for wasm (wasi-sdk sysroot, or a wasm SQLite crate), plus a VFS for the browser (OPFS).

**Reading:** the content model (about 77k lines: content, history, protocol, vfs, storage) compiles to wasm today. What stops the Store layer is the PostgreSQL client, which a SQLite-only wasm build does not need. That needs a `postgresql` cargo feature on layerfs-persistence (default on), a toolchain ≥ 1.87 for the wasm build, and a wasm SQLite. Then the remaining work is what a wasm engine has instead of FUSE: an `Fs` adapter for unkernel's 9p mounts, and threads (plain `wasm32-wasip1` has no `std::thread::spawn`; `wasm32-wasip1-threads` or a single-threaded engine).
