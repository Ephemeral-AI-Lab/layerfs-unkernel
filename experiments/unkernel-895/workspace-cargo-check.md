# Checking the whole LayerFS workspace in Chrome

> **Status:** Research; informative and not a product contract. Measured
> 2026-12-05 Singapore time on the M3+4 browser prototype.

A Chrome-hosted Linux guest completed `cargo check --workspace` in
**153.3 s** after a one-line edit to `layerfs-cli` with a seeded Cargo
`target/`. The command covered all **25 workspace members**. An
empty-target attempt and an earlier seeded-target attempt reached their
94 s cutoffs. The result supports using browser Bash for source work and
keeping whole-workspace builds and integration tests on a native Linux
runner for now.

## Setup

The host was an Apple M3 Max with 36 GiB of RAM, macOS 26.4.1, and
headless Chrome `158.0.8127.108`. The unkernel Linux guest used version
`0.3.0-261202-b033dc7`, ARM64 JIT, four guest CPUs, and 3,072 MiB of guest
RAM. LayerFS ran as `wasm32-wasip1-threads` with a 1,024 MiB linear-memory
cap and a 32-worker pool. The guest read source and wrote Cargo output
through the LayerFS FUSE mount. LayerFS stored the overlay and local
SQLite Store in OPFS.

The ARM64 Rust 1.85.1 toolchain and preseeded offline registry came from a
read-only disk. In the seeded cases, a native ARM64 Docker build prepared
**552,800,862 bytes** of apparent `target/` contents. The harness copied
and committed that target and the source before appending a comment to
`api/crates/layerfs-cli/src/main.rs`. Each attempt opened a fresh Chrome
profile. Host cache residency was unverified.

Inside the guest, the harness set `CARGO_INCREMENTAL=0` and pointed
`CARGO_TARGET_DIR` at `target/` on the mount. It ran:

```sh
cargo check --workspace --offline --locked -j 2 --message-format=json-render-diagnostics
```

The Cargo phase begins before launching the guest command. Source copy,
cache copy, and the initial LayerFS Commit are separate phases. Chrome
DevTools identified the renderer, and the host sampled its RSS every
200 ms. The guest sampled Linux `MemAvailable` every second. The LayerFS
runtime sampled wasm linear memory separately from renderer RSS.

## Results

| Cargo target | Cargo phase wall | Exit | Packages that reused artifacts | Packages that produced new artifacts | Peak renderer RSS | Peak LayerFS linear memory | Host 1-minute load at start |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Empty target, preseeded registry | 94.1 s | 124, cutoff | 0 | 9 | 1,786 MiB | 76.7 MiB | 8.06 |
| Seeded target, one CLI edit | 94.1 s | 124, cutoff | 174 | 2 | 2,105 MiB | 107.8 MiB | 9.27 |
| Seeded target, one CLI edit, 240 s cutoff | **153.3 s** | **0** | 174 | 5 | **2,961 MiB** | **108.3 MiB** | 5.41 |

One package can emit both fresh and rebuilt artifacts for different
Cargo targets. The counts come from Cargo's `compiler-artifact` events.
The successful run also emitted `build-finished` with `success: true`.
A first seeded attempt stopped in setup because the harness copied the
cache one directory too deep. It never launched Cargo. The receipt is
retained below.

The empty-target run left **53,507,806 bytes** across 114 target files
at the cutoff. In that run, copying the 223 MiB source snapshot took
**6.15 s** and committing it took **4.29 s**. The successful seeded run
copied its source in **6.60 s**, copied the prepared target in **4.41 s**,
and committed both in **8.51 s**. Its post-check Commit took **0.077 s**
and added **4,191 bytes** of stored content and **2,108 bytes** of
metadata. The guest then read the CLI edit back through the mount.

The successful Cargo phase used **224.6 renderer CPU-seconds** and had
at least **2,694 MiB** of guest `MemAvailable` at the sampled points.
Chrome renderer RSS includes the guest, the browser runtime, workers,
and LayerFS. LayerFS's sampled live wasm allocations peaked at
**80.6 MiB** during the same phase, inside its **108.3 MiB** linear-memory
high-water mark. Those figures describe a single renderer and one
Workspace. Concurrent browser builds and long-duration retention remain
open.

## Interpretation

The empty-target run refused normal unmount because its partial output
was still uncommitted. The 94 s seeded run discarded its partial changes
and detached.

The completed run shows that Cargo can reuse a native-prepared target
through the browser mount and complete a workspace-wide check. After that check,
the guest bind mount refused normal unmount with `target is busy`. The
runner closed Chrome and removed its throwaway profile. The cause of the
busy bind mount was unresolved, and graceful teardown remains open for
this run.

These are exploratory runs under normal host load. Each row represents
one attempt, with no paired native timing. Cargo checked the whole
workspace's default targets. Full builds, linking the product binaries,
and running the native integration suite are outside this experiment.
See the [M3+4 file benchmarks and acceptance checks](../../docs/unkernel/measurements.md).

## Source and retained evidence

| Input | Identity |
| --- | --- |
| LayerFS source mounted by Cargo | `1262d4a40aaddbea814c01e30c1ca5b05824ab88bd571d5404a3d635e8f942d547` |
| Rust source used to build the browser LayerFS module | `12c2676c342b7c30540cb7aacda190b8031050493947dabdbbe1a9083fa6751b31` |
| fuser | `1289670097dc71a4496801b5cd0aaf350ca9cfd27c65a64fb31ffb6f496c72afdb` |
| Browser module SHA-256 | `cdcfee91391c4520265bcf9b1f20fd202988d25a1f0c93ba9531ea418dc2a186` |
| M2 relay SHA-256 | `445cefd0049fc98f4fb61daa01a64e9af110144b82a234a313ee5ef3954726eb` |
| Seeded Cargo target disk SHA-256 | `aad5fdb1a982abcbc6b1b45eab8672706f3c0f5562c4cbba31e808b9d26e0638` |

The lab keeps its inputs, harness, and logs under
`unk-lab/scratch/m34/workspace-bench/`. The browser runtime source is on
the lab's `unk/layerfs m34` Branch. Each receipt below is relative to
`unk-lab/state/results/` and contains phase timings, memory samples,
Cargo output, and the outcome for that attempt.

| Attempt | Lab receipt | Receipt SHA-256 |
| --- | --- | --- |
| Empty target | `m34-lead-workspace-check-1.json` | `655d0541009e06f8113ac0b7d17d8b554756a4dd9b2bfba8c82b194daa0f7313` |
| Seeded target, setup failure | `m34-lead-workspace-warm-1.json` | `031be869cc5e06e8cdae09bc0ce8f1949c0675afd6b1061127f095c677577c6e` |
| Seeded target, 94 s cutoff | `m34-lead-workspace-warm-2.json` | `ad3fc50ecc4e454b97b84b3ca1f81a50784ac8302b85c5ae6220898fdcfcae12` |
| Seeded target, 240 s cutoff | `m34-lead-workspace-long-1.json` | `ad05f148e492ce5f39ba337c5d14b0189fdc390d6ac07f1cfe669bbc8f26f889` |
