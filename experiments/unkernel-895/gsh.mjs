// Run one shell script as root in a fresh boot of the guest.
// Usage: node gsh.mjs <data.img> <script.sh | -c 'script'>
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { boot, sh } from "./guest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [data, a, b] = process.argv.slice(2);
const script = a === "-c" ? b : readFileSync(a, "utf8");
const { vm, bootMs } = await boot({ data, bin: join(here, "bin"), exp: here, cpus: Number(process.env.CPUS || 4), net: process.env.NET === "1" });
console.error(`[boot ${bootMs.toFixed(0)} ms]`);
const r = await sh(vm, script);
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
console.error(`[exit ${r.code}, ${r.ms.toFixed(0)} ms]`);
await sh(vm, "sync");
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await vm.exited;
process.exit(r.code);
