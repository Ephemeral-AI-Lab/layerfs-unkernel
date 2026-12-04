// Boot an unkernel Debian guest for the #895 spike and run commands in it.
// The guest gets: the persistent data disk (ext4, /data), the LayerFS
// linux-aarch64 binaries read-only over 9p at /opt/lfs-bin, the experiment
// folder read-only at /opt/exp, and a `docker` host command that forwards
// to this Mac's Docker (the namespaces backend copies Sandbox images from
// Docker; the guest has none).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createKernel, createImageFromKwsparse, bundledBoot, fetchDistro, openDisk, nodeFs, directBackend } from "unkernel/node";

export const PINNED = "0.3.0-261202-b033dc7";

// Forward `docker ARGS...` from the guest to the host CLI. `-H <socket>` is
// dropped: the guest names a socket path that only exists on the host side.
function dockerCommand(c) {
  const args = [];
  for (let i = 0; i < c.args.length; i++) {
    if (c.args[i] === "-H" || c.args[i] === "--host") { i++; continue; }
    args.push(c.args[i]);
  }
  return new Promise((resolve) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = c.stdout.getWriter();
    const err = c.stderr ? c.stderr.getWriter() : null;
    let chain = Promise.resolve();
    child.stdout.on("data", (b) => { child.stdout.pause(); chain = chain.then(() => out.write(b)).then(() => child.stdout.resume()); });
    child.stderr.on("data", (b) => { if (err) chain = chain.then(() => err.write(b)); });
    if (c.stdin) {
      c.stdin.pipeTo(new WritableStream({ write: (b) => new Promise((r) => child.stdin.write(b, r)), close: () => child.stdin.end() })).catch(() => child.stdin.end());
    } else child.stdin.end();
    child.on("close", (code) => { chain.then(() => out.close().catch(() => {})).then(() => resolve(code ?? 1)); });
  });
}

export async function boot({ data, bin, exp, cpus = 4, memoryMiB = 3072, net = false, jit = true, snapshot = false, log = () => {} } = {}) {
  const distro = await fetchDistro("debian");
  const disks = [];
  if (data) {
    if (!existsSync(data)) {
      const mod = await WebAssembly.compile(await (await import("node:fs/promises")).readFile(new URL(import.meta.resolve("unkernel/unkernel.wasm"))));
      await createImageFromKwsparse(data, bundledBoot(mod).datadisk);
    }
    disks.push(await openDisk(data, { snapshot }));  // snapshot: writes stay in memory, flushes never reach the host
  }
  const t0 = performance.now();
  const vm = await createKernel({ distro, disks, memoryMiB, cpus, jit, log, commands: { docker: dockerCommand }, ...(net ? { net: directBackend() } : {}) });
  vm.onOutput(() => {});
  // wait until the terminal server answers
  for (let i = 0; ; i++) {
    try { await vm.exec("true", [], { timeout: 60000 }); break; } catch (e) { if (i > 5) throw e; }
  }
  const bootMs = performance.now() - t0;
  if (bin) await vm.mount("/opt/lfs-bin", nodeFs(bin), { readOnly: true });
  if (exp) await vm.mount("/opt/exp", nodeFs(exp), { readOnly: true });
  return { vm, bootMs };
}

// Run a shell script as root; resolve { ms, code, stdout, stderr }.
export async function sh(vm, script, { env = {}, timeout = 1800000, user = "root" } = {}) {
  const t = performance.now();
  const r = await vm.exec("bash", ["-c", script], { user, env, timeout });
  return { ms: performance.now() - t, code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}
