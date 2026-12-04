# LayerFS on unkernel benchmarks and findings

> **Status:** Research. These results describe the measured #895
> prototype and its test setups.

The original spike established that LayerFS could mount and commit inside
unkernel, but its ARM64 daemon paid the guest emulator's CPU costs.
Moving the server outside the guest made it practical to keep Linux FUSE
and still serve Workspaces from a browser tab.
[Architecture and the shift out of emulation](README.md#from-an-emulated-daemon-to-browser-wasm)

## How to read the milestone ratios

| Milestone | Measured path | Time relative to its Docker ARM64 baseline |
| --- | --- | ---: |
| M0 | ARM64 LayerFS daemon inside the unkernel guest | 10.5× median on the spike subset |
| M1 | Early relay path, with unkernel and native LayerFS co-located in Docker | 2.73× on the accepted comparison |
| M2 | Updated relay and native LayerFS co-located in Docker | 2.74× median across nine file phases |
| M3+4 | LayerFS wasm in Chrome with OPFS, against Docker built from the same Rust source | **1.89×** median across nine file phases |

The M0 spike profiled a subset of reads, creates, and CLI calls. SQLite
accounted for **32% of sampled guest userspace CPU** in that profile.
Allocation, object decoding, and repeated CLI startup also appeared in
the samples. M2 showed that moving the server outside ARM64 emulation
could remove much of that cost while preserving the guest's FUSE mount.
[Original spike methods, diagnostics, and results](../../experiments/unkernel-895/README.md)

Each milestone ratio uses its own Docker denominator. Comparing the
archived M2 and M3+4 data phase by phase, M3+4's Docker medians were
**36% slower** at the median phase, and Chrome's absolute medians were
**5% slower** than the M2 relay arm at the median phase. Chrome improved
the full read of 10,000 files from **5.24 s to 3.54 s** in that historical
comparison. The 100 MiB write went from **0.52 s to 1.07 s**. The
campaigns used different source revisions and host loads. The 1.89×
result establishes the browser gate for its own run.
[Source and evidence](#source-and-evidence)

## Browser file operations

The M3+4 file benchmark alternated three Docker runs and three Chrome
runs on the same Mac. Docker ran Linux ARM64 with four CPUs and 3,072 MiB
of memory. Chrome ran four guest CPUs and 3,072 MiB of guest RAM. Native
and wasm binaries were built from the same LayerFS Rust source. Each arm
started each sample with a fresh environment and Store. The Mac's
one-minute load ranged from 16.63 to 36.81 across the six samples.

| File phase | Docker median (ms) | Chrome median (ms) | Chrome / Docker |
| --- | ---: | ---: | ---: |
| Create 1,000 files | 397 | 1,067 | 2.69× |
| Create 10,000 files | 3,583 | 7,305 | 2.04× |
| Walk 10,000 files | 258 | 477 | 1.85× |
| Read 10,000 files | 2,438 | 3,536 | 1.45× |
| Sequential read of 100 MiB | 777 | 1,757 | 2.26× |
| Edit 4 KiB in the 100 MiB file | 12 | 17 | 1.42× |
| Write 100 MiB | 405 | 1,073 | 2.65× |
| First Git status | 309 | 583 | 1.89× |
| Second Git status | 29 | 51 | 1.76× |

The median of those nine ratios was **1.89×**, under the **3.0×** gate.
The separate Commit diagnostic was **2.26×** at the median of five cases,
above its **2.0×** diagnostic target.

## Memory and CPU

A separate campaign followed the same Chrome renderer from page load,
through guest boot and workload, to teardown. There were three alternating
runs per filesystem path. The common workload copied a **4,229-file**
repository, walked and read every file, and ran Git status. The Mac's
one-minute load ranged from 8.85 to 13.59. Values at idle summarize
2.5-second sampling windows. Workload values are medians of sampled
per-run peaks.

| Stage | Guest ext4 renderer RSS | LayerFS renderer RSS |
| --- | ---: | ---: |
| Chrome page before guest boot | 89 MiB | 89 MiB |
| unkernel booted and idle | 373 MiB | 380 MiB |
| Target ready and idle | 387 MiB | 593 MiB |
| Copy, walk, read, and Git workload peak | 1,499 MiB | 1,452 MiB |
| Idle window after teardown | 1,159 MiB | 1,291 MiB |

At mounted idle, LayerFS added a median **206 MiB** of renderer RSS
across the paired runs. Its own wasm linear memory peaked at **76.6 MiB**
including Commit, with **42.8 MiB** peak live allocations. Starting the
LayerFS runtime and its 32-worker pool after fixture setup added about
126 MiB to renderer RSS. One mount used seven pool slots at idle, and
the run peaked at nine in use.

The matched operations used **19.88 renderer CPU-seconds** through LayerFS
and **8.93** through guest ext4. That measurement covers each full
renderer path, including guest work. The workload peak ranges overlapped,
at **1,050–1,591 MiB** for ext4 and **1,387–1,507 MiB** for LayerFS.
The ext4 control retained writes to its HTTP-backed guest disk in tab
memory. LayerFS wrote its overlay to OPFS. A disk-backed ext4 control
would help isolate the filesystem service's contribution to the peak.

The earlier **4 GiB write** kept LayerFS's linear memory at **45.75 MiB**
throughout. That result shows the write going through the guest FUSE
mount to disk-backed OPFS with a steady wasm heap. The 1 GiB cap applies
to LayerFS linear memory. Renderer RSS also covers resident guest memory,
the browser runtime, workers, and compiled code.

The Chrome sample profile assigned **5.5%** of classified samples to
SQLite and **2.1%** to overlay work. The FUSE receive frame dominated
the profile and includes waiting as well as queue handling and copies.
The current evidence supports keeping the Normal WAL Store and the
file-backed SQLite overlay.

## Whole-workspace Cargo check

In a separate experiment, Chrome ran ARM64 Cargo against all **25 LayerFS
workspace members** with source and `target/` on the LayerFS mount. An
empty-target run and a seeded run both reached their 94 s cutoffs. With a
240 s cutoff, the seeded run completed in **153.3 s** after one CLI edit.
LayerFS committed the edit, and the guest read it back. The subsequent
bind unmount reported `target is busy`.

The completed check peaked at **2,961 MiB** of renderer RSS and
**108.3 MiB** of LayerFS wasm linear memory. These are single-run
observations on the M3 Max. The Cargo workload is separate from the
file-speed and Commit comparisons above.
[Commands, case results, source pins, and receipt hashes](../../experiments/unkernel-895/workspace-cargo-check.md)

## Acceptance

| Check | Observed result |
| --- | --- |
| Guest mount lifecycle | Listed, read, and wrote files from Bash, committed an edit, read it from the Store, and unmounted. A separate ABORT returned `Written` and the guest saw `ENOTCONN`. |
| Reload | Reopened the Store and mounted the recovered overlay after a real page reload. Both the committed file and the uncommitted draft survived. The throwaway Chrome profile recorded the persistence request and returned `false`. |
| Memory pressure | Two operations returned EIO under the 256 MiB test cap, then a read succeeded. The first optimized run subsequently timed out during unmount. Two follow-ups detached cleanly. |
| Large project | Copied 4,229 files in 8.89 s, committed the import in 5.01 s, walked the tree in 0.82 s, and ran Git status in 8.78 s. The guest then committed an edit and read it back. |
| Node verification | Passed 118 selected WASI overlay, FUSE dispatch, and Commit tests and the optimized reactor's relay smoke. |
| Native verification | Passed 30 native FUSE tests and 84 privileged Device-channel runs. The latter ran 227 passing tests with five expected ignores. |

The intermittent unmount timeout remains open. The instrumented follow-up
captured the teardown receipts and detached in 15 ms. Concurrent builds
across distinct mounted Workspaces, long-duration RSS retention, and a
smaller guest RAM configuration remain to be measured. The observed
results describe individual Chrome test runs on the 36 GiB Mac.

## Source and evidence

The M3+4 native and wasm comparison used LayerFS source
`12c2676c342b7c30540cb7aacda190b8031050493947dabdbbe1a9083fa6751b31`
and fuser
`1289670097dc71a4496801b5cd0aaf350ca9cfd27c65a64fb31ffb6f496c72afdb`.
The optimized module SHA-256 is
`cdcfee91391c4520265bcf9b1f20fd202988d25a1f0c93ba9531ea418dc2a186`.
The browser RSS campaign used Chrome `158.0.8127.108`.

The original spike's raw results are linked from its
[experiment README](../../experiments/unkernel-895/README.md). The later
experiments ran in the LayerFS lab. The M1 comparison is summarized in
`unk-lab/scratch/m1/M1-REPORT.md`. The M3+4 report is at
`experiments/unkernel-895/m34/M34-REPORT.md` on `unk/layerfs m34`.
The lab preserves the browser harness under
`experiments/unkernel-895/m34/` on that Branch and the RSS runner under
`unk-lab/scratch/m34/rss-breakdown/`. The following receipts are relative
to `unk-lab/state/results/`.

| Evidence | Receipt |
| --- | --- |
| M2 same-binary timing comparison | `m2-f-check9-1.json` |
| M3+4 file and Commit phases, with all six samples | `m34-lead-gate-check5.json` |
| Chrome profile | `m34-lead-profile-check6.json` |
| Renderer RSS, wasm memory, and CPU, with six run receipts | `m34-lead-rss-breakdown-1.json` |
| 4 GiB write and pressure checks | `m34-lead-check3.json` |
| First unmount timeout and instrumented follow-up | `m34-lead-check-pressure-1.json` and `m34-h1-pressure-diagnostic-1.json` |
| Large project | `m34-lead-check-large-4.json` |
| Node and native test coverage | `m34-lead-node-gate-check7.json` and `m34-h5-check8-1.json` |
