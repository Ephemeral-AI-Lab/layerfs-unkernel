// Where does guest time go? Runs bench.sh cases under unkernel's sampling
// profiler and prints the report with symbols (LayerFS binaries read from
// ./bin, other guest files read from the guest).
// Usage: node profile.mjs <data.img> <out.txt>   Env: CASES (default "read10k create1k calls")
import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename } from "node:path";
import { createKernel, fetchDistro, openDisk, nodeFs, formatProfile, symbolizeProfile } from "unkernel/node";

const here = dirname(fileURLToPath(import.meta.url));
const [data, out] = process.argv.slice(2);
const vm = await createKernel({
  distro: await fetchDistro("debian"), disks: [await openDisk(data)], memoryMiB: 3072, cpus: 4,
  profile: { hz: 1000, insns: 1000000 },
});
vm.onOutput(() => {});
for (let i = 0; ; i++) { try { await vm.exec("true", [], { timeout: 60000 }); break; } catch (e) { if (i > 5) throw e; } }
await vm.mount("/opt/lfs-bin", nodeFs(join(here, "bin")), { readOnly: true });
await vm.mount("/opt/exp", nodeFs(here), { readOnly: true });
const root = (s) => vm.exec("bash", ["-c", s], { user: "root", timeout: 600000 });
await root("ln -sf /proc/self/mounts /etc/mtab; mkdir -p /data/lfs/bin && cp /opt/lfs-bin/* /data/lfs/bin/ && chown -R user:user /data/lfs && chmod 711 /data");
const r = await vm.exec("bash", ["/opt/exp/bench.sh"], { user: "user", timeout: 3600000,
  env: { CASES: process.env.CASES || "read10k create1k calls", SAMPLES: "1" } });
const report = await vm.profile();
const read = async (path) => {
  if (path.startsWith("/data/lfs/bin/")) return readFileSync(join(here, "bin", basename(path)));
  const res = await vm.exec("base64", ["-w0", path], { user: "root", timeout: 120000 }).catch(() => null);
  return res && res.exitCode === 0 ? Buffer.from(res.stdout, "base64") : undefined;
};
await symbolizeProfile(report, read, 60);
const text = formatProfile(report, 40);
writeFileSync(out, r.stdout + "\n" + text + "\n");
writeFileSync(out.replace(/\.txt$/, ".json"), JSON.stringify(report));
console.log(text);
await root("sync");
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await vm.exited;
