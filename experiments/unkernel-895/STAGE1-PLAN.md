# Stage 1 — LayerFS for a browser-hosted unkernel guest

> Plan, 2026-12-04. Follows the #895 spike ([README.md](README.md),
> [OPTIMIZATION-PLAN.md](OPTIMIZATION-PLAN.md)). Estimates are rough, for one
> engineer. Nothing here is decided by the owner yet beyond the choices listed
> under *Decisions so far*.

## Goal

An agent opens a browser tab and gets an unkernel Linux guest with LayerFS
Workspaces mounted and terminals open, with Workspace file operations close to
native speed. Stage 1 is everything **LayerFS controls** (FUSE server, overlay,
daemon, wasm build, Store access). Agent tools (git, node, Python, builds) are
stage 2.

## Why: what the spike measured

- LayerFS in the guest: median **10.5×** Docker arm64 on the same Mac; small-file
  Commit **44–48×**; one `layerfs` CLI call 90–130 ms.
- The guest kernel and syscalls run at 1.3–1.7× native. The cost is
  **emulated user space** (kwemu, aarch64 → wasm): SQLite 32 % of guest CPU,
  allocator, VFS, storage decode, process start-up — all of LayerFS's own code.
- Conclusion: keep FUSE and the guest kernel; move the **FUSE server**
  (LayerFS) out of the emulated CPU. In the browser it runs as wasm, at roughly
  1.5–2× native.

## Decisions so far

| Decision | Choice |
| --- | --- |
| Target | **Browser only.** No Node product, no native daemon beside Node, no macOS daemon port |
| Protocol into the guest | **Keep FUSE.** The guest kernel's FUSE client and `/dev/fuse` stay; a small relay forwards FUSE messages over vsock. 9p (`vm.mount`) is not used for Workspaces: different semantics and a fixed 1 s metadata cache |
| SQLite | **Keep SQLite**, compiled to wasm with LayerFS. No Rust rewrite of the overlay |
| SQLite-usage fixes | **Delayed** until a profile of the wasm build (milestone M3) |
| Overlay storage | In memory first (M3), then **one OPFS file per Workspace** (M4) |
| Repository | Private `Ephemeral-AI-Lab/layerfs-unkernel`, started from layerfs `main` `585c86661`; normal git checkout `~/Ephemeral-AI-Lab/layerfs-unkernel-repo` (`upstream` = layerfs) |

## Architecture, before and after

**1. Today (the spike)**

```
Node (or browser tab)
└─ unkernel (wasm)
   └─ guest Linux kernel ............................ near native (1.3–1.7×)
      ├─ /dev/fuse ◀──▶ layerfs-daemon (aarch64)     EMULATED ~10×
      │                   ├─ FUSE threads (fuser-0/1)
      │                   ├─ overlay.sqlite → /tmp (tmpfs: guest RAM, 1.5 GB cap)
      │                   └─ Store: store.sqlite → /data (ext4 on the data disk)
      ├─ layerfs CLI, one process per call            EMULATED, 90–130 ms each
      └─ agent: bash, git, node                       EMULATED
```

**2. Midpoint: FUSE server out of the emulator, native (test vehicle on Node)**

```
Host machine
├─ Node
│  ├─ unkernel (wasm)
│  │  └─ guest kernel
│  │     ├─ /dev/fuse ◀──▶ layerfs-relay (tiny copy loop) ──vsock──┐
│  │     └─ agent tools (emulated)                                 │
│  └─ bridge: vsock port ◀───────────────────────────────────────────┘
│        │ unix socket
└─ layerfs-daemon NATIVE (Linux; Docker on a Mac): overlay and Store on host disk
```

**3. End of stage 1: browser**

