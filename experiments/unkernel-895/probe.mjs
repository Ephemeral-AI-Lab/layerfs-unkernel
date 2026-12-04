// E0: what the guest offers LayerFS. Usage: node probe.mjs <data.img>
import { boot, sh } from "./guest.mjs";

const { vm, bootMs } = await boot({ data: process.argv[2], cpus: 4 });
console.log(`boot ${bootMs.toFixed(0)} ms`);
const checks = {
  uname: "uname -a",
  os: ". /etc/os-release; echo $PRETTY_NAME",
  cpus: "nproc",
  cpu_features: "grep -m1 -i features /proc/cpuinfo",
  mem: "grep -E 'MemTotal|MemAvailable' /proc/meminfo",
  fuse: "ls -l /dev/fuse; grep -w fuse /proc/filesystems",
  cgroup2: "stat -fc %T /sys/fs/cgroup; cat /sys/fs/cgroup/cgroup.controllers",
  userns: "unshare -Urm true && echo userns ok",
  netns: "unshare -n true && echo netns ok",
  seccomp: "grep -i seccomp /proc/self/status",
  data: "df -h /data / /tmp; mount | grep -E ' /data | / '",
  whoami: "id",
  docker_shim: "command -v docker; docker version --format '{{.Server.Arch}}'",
  glibc: "ldd --version | head -1",
};
for (const [k, s] of Object.entries(checks)) {
  const r = await sh(vm, s);
  console.log(`--- ${k} (exit ${r.code})\n${(r.stdout + r.stderr).trim()}`);
}
await sh(vm, "sync");
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await vm.exited;
