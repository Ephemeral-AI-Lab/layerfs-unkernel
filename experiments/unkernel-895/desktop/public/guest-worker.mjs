import * as unkernel from "/unkernel/web.mjs";
import { startLayerfs } from "/m34/browser/runtime.mjs";
import { LayerfsRefusal, layerfsApi } from "/m34/channel/lfs.mjs";
import { randomHex } from "/m34/channel/recovery.mjs";
import { attachRelay, bounded, guestExec, installTabRelay } from "/m34/channel/vsock.mjs";
import { CommandStream } from "./guest-command-stream.mjs";
import { createSystemActions } from "./system-worker.mjs";

const ROOT = "/workspaces";
const SHELL_RC = "/run/layerfs-terminal/bashrc";
const OUTPUT_WINDOW = 64 * 1024;
const encoder = new TextEncoder();
const workspaces = new Map();
const sessions = new Map();
let runtime, vm, api, config, disk, storageRoot;
let stopping = false;
let bootTask;
let port = 6201;

const send = (event, detail) => self.postMessage({event, detail});
const relayStatus = (message, extra = {}) => send("status", {message, ...extra});
const bootStage = (stage, message) => relayStatus(message, {stage});
const getContext = () => ({vm,api,runtime,config,disk,storageRoot,sessions,workspaces});
const context = {getContext, workspaceFor, LayerfsRefusal, send};
const absolute = (path) => new URL(path, self.location.origin).href;

async function asset(path) {
  const response = await fetch(absolute(path));
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
  return response;
}

async function bootstrap(options) {
  config = options;
  if (!self.crossOriginIsolated || !WebAssembly.Suspending) {
    throw new Error("This terminal needs cross-origin isolation and WebAssembly JSPI.");
  }
  bootStage("linux", "Booting the Linux ARM64 guest");
  const wasm = asset(config.wasmUrl ?? "/wasm/layerfs.wasm").then(response => response.arrayBuffer());
  const shellRc = asset("/guest-bashrc.sh").then(response => response.text());
  // Asset requests run beside kernel startup. Keep rejection handled while
  // the guest boots, then let the awaited request report its own error.
  wasm.catch(() => {});
  shellRc.catch(() => {});
  const kernel = await unkernel.loadKernelModule(absolute("/unkernel/unkernel.wasm"), {smp: config.cpus > 1});
  const template = unkernel.bundledBoot(kernel).datadisk;
  if (!template) throw new Error("This unkernel build has no guest disk template.");
  disk = await unkernel.openDataDisk({
    template, name: config.diskName, size: 4 * 1024 ** 3,
    ...(config.persistDisk ? {backend: "opfs"} : {mode: "snapshot", snapshotLimit: -1}),
    onError: error => relayStatus("Guest disk: " + error.message, {error: true}),
  });
  vm = await unkernel.createKernel({
    kernel,
    distro: absolute(config.distroUrl ?? "/distro/debian.erofs"),
    disks: [disk],
    memoryMiB: config.memoryMiB ?? 1024, cpus: config.cpus ?? 2, jit: true, shm: true,
    display: {width: 640, height: 480},
    sound: {onChunk(chunk) {
      const data = chunk.data.slice();
      self.postMessage({event: "browser-graphics-pcm", detail: {...chunk, data}}, [data.buffer]);
    }},
    net: unkernel.fetchRoutes(undefined, {"deb.debian.org": absolute("/guest-browser/debian")}),
    log: () => {},
  });
  vm.onOutput(() => {});
  vm.exited.then(result => {
    if (!stopping) relayStatus("Linux exited (" + (result.reason ?? result.kind ?? result.code ?? "unknown") + ")", {error: true, stage: "halted"});
  });
  await guestExec(vm, "true", [], {timeout: 60_000});
  bootStage("shell", "Linux is ready for processes");
  const ready = await vm.exec("bash", ["-ec", `umask 022; mkdir -p /run/layerfs-terminal ${ROOT}; mount -t tmpfs -o size=1m,mode=0755 tmpfs ${ROOT}; cat > ${SHELL_RC}`], {
    user: "root", input: await shellRc, timeout: 15_000,
  });
  if (ready.exitCode !== 0) throw new Error(`Could not prepare Bash: ${ready.stderr.trim()}`);

  bootStage("layerfs", "Connecting LayerFS to the Store");
  const origin = await navigator.storage.getDirectory();
  const root = storageRoot = await origin.getDirectoryHandle(config.storageName ?? "layerfs-desktop-workspaces-v1", {create: true});
  const extra = new URL(config.storeClientUrl ?? "/m5/store-client.mjs", self.location.origin);
  extra.searchParams.set("cohort", config.cohort ?? "terminal");
  extra.searchParams.set("cache", config.cacheNamespace ?? "terminal-local-v1");
  runtime = await startLayerfs({
    bytes: await wasm, backend: "opfs", root, capMiB: 512, pool: 28,
    extraImports: [extra.href],
  });
  api = layerfsApi(runtime, {root, timeoutMs: 108_000});
  const store = await api.storeOpen({
    path: config.storePath ?? "/terminal-store",
    binding: config.storeBinding ?? "terminal-m5",
    cursorKey: config.storeCursorKey ?? "5f".repeat(32),
    remote: true,
    cacheBytes: config.cacheBytes ?? 4194304,
  });
  await installTabRelay(vm, absolute(config.relayUrl ?? "/relay/layerfs-relay"));
  bootStage("store", "M5 PostgreSQL Store connected");
  return store;
}