```
Browser tab (cross-origin isolated)
├─ main thread: UI, terminals, control API (mount / Commit / unmount)
├─ kernel workers: unkernel guest
│    └─ guest kernel: /dev/fuse ◀▶ layerfs-relay ──vsock──┐
│                     agent tools (emulated)              │
│                                     shared-memory ring ◀┘
├─ LayerFS workers (wasm, threads)                         │
│    ├─ FUSE dispatch: same layerfs-fuse code ◀────────────┘
│    ├─ overlay: SQLite-wasm → one file per Workspace in OPFS
│    ├─ cache of committed content in OPFS
│    └─ Store client ── HTTPS / WebSocket ──┐
└───────────────────────────────────────────┼──────────────
                                            ▼
Server: Store gateway → Store service (native) → PostgreSQL / bucket
```

**4. One file read, `cat /workspace/a/x`**

```
BEFORE  agent read() → kernel FUSE → /dev/fuse → daemon thread (EMULATED)
                                                  lookup: SQLite overlay + Store (EMULATED)
                                                  ← reply
AFTER   agent read() → kernel FUSE → /dev/fuse → relay (emulated, copy only)
          → vsock → shared ring → LayerFS-wasm worker
                                  lookup: SQLite-wasm (OPFS) / content cache
          ← reply the same way
(both)  data the guest kernel already caches never leaves the guest
```

**5. One control call, Commit**

```
BEFORE  `layerfs commit` = new process: load the 33 MB PIE, JIT warm-up (EMULATED)
          → unix socket → daemon → Commit thread (EMULATED, 44–48×)
AFTER   UI → control API → LayerFS worker runs the Commit (wasm) → Store
          the guest is not involved at all
```

## Workstream A — move the FUSE server out of the emulator

The guest kernel's FUSE client stays exactly as it is. Only the transport
behind `/dev/fuse` changes.

