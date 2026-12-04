#!/usr/bin/env python3
"""Compare bench.sh results: python3 summarize.py <baseline.txt> <unkernel.txt>

Prints a Markdown table of the median time per case and phase (over samples,
and over the 10 cycles for `cycles`), the unkernel / baseline ratio, and
failures. Medians of few samples: diagnostics, not qualified numbers."""
import statistics
import sys
from collections import defaultdict


def load(path):
    times, fails, meta = defaultdict(list), defaultdict(int), {}
    order = []
    for line in open(path):
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "RESULT" and len(parts) == 6:
            _, case, phase, _sample, ms, rc = parts
            key = (case, phase)
            if key not in order:
                order.append(key)
            if rc == "0":
                times[key].append(int(ms))
            else:
                fails[key] += 1
        elif parts[0] in ("HOST", "ENV", "BOOT_MS", "WALL_MS", "STORE_KB", "NODE_MAXRSS_KB", "CONTAINER_MEM"):
            meta[parts[0]] = " ".join(parts[1:])
    return times, fails, meta, order


def fmt(v):
    return "—" if v is None else (f"{v:,.0f}" if v >= 10 else f"{v:.1f}")


def main(base_path, unk_path):
    bt, bf, bm, order = load(base_path)
    ut, uf, um, uorder = load(unk_path)
    for k in uorder:
        if k not in order:
            order.append(k)
    print("| Case | Phase | n | Docker arm64 (ms) | unkernel (ms) | unkernel ÷ Docker |")
    print("| --- | --- | ---: | ---: | ---: | ---: |")
    ratios = []
    for key in order:
        b = statistics.median(bt[key]) if bt[key] else None
        u = statistics.median(ut[key]) if ut[key] else None
        r = (u / b) if (b and u) else None
        if r is not None:
            ratios.append((key, r))
        note = ""
        if bf[key] or uf[key]:
            note = f" (failed: Docker {bf[key]}, unkernel {uf[key]})"
        n = max(len(bt[key]), len(ut[key]))
        print(f"| {key[0]} | {key[1]}{note} | {n} | {fmt(b)} | {fmt(u)} | {'—' if r is None else f'{r:.1f}×'} |")
    if ratios:
        rs = sorted(r for _, r in ratios)
        print()
        print(f"Ratio over {len(rs)} phases: median {statistics.median(rs):.1f}×, min {rs[0]:.1f}×, max {rs[-1]:.1f}×")
    print()
    for name, m in (("Docker", bm), ("unkernel", um)):
        print(f"- {name}: " + "; ".join(f"{k} {v}" for k, v in m.items()))


if __name__ == "__main__":
    main(*sys.argv[1:3])