function boot(config) {
  if (!bootTask) {
    bootTask = bootstrap(config).catch(async (error) => {
      await api?.storeClose().catch(() => {});
      await runtime?.stop().catch(() => {});
      if (vm) await vm.stop().catch(() => {});
      disk?.close?.();
      throw error;
    });
  }
  return bootTask;
}

function identity(options) {
  const {project, branch, workspace} = options;
  for (const [label, value] of Object.entries({project, branch, workspace})) {
    if (typeof value !== "string" || value.length > 160 || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(`Enter a valid ${label} name.`);
    }
  }
  return JSON.stringify([project, branch, workspace]);
}

async function mount(slot) {
  const {key, project, branch, workspace} = slot;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key)));
  const hash = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  const name = `term-${hash.slice(0, 24)}`;
  const label = workspace.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);
  let target = `${ROOT}/${label || "workspace"}-${hash.slice(0, 8)}`;
  let spec = {name, project, branch};
  for await (const previous of api.recoverable()) {
    if (previous.name === name && previous.project === project && previous.branch === branch) {
      ({target, ...spec} = previous);
      break;
    }
  }
  // The relay owns creation and cleanup of the final mount directory.
  const relay = await attachRelay({vm, rt: runtime, api, port: port++, workspace: spec, target});
  // Keep custody if the initial reply is uncertain and a mount may exist.
  slot.name = name;
  slot.target = target;
  slot.relay = relay;
  slot.recovered = Boolean(spec.adopt);
  slot.mounted = await relay.mounted;
  return slot.mounted;
}

function workspaceFor(options) {
  const key = identity(options);
  let slot = workspaces.get(key);
  if (slot) return slot;
  const {project, branch, workspace} = options;
  slot = {key, project, branch, workspace, attached: new Set()};
  workspaces.set(key, slot);
  slot.ready = mount(slot).catch((error) => {
    if (error.code !== "Unknown") workspaces.delete(key);
    throw error;
  });
  return slot;
}

function terminalSize(value, fallback, max) {
  return Number.isInteger(value) ? Math.min(max, Math.max(1, value)) : fallback;
}

function releaseOutput(session, bytes) {
  session.outstanding = Math.max(0, session.outstanding - bytes);
  session.credit?.resolve();
  session.credit = undefined;
}

async function output(session, part) {
  for (let start = 0; start < part.length; start += OUTPUT_WINDOW) {
    const stop = Math.min(start + OUTPUT_WINDOW, part.length);
    const size = stop - start;
    while (!session.closing && session.outstanding + size > OUTPUT_WINDOW) {
      session.credit ??= Promise.withResolvers();
      await session.credit.promise;
    }
    if (session.closing) return;
    const data = part.slice(start, stop);
    session.outstanding += size;
    self.postMessage({event: "output", detail: {id: session.id, data}}, [data.buffer]);
  }
}

