import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request as upstreamRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const app = dirname(fileURLToPath(import.meta.url));
const lab = resolve(process.env.TERMINAL_LAB_ROOT ?? join(app, ".."));
const runtime = join(app, ".local/runtime");
const storeName = process.env.TERMINAL_STORE ?? "unk-m5-pg";
const port = Number(process.env.TERMINAL_PORT ?? 47672);
const gatewayPort = Number(process.env.TERMINAL_GATEWAY_PORT ?? 47673);
const gatewayBinary = join(lab, "unk-lab/state/m5-pg-bin/m5-gateway-linux-arm64");
const instance = process.env.TERMINAL_LIMA ?? "layerfs-86fb871f-unk-lima";
const sshConfig = join(homedir(), ".lima", instance, "ssh.config");
const sshTarget = `lima-${instance}`;
const scratch = `/tmp/unkernel-terminal-${randomBytes(12).toString("hex")}`;
const origin = `http://127.0.0.1:${port}`;
const hostHeader = `127.0.0.1:${port}`;
const { serveDebianPackages } = await import("./scripts/browser-packages.mjs").catch(error => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});
import { serveGuestPreviewHost } from "./scripts/browser-preview-host.mjs";

const assets = new Map([
  ["/guest-browser/preview-server-arm64", join(lab, "unk-lab/state/desktop-browser-bin/preview-server-arm64")],
  ["/", join(app, "public/index.html")],
  ["/distro/debian.erofs", join(homedir(), ".cache/unkernel/v0.3.0-261202-b033dc7/debian.erofs")],
  ["/wasm/layerfs.wasm", join(lab, "unk-lab/state/m5-pg-bin/store-boundary-dev.wasm")],
  ["/pi-runtime/node-pi.tar.gz", join(app, ".local/pi-runtime/node-pi.tar.gz")],
  ["/relay/layerfs-relay", join(lab, "unk-lab/state/m2-s5-bin/layerfs-relay")],
  ["/vendor/xterm/xterm.mjs", join(app, "node_modules/@xterm/xterm/lib/xterm.mjs")],
  ["/vendor/xterm/xterm.mjs.map", join(app, "node_modules/@xterm/xterm/lib/xterm.mjs.map")],
  ["/vendor/xterm/xterm.css", join(app, "node_modules/@xterm/xterm/css/xterm.css")],
  ["/vendor/xterm/addon-fit.mjs", join(app, "node_modules/@xterm/addon-fit/lib/addon-fit.mjs")],
  ["/vendor/xterm/addon-fit.mjs.map", join(app, "node_modules/@xterm/addon-fit/lib/addon-fit.mjs.map")],
]);
const folders = [
  ["/guest-browser/wland/", join(app, ".local/browser-upstream/package/dist")],
  ["/unkernel/", join(lab, "unk-lab/mnt/node_modules/unkernel/dist")],
  ["/m34/", join(runtime, "m34")],
  ["/browser/", join(runtime, "m34/browser")],
  ["/channel/", join(runtime, "m34/channel")],
  ["/m5/", join(runtime, "m5")],
  ["/", join(app, "public")],
];
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const mime = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".map": "application/json", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".png": "image/png",
};
const requestedProjects = (process.env.TERMINAL_PROJECTS ?? "terminal-demo,terminal-notes")
  .split(",").map(project => project.trim()).filter(Boolean);
let config;


function reply(response, code, fields = {}, body) {
  response.writeHead(code, { ...headers, ...fields }).end(body);
}

function findAsset(path) {
  const exact = assets.get(path);
  if (exact) return exact;
  for (const [prefix, directory] of folders) {
    if (!path.startsWith(prefix)) continue;
    const file = resolve(directory, path.slice(prefix.length));
    if (file.startsWith(directory + sep)) return file;
  }
}

function requestedRange(range, size) {
  const found = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!found || (!found[1] && !found[2]) || size === 0) return;
  const start = found[1] ? Number(found[1]) : Math.max(0, size - Number(found[2]));
  const end = found[1] && found[2] ? Math.min(size - 1, Number(found[2])) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end };
}

