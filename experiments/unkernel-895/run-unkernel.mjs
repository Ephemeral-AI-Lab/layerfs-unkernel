// Run bench.sh in the unkernel guest. Usage: node run-unkernel.mjs <data.img> [out.txt]
// Env: CPUS (4), MEM (3072), CASES, SAMPLES, DATA, JIT=0 (interpreter only),
// SNAPSHOT=1 (disk writes kept in memory: no host flush), SCRIPT (bench.sh),
// ROOTPREP (extra root setup). Network stays off.
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { boot, sh, PINNED } from "./guest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [data, out = join(here, "results/raw", `unkernel-${Date.now()}.txt`)] = process.argv.slice(2);
mkdirSync(dirname(out), { recursive: true });
const cpus = Number(process.env.CPUS || 4), memoryMiB = Number(process.env.MEM || 3072);
const jit = process.env.JIT !== "0";
const snapshot = process.env.SNAPSHOT === "1";
const { vm, bootMs } = await boot({ data, bin: join(here, "bin"), exp: here, cpus, memoryMiB, jit, snapshot });
const lines = [`HOST unkernel ${PINNED} node ${process.version} cpus=${cpus} memMiB=${memoryMiB} jit=${jit} snapshot=${snapshot} script=${process.env.SCRIPT || "bench.sh"} data=${process.env.DATA || "/data"}`, `BOOT_MS ${bootMs.toFixed(0)}`];
const prep = await sh(vm, "ln -sf /proc/self/mounts /etc/mtab; mkdir -p /data/lfs/bin && cp /opt/lfs-bin/* /data/lfs/bin/ && chown -R user:user /data/lfs && chmod 711 /data && command -v fusermount3 git openssl");
if (prep.code !== 0) throw new Error("guest prep failed: " + prep.stdout + prep.stderr);
if (process.env.ROOTPREP) { const rp = await sh(vm, process.env.ROOTPREP); if (rp.code !== 0) throw new Error("ROOTPREP failed: " + rp.stdout + rp.stderr); }
const env = { SAMPLES: process.env.SAMPLES || "2" };
for (const k of ["CASES", "DATA"]) if (process.env[k]) env[k] = process.env[k];
let statsBefore; try { statsBefore = vm.stats(); } catch {}
const t0 = performance.now();
const r = await sh(vm, `bash /opt/exp/${process.env.SCRIPT || "bench.sh"}`, { user: "user", env });
lines.push(r.stdout.trim(), r.stderr.trim() ? "STDERR " + r.stderr.trim().replace(/\n/g, "\nSTDERR ") : "");
lines.push(`WALL_MS ${(performance.now() - t0).toFixed(0)}`);
const mem = await sh(vm, "grep -E 'MemTotal|MemAvailable' /proc/meminfo | tr -s ' '; df -k /data | tail -1");
lines.push("GUEST " + mem.stdout.trim().replace(/\n/g, "\nGUEST "));
lines.push(`NODE_MAXRSS_KB ${process.resourceUsage().maxRSS}`);
try { lines.push("VMSTATS_BEFORE " + JSON.stringify(statsBefore)); lines.push("VMSTATS " + JSON.stringify(vm.stats())); } catch {}
writeFileSync(out, lines.filter(Boolean).join("\n") + "\n");
console.log(lines.filter((l) => !l.startsWith("VMSTATS")).join("\n"));
console.log(`-> ${out}`);
await sh(vm, "sync");
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await vm.exited;
process.exit(r.code);