async function drain(session, nonce) {
  const report = (event) => (detail) => send(event, {id: session.id, ...detail});
  const stream = nonce ? new CommandStream(nonce, {start: report("command-start"), end: report("command-end"), ready: report("prompt")}) : null;
  const reader = session.pty.output.getReader();
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      if (stream) for (const bytes of stream.push(value)) await output(session, bytes);
      else await output(session, value);
    }
    if (stream) await output(session, stream.flush());
  } catch (error) {
    if (!session.closing) relayStatus(error.message, {id: session.id, error: true});
  } finally {
    reader.releaseLock();
    session.slot.attached.delete(session.id);
    session.slot.lastClosed = session.id;
    const result = await session.pty.ended.catch(() => null);
    const exitCode = result?.type === "exit" ? result.code : null;
    stream?.finish(exitCode);
    sessions.delete(session.id);
    report("exit")({
      exitCode,
      reason: result?.type ?? "lost",
    });
  }
}

async function terminalDirectory(target, directory) {
  if (!directory || directory === ".") return target;
  if (typeof directory !== "string" || directory.startsWith("/") || directory.split("/").includes("..") || directory.includes("\0")) {
    throw new Error("Use a directory within this Workspace.");
  }
  const answer = await vm.exec("realpath", ["-e", "--", target + "/" + directory], {timeout: 5_000});
  const path = answer.stdout.trimEnd();
  if (answer.exitCode !== 0 || (path !== target && !path.startsWith(target + "/"))) {
    throw new Error("Could not open that Workspace directory.");
  }
  return path;
}

async function open(options) {
  if (!bootTask || stopping) throw new Error("The guest is powered off or shutting down.");
  await bootTask;
  const {id, cols, rows} = options;
  if (typeof id !== "string" || !id || sessions.has(id)) throw new Error("Invalid or duplicate terminal ID.");
  const slot = workspaceFor(options);
  if (slot.unmounting) throw new LayerfsRefusal("Busy", "This Workspace is unmounting.");
  const session = {id, slot, outstanding: 0, closing: false};
  sessions.set(id, session);
  slot.attached.add(id);
  try {
    const mounted = await slot.ready;
    const nonce = options.program === "pi" ? null : randomHex(16);
    let plan;
    if (options.program === "pi") {
      const {preparePiSpawn} = await import("./pi-worker.mjs");
      plan = await preparePiSpawn({vm, options, slot, send});
    } else {
      plan = {
        file: "bash", args: ["--noprofile", "--rcfile", SHELL_RC, "-i"],
        cwd: await terminalDirectory(slot.target, options.directory),
        env: {LFS_TERMINAL_NONCE: nonce},
      };
    }
    if (session.closing || stopping) throw new Error("The session was closed while it was opening.");
    session.pty = await vm.spawn(plan.file, plan.args, {
      cwd: plan.cwd, user: "root", term: "xterm-256color",
      cols: terminalSize(cols, 80, 1000), rows: terminalSize(rows, 24, 500), env: plan.env,
    });
    if (session.closing || stopping) {
      await session.pty.close();
      throw new Error("The session was closed while it was opening.");
    }
    session.drained = drain(session, nonce);
    session.drained.catch(() => {});
    const {project, branch, workspace, target: path, recovered} = slot;
    return {id, project, branch, workspace, path, base: mounted.base, recovered};
  } catch (error) {
    sessions.delete(id);
    slot.attached.delete(id);
    throw error;
  }
}

function workspaceByTerminal(id) {
  const slot = sessions.get(id)?.slot ?? Array.from(workspaces.values()).find(item => item.lastClosed === id);
  if (!slot) throw new Error("This terminal has no mounted Workspace.");
  return slot;
}

async function close(id) {
  const session = sessions.get(id);
  if (!session) return;
  session.closing = true;
  if (!session.pty) return;
  releaseOutput(session, session.outstanding);
  await session.pty.close();
  await session.drained;
}

async function unmount(id) {
  const slot = workspaceByTerminal(id);
  if (slot.fileUploads > 0 || slot.fileChanges) throw new LayerfsRefusal("Busy", "Wait for the active Workspace operation to finish.");
  if (slot.unmounting || Array.from(slot.attached).some(other => other !== id)) {
    throw new LayerfsRefusal("Busy", "Close the other apps using this Workspace before unmounting.");
  }
  slot.unmounting = true;
  try {
    await slot.ready;
    const status = await api.status({name: slot.name});
    if ((status.overlay?.inodes ?? 0) > 0 || (status.overlay?.entries ?? 0) > 0) {
      throw new LayerfsRefusal("Dirty", "Commit this Workspace's edits before unmounting.");
    }
    await close(id);
    const answer = await slot.relay.unmount();
    workspaces.delete(slot.key);
    const relay = await bounded(slot.relay.done, 10_000, "relay exit");
    if (relay.exitCode !== 0 || relay.streamError) throw new Error("Workspace unmounted, but the relay reported an error.");
    return answer;
  } finally {
    slot.unmounting = false;
  }
}

