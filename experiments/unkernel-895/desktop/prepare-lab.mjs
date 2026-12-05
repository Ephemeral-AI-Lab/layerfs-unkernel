import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = dirname(fileURLToPath(import.meta.url));
const lab = resolve(process.env.TERMINAL_LAB_ROOT ?? join(app, ".."));
const cli = join(lab, "lab/bin/layerfs");
const env = { ...process.env, LAYERFS_ROOT: join(lab, "lab/home") };
const runtime = join(app, ".local/runtime");
const stamp = join(runtime, "source-head");
const sourceHead = "123659192a85a0d7b7ade4b82ea601d7152cd1cb44b0d7f49859f08e1e441e9993";
const store = process.env.TERMINAL_STORE ?? "unk-m5-pg";

function layerfs(args) {
  return JSON.parse(execFileSync(cli, args, { env, cwd: lab, encoding: "utf8", timeout: 20_000 }));
}

function exportRuntime() {
  if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === sourceHead) return;
  const source = layerfs(["branch", "get", "unk/layerfs", "m5-pg"]);
  if (source.commit !== sourceHead) throw new Error("The M5 lab Branch no longer matches the terminal's pinned reactor");
  const mount = mkdtempSync(join(lab, "unk-lab/mnt/m5-terminal-export-"));
  const name = mount.split("/").at(-1).toLowerCase();
  let mounted = false;
  try {
    const result = layerfs(["workspace", "mount", "unk/layerfs", "m5-pg", "--host", "--path", mount, "--name", name, "--detail"]);
    mounted = true;
    if (result.commit !== sourceHead) throw new Error("Read-only export mount moved before the measured pin was captured");
    const fixture = join(mount, "experiments/unkernel-895");
    mkdirSync(join(runtime, "m34"), { recursive: true });
    mkdirSync(join(runtime, "m5"), { recursive: true });
    for (const folder of ["browser", "channel"]) {
      cpSync(join(fixture, "m34", folder), join(runtime, "m34", folder), { recursive: true });
    }
    cpSync(join(fixture, "m5/store-client.mjs"), join(runtime, "m5/store-client.mjs"));
    writeFileSync(stamp, `${sourceHead}\n`);
  } finally {
    if (mounted) layerfs(["workspace", "unmount", `host:${name}`]);
    rmdirSync(mount);
  }
}

function installFixtures() {
  const { items } = layerfs(["project", "list", "--store", store, "--limit", "100"]);
  const installed = new Set(items.map(item => item.project));
  for (const [name, readme] of [
    ["terminal-demo", "This project is mounted from the M5 PostgreSQL Store."],
    ["terminal-notes", "This project has its own LayerFS history and Workspaces."],
  ]) {
    const project = `${store}/${name}`;
    if (!installed.has(project)) {
      const path = join(app, ".local/fixtures", name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "README.md"), `# ${name}\n\n${readme}\n`);
      if (name === "terminal-demo") writeFileSync(join(path, "shared.txt"), "Shared starting bytes.\n");
      layerfs(["project", "init", project, path]);
    }
    const branches = layerfs(["branch", "list", project]);
    if (!branches.items.some(item => item.branch === "work")) layerfs(["branch", "fork", project, "work", "main"]);
  }
}

exportRuntime();
installFixtures();
console.log("Pinned M5 runtime and terminal fixture projects are ready.");