| Step | What | Detail |
| --- | --- | --- |
| A1 | **Channel abstraction in our `fuser` fork** | `layerfs-fuse` uses `fuser::Session`, which reads requests from the `/dev/fuse` file (`engine/crates/layerfs-fuse/src/session/attach.rs`). The fork is ours (`Ephemeral-AI-Lab/fuser`, pinned by rev in `engine/crates/layerfs-fuse/Cargo.toml`): add a channel interface — receive request bytes, send reply bytes, send notifications — with `/dev/fuse` as one implementation and a byte stream as another. Request handling in `layerfs-fuse` does not change |
| A2 | **`layerfs-relay`**, a small static aarch64 program in the guest | Opens `/dev/fuse` and mounts with the options LayerFS sends in a first message (options stay LayerFS's choice); one cloned fd per queue for parallel requests; copies framed messages both ways over vsock. FUSE INIT and invalidation notices pass through unchanged |
| A3 | **Lifecycle** | The host starts the relay for `/workspace/<name>` (`vm.spawn` as root). Unmount: the host tells the relay to unmount and waits for FUSE DESTROY, mapped onto LayerFS's Detach/custody steps. If the host side dies, the relay sees vsock close, aborts the FUSE connection, and the mount returns `ENOTCONN` — as a daemon crash does today |
| A4 | **Measure the hop** | (a) relay → vsock → Node bridge → native daemon in Docker, on the bench subset; (b) in a browser tab, relay → a trivial JS FUSE server, to include the cross-worker cost |

unkernel already provides what this needs: guest `AF_VSOCK` and
`vm.vsock.listen(port)` on the host.

## Workstream B — LayerFS to wasm

Known from the spike's build check (`OPTIMIZATION-PLAN.md`, *Follow-up*): the
content model (content, history, protocol, VFS, storage; ~77k lines) plus
`layerfs-overlay`, `-fuse`, `-os` compile for `wasm32-wasip1` (`-fuse`/`-os`
only because their Linux code is gated off); `layerfs-storage` compiles with a
wasm-capable clang (zstd). `-persistence`, `-project`, `-store-service`,
`-daemon` fail on the PostgreSQL client stack and tokio `net`. SQLite on wasm
was never linked.

| Step | What | Detail |
| --- | --- | --- |
| B1 | **Choose the target** (spike, a few days) | Recommended `wasm32-wasip1-threads`: standard threads and files keep working, Node runs it natively for tests, and the browser runs it with a WASI shim whose file and thread calls we back with OPFS and Web Workers. Likely no toolchain bump (the ≥ 1.87 need was for `wasip2`). Alternative `wasm32-unknown-unknown` + `wasm-bindgen` has no std threads or files: far more rewriting. Prove threads + file I/O in Node **and** a browser before committing |
| B2 | **Cargo features for native-only parts** | `postgresql` feature on `layerfs-persistence` (default on, off for wasm); tokio without `net` on wasm; exclude `layerfs-nfs`; **make the `fuser` fork compile for wasm** (today `layerfs-fuse` depends on `fuser` only on Linux): keep protocol parsing and reply encoding, gate off mounting and `libc`/`nix` |
| B3 | **SQLite in wasm** | `rusqlite` with bundled SQLite built by a wasm-capable clang (Homebrew `llvm@21`, as for zstd); the WASI build uses a no-locking file layer, which suits the overlay (exclusive, no WAL, no `mmap`). Overlay in memory first, then on files |
| B4 | **Threads in the browser** | Each Rust thread (FUSE receive loops, invalidation, Commit pipeline, checkpointer, reaper) becomes a Web Worker sharing memory; count them and cap pools. No blocking waits on the main thread, so all of LayerFS runs in workers |
| B5 | **Entry point without CLI or sockets** | Natively the daemon serves CLI clients over a unix socket. In wasm, export a small API: mount (Workspace, channel), Commit, unmount, status. Reuse the daemon's application logic and replace its outside connections (`engine/crates/layerfs-daemon/src/ports.rs` looks like the seam; to confirm) |
| B6 | **Store, two milestones** | First a **local SQLite Store** inside the wasm build, its file in OPFS (single-user demo, no server). `store.sqlite` uses WAL; with exclusive locking SQLite runs WAL without the shared-memory file (to verify). Then a **remote Store**: a persistence backend talking to a Store gateway over HTTPS/WebSocket. Cut at coarse calls (tree and pack range reads, Commit publish), not row level, to keep network round trips few; cache committed content in OPFS. Largest new design piece: its own issue |
| B7 | **Node test harness** | Run the wasm build under Node's WASI with the same channel and the midpoint relay; run a subset of LayerFS tests (overlay, FUSE dispatch, Commit) on wasm |
| B8 | **Packaging** | `wasm-opt`, size (native CLI is 33 MB unstripped), streaming compile, browser caching |

## Workstream C — OPFS

OPFS (Origin Private File System) is the browser's private, per-site folder on
the user's disk; in a Web Worker a *synchronous access handle* gives
read/write at an offset, truncate, size and flush. SQLite stays the engine —
only the bottom layer (its file layer) maps onto OPFS instead of Linux files.
The overlay's settings (`journal_mode=MEMORY`, `locking_mode=EXCLUSIVE`,
`mmap_size=0`, `temp_store=MEMORY`) mean **one file per Workspace** and no
locks, journals or temp files, so the mapping is small.

| Step | What |
| --- | --- |
| C1 | In the browser WASI shim, back file calls with OPFS synchronous handles: one mechanism for overlay files, content cache and local Store. SQLite's own file layer stays; a custom SQLite VFS only if the WASI route misbehaves (existing options: the official SQLite wasm `opfs-sahpool` VFS, Rust crates packaging SQLite for wasm) |
| C2 | Edges: open handles during mount (async), then sync I/O; OPFS quota error → `ENOSPC` → `SQLITE_FULL` (reported like `max_page_count` today); one Web Lock per Workspace across tabs; request persistent storage (`navigator.storage.persist()`); sweep files of crashed tabs at start-up |