function staticFile(incoming, response, path) {
  if (incoming.method !== "GET" && incoming.method !== "HEAD") return reply(response, 405);
  const file = findAsset(path);
  const info = file && statSync(file, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return reply(response, 404);
  const type = mime[extname(file)] ?? "application/octet-stream";
  const rangeHeader = incoming.headers.range;
  const range = rangeHeader && requestedRange(rangeHeader, info.size);
  if (rangeHeader && !range) return reply(response, 416, { "Content-Range": `bytes */${info.size}` });
  const fields = { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": info.size };
  if (range) {
    fields["Content-Range"] = `bytes ${range.start}-${range.end}/${info.size}`;
    fields["Content-Length"] = range.end - range.start + 1;
  }
  response.writeHead(range ? 206 : 200, { ...headers, ...fields });
  if (incoming.method === "HEAD" || info.size === 0) return response.end();
  const stream = createReadStream(file, range || undefined);
  stream.once("error", error => response.destroy(error));
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}

function forwardStore(incoming, outgoing, path) {
  if (incoming.method !== "POST" || incoming.headers.origin !== origin) return reply(outgoing, 403);
  const contentLength = Number(incoming.headers["content-length"]);
  if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > 8 * 1024 * 1024) {
    return reply(outgoing, 400);
  }
  const upstream = upstreamRequest({
    hostname: "127.0.0.1", port: gatewayPort, method: "POST", path, agent: false,
    headers: { "Content-Type": "application/octet-stream", "Content-Length": contentLength, "X-M5-Cohort": "terminal" },
  }, response => {
    outgoing.writeHead(response.statusCode ?? 502, { ...response.headers, ...headers });
    response.pipe(outgoing);
  });
  upstream.setTimeout(48_000, () => upstream.destroy());
  upstream.on("error", () => {
    if (outgoing.headersSent) outgoing.destroy();
    else reply(outgoing, 502);
  });
  incoming.on("aborted", () => upstream.destroy());
  outgoing.once("close", () => {
    if (!outgoing.writableEnded) upstream.destroy();
  });
  incoming.pipe(upstream);
}

const server = createServer((incoming, response) => {
  if (serveGuestPreviewHost(incoming, response, {publicDir: join(app, "public"), hostHeader, headers})) return;
  if (incoming.headers.host !== hostHeader || !incoming.url?.startsWith("/")) return reply(response, 403);
  try {
    if (serveDebianPackages?.(incoming, response, headers)) return;
    const path = decodeURIComponent(new URL(incoming.url, origin).pathname);
    if (path.startsWith("/guest-browser/preview/")) return reply(response, 404);
    if (/^\/m5\/rpc\/\d+$/.test(path)) return forwardStore(incoming, response, path);
    if (path === "/terminal-config.json" && incoming.method === "GET") {
      return reply(response, 200, { "Content-Type": mime[".json"] }, JSON.stringify(config));
    }
    if (path === "/favicon.ico") return reply(response, 204);
    staticFile(incoming, response, path);
  } catch {
    if (response.headersSent) response.destroy();
    else reply(response, 400);
  }
});

function ssh(command, options = {}) {
  return execFileSync("/usr/bin/ssh", ["-F", sshConfig, "-o", "BatchMode=yes", sshTarget, command], {
    stdio: "ignore", timeout: 10_000, ...options,
  });
}

function layerfs(args) {
  const binary = join(lab, "lab/bin/layerfs");
  return JSON.parse(execFileSync(binary, args, {
    env: { ...process.env, LAYERFS_ROOT: join(lab, "lab/home") },
    cwd: lab, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
  }));
}

function projectCatalogue() {
  const projects = requestedProjects.map(project => {
    const { items } = layerfs(["branch", "list", `${storeName}/${project}`]);
    const branches = items.map(item => item.branch).filter(branch => branch !== "main");
    if (branches.length === 0) throw new Error(`Project ${project} has no writable Branch`);
    return { project, branches };
  });
  if (!projects.length) throw new Error("Select a LayerFS Project in TERMINAL_PROJECTS");
  const first = projects[0];
  return {
    projects, defaultProject: first.project,
    defaultBranch: first.branches.includes("work") ? "work" : first.branches[0],
    defaultWorkspace: "terminal-main", memoryMiB: 1024,
    storeBinding: `terminal-${storeName}`, storePath: `/terminal-${storeName}`,
    cacheNamespace: `terminal-${storeName}-v1`,
  };
}

function connectionUrl() {
  const store = layerfs(["store", "get", storeName, "--detail"]);
  if (store.engine !== "postgresql" || typeof store.url !== "string") throw new Error("Expected the M5 PostgreSQL Store");
  const url = new URL(store.url);
  url.username = store.user;
  const secret = process.env.TERMINAL_PG_PASSWORD_FILE ?? join(lab, "unk-lab/secret/pg-password");
  url.password = readFileSync(secret, "utf8").trimEnd();
  return url.href;
}

function listen() {
  return new Promise((accept, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", accept);
  });
}

let gateway;
let prepared = false;
let stopping = false;

function startGateway() {
  if (!existsSync(join(runtime, "source-head"))) throw new Error("Run npm run prepare:lab to export the M5 browser runtime");
  for (const [path, file] of assets) {
    if (path !== "/" && !path.startsWith("/pi-runtime/") && !path.endsWith(".map") && !existsSync(file)) throw new Error(`Missing runtime asset ${path}`);
  }
  const url = connectionUrl();
  config = projectCatalogue();
  ssh(`umask 077; mkdir ${scratch}`);
  prepared = true;
  execFileSync("/usr/bin/scp", ["-q", "-F", sshConfig, gatewayBinary, `${sshTarget}:${scratch}/m5-gateway-linux-arm64`], {
    stdio: "ignore", timeout: 20_000,
  });
  const command = `umask 077; cd ${scratch} || exit 1; chmod 700 m5-gateway-linux-arm64; echo $$ > pid; exec env M5_PORT=${gatewayPort} M5_TEMPLATE=${scratch}/template.sqlite ${scratch}/m5-gateway-linux-arm64`;
  gateway = spawn("/usr/bin/ssh", ["-F", sshConfig, "-S", "none", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-L",
    `127.0.0.1:${gatewayPort}:127.0.0.1:${gatewayPort}`, sshTarget, command], { stdio: ["pipe", "pipe", "pipe"] });
  return new Promise((accept, fail) => {
    const timer = setTimeout(() => fail(new Error("Lima gateway startup timed out")), 18_000);
    let announced = false;
    let log = "";
    gateway.stdout.on("data", data => {
      if (announced) return;
      log = (log + data.toString()).slice(-1024);
      if (log.includes("gateway ready at")) {
        announced = true;
        clearTimeout(timer);
        accept();
      }
    });
    gateway.stderr.resume();
    gateway.stdin.on("error", () => {});
    gateway.once("error", () => {
      clearTimeout(timer);
      fail(new Error("Could not start the Lima SSH connection"));
    });
    gateway.once("exit", code => {
      clearTimeout(timer);
      if (!announced) fail(new Error(`Lima gateway exited during startup (${code})`));
      else if (!stopping) {
        console.error(`Lima gateway exited (${code})`);
        stop(1);
      }
    });
    gateway.stdin.end(url);
  });
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  server.closeAllConnections();
  server.close();
  if (prepared) {
    try {
      ssh(`if test -f ${scratch}/pid; then p=$(cat ${scratch}/pid); ps -p "$p" -o args= | grep -Fq '${scratch}/m5-gateway-linux-arm64' && kill "$p"; fi; rm -rf ${scratch}`);
    } catch {
      console.error("Could not release the terminal gateway's temporary directory in Lima");
    }
  }
  gateway?.kill();
  process.exitCode = code;
}

process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));
try {
  await startGateway();
  await listen();
  console.log(`LayerFS Desktop is listening on ${origin}`);
} catch (error) {
  console.error(error.message);
  stop(1);
}