async function changeWorkspace(slot, action) {
  if (slot.fileUploads > 0 || slot.fileChanges || slot.unmounting) {
    throw new LayerfsRefusal("Busy", "Wait for the active Workspace operation to finish.");
  }
  slot.fileChanges = true;
  try { return await action(); }
  finally { slot.fileChanges = false; }
}

async function shutDown(resetDisk) {
  if (stopping) throw new Error("Linux is already shutting down.");
  stopping = true;
  try {
    if (loadedActions.pi) await (await loadedActions.pi)["pi-shutdown"]?.();
    for (const id of [...sessions.keys()]) await close(id);
    if (vm && !await vm.sync({timeout: 8_000})) throw new Error("The guest disk has not finished writing.");
    await disk?.flush();
    await vm?.stop();
    disk?.close?.();
    if (resetDisk) await unkernel.resetDataDisk({name: config.diskName, backend: "opfs"});
  } catch (error) {
    stopping = false;
    throw error;
  }
}

const actions = {
  boot, open, close, unmount, "system-shutdown": shutDown,
  ...createSystemActions(context),
  async commit(id, message) {
    const slot = workspaceByTerminal(id);
    await slot.ready;
    return changeWorkspace(slot, () => api.commit({name: slot.name, message: message || `Terminal changes in ${slot.workspace}`}));
  },
  async update(id) {
    const slot = workspaceByTerminal(id);
    await slot.ready;
    return changeWorkspace(slot, () => api.update({name: slot.name}));
  },
  async "workspace-status"(id) {
    const slot = workspaceByTerminal(id);
    await slot.ready;
    return api.status({name: slot.name});
  },
};

const appActions = {
  "files": () => import("./files-worker.mjs").then(module => module.createFilesActions(context)),
  "browser": () => import("./browser-worker.mjs").then(module => module.createBrowserActions(context)),
  "pi": () => import("./pi-worker.mjs").then(module => module.createPiActions(context)),
};
const loadedActions = {};

async function findAction(operation) {
  if (Object.hasOwn(actions, operation)) return actions[operation];
  const prefix = operation.split("-", 1)[0];
  if (!Object.hasOwn(appActions, prefix)) throw new Error("Unknown guest operation.");
  const operations = await (loadedActions[prefix] ??= appActions[prefix]());
  if (!Object.hasOwn(operations, operation)) throw new Error("Unknown guest operation.");
  return operations[operation];
}

self.addEventListener("message", async ({data: message}) => {
  const {operation, id, request} = message;
  try {
    if (operation === "input") {
      if (typeof message.data === "string" || message.data instanceof Uint8Array) {
        await sessions.get(id)?.pty?.write(message.data);
      }
    } else if (operation === "resize") {
      sessions.get(id)?.pty?.resize(terminalSize(message.cols, 80, 1000), terminalSize(message.rows, 24, 500));
    } else if (operation === "ack") {
      const session = sessions.get(id);
      if (session && Number.isSafeInteger(message.bytes) && message.bytes > 0) releaseOutput(session, message.bytes);
    } else {
      const action = await findAction(operation);
      const value = await action(...message.args);
      const transfer = [];
      if (value?.body instanceof ReadableStream) transfer.push(value.body);
      if (value?.writable instanceof WritableStream) transfer.push(value.writable);
      if (value?.bytes instanceof Uint8Array && value.bytes.buffer instanceof ArrayBuffer) transfer.push(value.bytes.buffer);
      self.postMessage({request, value}, transfer);
    }
  } catch (error) {
    if (request !== undefined) {
      self.postMessage({request, error: {message: error.message ?? String(error), code: error.code, detail: error.detail}});
    } else {
      relayStatus(error.message ?? String(error), {id, error: true});
    }
  }
});
