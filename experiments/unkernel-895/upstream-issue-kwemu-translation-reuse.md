# kwemu: compiled code is not reused across processes of a PIE binary when ASLR is on

## Summary

`.agents/kwemu.md` says the tenured ring keeps what one run compiles so
that "the next process then reuses" it. In our runs that reuse mostly
does not happen for PIE binaries under the default ASLR
(`randomize_va_space=2`): each new process maps the binary at a new
address, so its blocks miss and are decoded and compiled again. With
ASLR off in the guest, the same workloads compile 27% fewer blocks, spend
48% less time compiling, and short-lived commands run 35–55% faster.

Debian's binaries and most Rust and Go programs are PIE, so this affects
any workload made of many short commands (CLI tools, build steps, shell
scripts, agent tool calls). #194 (curl's slow first response) may be the
same effect.

## Repro (stock Debian guest, no extra software)

```sh
# in the guest, as root; one vCPU (--cpus 1)
r() { t0=$(date +%s%N); for i in $(seq 20); do "$@" >/dev/null; done; echo $(( ($(date +%s%N)-t0)/1000000 )); }
for mode in 2 0; do echo $mode > /proc/sys/kernel/randomize_va_space
  echo "randomize_va_space=$mode: $(r git --version) $(r git --version) $(r git --version) ms"; done
```

| `randomize_va_space` | 20× `git --version`, three rounds in one boot |
| --- | --- |
| 2 (default) | 48, 41, 37 ms |
| 0 | 29, 25, 29 ms |

## Larger measurement

We ran a FUSE filesystem daemon (LayerFS: a Rust daemon plus a 33 MB
Rust CLI, both PIE, glibc, SQLite) in the Debian guest. One boot per
column, one sample per row, with the same data disk and workload in each.
Times are in ms.

| Workload | ASLR on, 4 vCPUs | ASLR off, 4 vCPUs | ASLR on, 1 vCPU | ASLR off, 1 vCPU |
| --- | ---: | ---: | ---: | ---: |
| 20× start of the 33 MB CLI (`--version`) | 332 | 201 | 306 | **143** |
| 50× `/bin/true` | 64 | 64 | 54 | 37 |
| CLI call: read one file from the database | 50 | **31** | 41 | 36 |
| CLI call: list commits | 61 | **33** | 56 | 42 |
| mount + exec + commit + unmount cycle (sum of medians of the 4 calls) | 432 | **279** | 434 | 340 |
| JIT blocks compiled (whole run) | 3,993 | 2,900 | 3,721 | 2,736 |
| JIT compile time (whole run) | 1,360 ms | 704 ms | 1,132 ms | 743 ms |

Long-running work barely moves: a 2.5 s commit inside the daemon changes
by about 6%, and sha256/gzip of 32 MiB by under 5%. The gain is in code
that runs a few times per process.

**One regression.** A long interpreted shell loop (`bash -c 'i=0; while
[ $i -lt 200000 ]; do i=$((i+1)); done'`) got slower with ASLR off, in
both CPU configurations: 12.8 → 19.3 s with 4 vCPUs and 14.6 → 19.0 s
with 1 vCPU (one sample each). Our guess, which we have not checked, is
that reused blocks from earlier `bash` processes keep a region from
growing the way a fresh compile would. If page-keyed reuse is pursued,
this case is worth watching.

Also, 1 vCPU vs 4 vCPUs mattered much less than ASLR. Per-CPU code
caches ("a task that moves finds a cold cache") cost less here than the
address change does.

## What we think happens

Blocks are found by guest pc, with the host page as part of the
validation ("a re-decode of the same pc and host goes on counting"). A
PIE binary under ASLR runs at a different pc in every process, even
though its code is in the same page-cache pages, so the second process
finds nothing for its pcs.

## Possible directions

These are only ideas; you know the constraints better than we do.

1. **Find blocks by code page, not only by pc.** Look up translations by
   (host page, offset) so that a block in a shared file page is found
   from any mapping address. Compiled code that bakes in absolute pcs
   (branch targets, `adr`/`adrp`, return addresses) would need them
   relative to the entry pc, or a cheap rebase on reuse.
2. **A persistent translation cache across boots.** Store kwemu's own
   compiled modules on the host (a file on Node, IndexedDB/OPFS in
   browsers), keyed by a hash of the guest code bytes they were compiled
   from, and validated on load. This is not guest-supplied code (the
   concern in #39). The guest still runs unmodified aarch64 binaries,
   and every module comes from kwemu's JIT. For SDK users who boot the
   same image many times (CI, agents, per-request VMs), this would make
   the first run of a large binary as fast as a repeat run.
3. **Documentation, at least.** Until then, a note in the Performance
   section that `randomize_va_space=0` (or `setarch -R` for one program)
   speeds up repeated short commands would help users. ASLR inside a
   guest that is already isolated by the wasm sandbox protects less than
   it does on a host.

## Environment

- unkernel 0.3.0-261202-b033dc7 (npm), Node 24.21.0, macOS 26, Apple M3 Max
- Debian 13 distro image, `memoryMiB: 3072`, JIT on (default caps), data
  disk on a host file
- We can share the scripts or run a patch against our workload if that
  helps.
