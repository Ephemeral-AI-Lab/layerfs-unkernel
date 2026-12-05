# LayerFS on unkernel architecture

> **Status:** Current general guide. The browser implementation described
> here is the M3+4 prototype tested on the LayerFS lab Branch
> `unk/layerfs m34`.

LayerFS on unkernel puts a versioned filesystem inside a browser-hosted
Linux guest. The guest runs ordinary ARM64 tools and uses its Linux FUSE
client to access a Workspace. A Workspace combines a committed version of
a project with a writable overlay that holds the changes made since that
version.

The standalone repository starts from LayerFS at `585c86661` and carries
the original [spike harness](../../experiments/unkernel-895/README.md).
The [measurement record](measurements.md#source-and-evidence) identifies
the separate browser build and its evidence.

## From an emulated daemon to browser wasm

The first spike put Bash, the LayerFS CLI, and the LayerFS daemon in one
ARM64 guest. The guest kernel was already compiled to wasm. The FUSE
server, SQLite queries, and Commit work ran as emulated ARM64 userspace.
The overlay lived on guest tmpfs and the local Store lived on the ext4
data disk. One CLI call started another guest process.

```text
M0, original spike
  Bash -> Linux FUSE -> /dev/fuse -> LayerFS daemon in the ARM64 guest
                                       |-> SQLite overlay on tmpfs
                                       +-> SQLite Store on guest ext4

M2, native server test vehicle
  Bash -> Linux FUSE -> /dev/fuse -> relay -> vsock -> Node bridge
                                       -> native LayerFS daemon in Docker

M3+4, browser prototype
  Bash -> Linux FUSE -> /dev/fuse -> relay -> vsock -> shared rings
                                       -> LayerFS wasm -> WASI shim -> OPFS
```

M2 proved that the Linux kernel could keep its FUSE client while a small
relay forwarded requests to a native Linux daemon outside the guest.
M3+4 keeps the relay and the LFR1 protocol and compiles the server itself
directly to `wasm32-wasip1-threads`. Chrome executes that wasm on the host
CPU, so LayerFS's SQLite, file service, and Commit work leave ARM64
emulation. Bash, Git, Node, and compilers still execute in the guest.
[M1–M2 relay design](../../experiments/unkernel-895/STAGE1-PLAN.md) ·
[Original spike profile](../../experiments/unkernel-895/results/profile.txt)

## The browser runtime

The browser page owns terminal presentation and control calls. The
dedicated kernel worker hosts unkernel inline and the LayerFS wasm main
instance. A separate pool of Web Workers shares LayerFS's linear memory
and runs its filesystem requests and Store work.

Each mount has a guest relay connection and two shared-memory rings.
On a guest cache miss, Linux sends a FUSE request to the relay through
`/dev/fuse`. The relay sends the LFR1 frame over vsock. The kernel worker
puts its bytes in the receive ring, and LayerFS's worker pool reads the
request and places the reply in the transmit ring. The same relay returns
the reply to the guest kernel. The rings carry requests directly between
the kernel worker and the LayerFS workers.

LayerFS uses SQLite for the local Store and Workspace overlays. Its
WASI shim implements file operations with OPFS access handles. Each
Workspace has its own overlay file. One locally opened Store holds the
committed trees and content, with a single SQLite connection using
exclusive locking and the Normal WAL profile. The browser holds a Web
Lock for the open Store. The wasm heap has a separate cap of 1 GiB in the
tested configuration.

## Workspaces and Bash sessions

To open a terminal, the browser creates or selects a Workspace mount and
starts Bash with that mount as its working directory. A second terminal
in the same mount sees the same live edits. Separate Workspaces can start
from the same committed version and keep their edits in distinct overlay
files. The guest's filesystem permissions govern which mounts a process
can access.

The browser drives the mount lifecycle through LayerFS calls. A shell can
exit while its Workspace stays mounted. A LayerFS Commit publishes the
Workspace's captured filesystem changes into the Store. On page reload,
the prototype checks the saved Workspace identity and committed base
against the persisted overlay. It adopts a matching, settled overlay and
preserves unresolved custody for inspection. The Chrome acceptance test
recovered both a committed file and an uncommitted draft.
[Acceptance results](measurements.md#acceptance)

Compilers run as ARM64 guest processes. Cargo can read source and write
its `target/` through the mount, and the browser can commit the resulting
filesystem changes. A seeded whole-workspace check after a one-line
edit took **153.3 s** on the test Mac. Editing, Git, and short checks fit
the browser workflow. Whole-workspace builds and integration tests remain
better suited to a native Linux runner on the evidence so far.
[Whole-workspace Cargo experiment](../../experiments/unkernel-895/workspace-cargo-check.md)

## Shared history across tabs

M5 adds a remote Store gateway and a local OPFS cache for committed
content. Each browser would keep its own guest, mounts, and uncommitted
edits. The gateway would serve shared committed trees and content and
accept Commit publication. Coarse operations such as tree reads and
content-range reads are intended to keep file access from requiring a
network request for each FUSE operation. The M3+4 measurements use the
local Store.
[Stage 1 plan](../../experiments/unkernel-895/STAGE1-PLAN.md)

## LayerFS Desktop

The desktop experiment puts Terminal, Pi, Browser, Files, and System in
one Chrome tab. Terminal and Pi run Linux processes in the same unkernel
guest. Each starts at a LayerFS Workspace mount. A person and Pi can use
separate Workspaces from one Branch and review Pi's changes before an
explicit Commit. Files reads and writes through the guest mounts. Browser
can preview an HTTP server in the guest or display guest Firefox through
wland.

The M5 LayerFS reactor serves FUSE requests in the browser. OPFS holds
local Workspace drafts and cached committed data. The native gateway in
Lima connects to the local Docker PostgreSQL Store. The desktop keeps its
guest disk and layout state separate from Workspace drafts. The Chrome
qualification covers draft recovery, guest HTTP preview, and Pi's real
tool execution with a deterministic model fixture. Hosted Pi credentials
and restoration of a live FUSE connection across tabs remain open.
[Desktop setup](../../experiments/unkernel-895/desktop/README.md) ·
[Chrome qualification](../../experiments/unkernel-895/desktop/evidence/QUALIFICATION.md)

## Repository and lab sources

The repository's initial commit, `7d67d2ee7`, imports the LayerFS tree at
`585c86661`. Developers bringing in upstream LayerFS changes can use a
local graft to give Git the shared ancestor.

```bash
git fetch upstream main
git replace --graft 7d67d2ee7 585c86661
git merge upstream/main
```

The browser artifact and its harness are pinned in the lab. The
[measurement record](measurements.md#source-and-evidence) gives the
source identity, receipt names, and harness location for that run.
