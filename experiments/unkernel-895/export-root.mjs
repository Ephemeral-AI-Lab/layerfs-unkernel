// Export the guest's root file system (distro + what setup installed) as a tar,
// for `docker import`, so the baseline runs the same userland.
// Usage: node export-root.mjs <data.img> <out.tar>
import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { boot, sh } from "./guest.mjs";

const [data, out] = process.argv.slice(2);
const { vm } = await boot({ data });
const p = await vm.spawn("tar", ["-C", "/", "--one-file-system", "--numeric-owner",
  "--exclude=./data", "--exclude=./proc", "--exclude=./sys", "--exclude=./dev", "--exclude=./tmp",
  "--exclude=./run", "--exclude=./opt", "--exclude=./kw", "-cf", "-", "."], { pty: false, user: "root" });
const errText = new Response(p.stderr).text();
await p.stdout.pipeTo(Writable.toWeb(createWriteStream(out)));
console.log("tar ended", await p.ended ?? "", (await errText).slice(0, 400));
const pk = await sh(vm, "dpkg-query -W fuse3 git openssl libc6 bash coreutils");
console.log(pk.stdout);
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await vm.exited;