OPFS gives capacity on disk, not survival across reload: natively the overlay
folder is named by process and removed with it, and LayerFS does not reopen
uncommitted changes after a restart. Reopening an existing overlay file on
mount would be a separate, optional feature.

## Workstream D — assemble in the browser

| Step | What |
| --- | --- |
| D1 | Worker layout: unkernel kernel workers, LayerFS workers, and a **shared-memory ring** between the vsock side and LayerFS so FUSE requests skip `postMessage` and the main thread. Unknown: whether unkernel's `WorkerKernel` can hand vsock data to another worker directly — check early |
| D2 | Cross-origin isolation (COOP/COEP) for shared memory; unkernel already needs it for SMP |
| D3 | JS control API: mount a Workspace (start its relay), open terminals in it, Commit, unmount; many Workspaces and terminals per guest |

## Milestones

| # | Milestone | Achieves | Rough time |
| --- | --- | --- | --- |
| M1 | Hop measured (A4) | **Go/no-go on the design** | ~1 week |
| M2 | Channel + relay; native daemon serves the guest on Node (A1–A3) | File ops at native speed + hop (target ≤ 2×); Commit ~1×; control calls in ms. Test vehicle for everything after | 1–2 weeks |
| M3 | LayerFS wasm under Node: in-memory overlay, local Store, serving the guest via the relay (B1–B7) | Bench subset on wasm LayerFS; real wasm profile; the delayed SQLite decision | 3–6 weeks |
| M4 | Same build in a browser tab: overlay and local Store in OPFS (C, D) | **Browser demo**: mount Workspaces, terminals, Commit. File ops ~2–3×, Commit ~1.5–2× | 2–4 weeks |
| M5 | Remote Store gateway + OPFS content cache (B6, second part) | Multi-user SaaS on a shared Store | 4–8 weeks, after a design issue |

### Expected results by kind of work

| Work | Today | After M2 (native host) | After M4 (browser, wasm) |
| --- | --- | --- | --- |
| Workspace file operations | ~10.5× | native + hop, target ≤ 2× | ~2–3× |
| Commit | 44–48× | ~1× (host only) | ~1.5–2× |
| Control calls | 90–130 ms | a few ms | a few ms |
| Agent tools | 10–20× | slightly better (faster file I/O), still emulated | same — stage 2 |

### Gates

- After M1: cheap hop → continue; expensive → batching in the relay, or a
  virtio-fs path from unkernel, before going further.
- After M3: the wasm profile decides any SQLite/overlay work (bytes out of
  SQLite, fewer queries, metrics off the hot path).

### Earliest spikes (largest unknowns)

1. The hop cost (M1).
2. `wasm32-wasip1-threads` + a browser WASI shim running LayerFS's threads and
   files (B1).

## Not needed in stage 1

`NF_TABLES_INET` (only for LayerFS Sandboxes *inside* the guest; here the
guest is the sandbox), virtio-fs, unkernel JIT work, SQLite-usage fixes,
non-PIE/ASLR/`+lse` builds (they only help processes inside the guest).

## Practical notes

- **`fuser` fork** is a separate repo: A1 needs a branch there; LayerFS repins
  to it.
- **Wasm builds need `--target`**, which `tools/worktree.py` refuses; the
  spike's check ran cargo directly. From M3 on: launcher support for wasm
  targets, or a build image with the wasm target and a wasm-capable clang.
- **M1 work** lives in `experiments/` (relay prototype, Node bridge, scripts);
  the `fuser` change can be tried through a local Cargo patch first.

## Stage 2 (for reference)

Agent tools, building on stage 1: measure node/npm, git, Python, a build;
wasm tools in the tab calling LayerFS-wasm directly, exposed to the guest as
commands (Python, parts of git); JS on the browser's engine; heavy builds on a
cloud machine on the same Store; unkernel JIT improvements
(`pithings/unkernel#196`) for everything still emulated.
