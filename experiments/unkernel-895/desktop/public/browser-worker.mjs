import { createGraphicsActions } from "./guest-browser/graphics-worker.mjs";

const SERVER = "/run/layerfs-terminal/preview-server";
const MAX_REQUESTS = 12;
const MAX_PATH = 4096;
const REQUEST_TIMEOUT = 15_000;

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a guest port from 1 to 65535.");
  return port;
}

function guestUrl(port, path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.length > MAX_PATH) {
    throw new Error("Enter an HTTP path beginning with /.");
  }
  const base = new URL(`http://127.0.0.1:${portNumber(port)}`);
  const url = new URL(path, base);
  if (url.origin !== base.origin) throw new Error("Preview connects to guest loopback only.");
  return url.href;
}

function forwardBody(body, release) {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          controller.close();
          release();
        } else controller.enqueue(item.value);
      } catch (error) {
        controller.error(error);
        release();
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  }, {highWaterMark: 0});
}

async function readStart(pty) {
  const reader = pty.output.getReader();
  const decoder = new TextDecoder();
  let line = "";
  let ready;
  try {
    while (line.length < 2048) {
      const {value, done} = await reader.read();
      if (done) break;
      line += decoder.decode(value, {stream: true});
      const match = /^Listening (\d+)\r?\n/.exec(line);
      if (match) {
        ready = portNumber(match[1]);
        break;
      }
    }
    if (!ready) throw new Error(line.trim() || "The guest preview server ended during startup.");
    return ready;
  } finally {
    reader.releaseLock();
  }
}

export function createBrowserActions(context) {
  const {getContext, workspaceFor, send, LayerfsRefusal} = context;
  let server;
  let binary;
  const requests = new Map();

  async function install(vm) {
    const response = await fetch("/guest-browser/preview-server-arm64");
    if (!response.ok) throw new Error(`The ARM64 preview server is unavailable (HTTP ${response.status}).`);
    const input = new Uint8Array(await response.arrayBuffer());
    const installed = await vm.exec("bash", ["-ec", `umask 022; cat > ${SERVER}; chmod 755 ${SERVER}`], {
      input, user: "root", timeout: 10_000,
    });
    if (installed.exitCode !== 0) throw new Error(installed.stderr.trim() || "Could not install the preview server.");
  }

  async function start(fields) {
    const {vm} = getContext();
    if (server) throw new Error("Stop the current Workspace server first.");
    const task = {cancelled: false, lease: Symbol("managed Preview HTTP server")};
    server = task;
    let timeout;
    try {
      const slot = task.slot = workspaceFor(fields);
      if (slot.unmounting) throw new LayerfsRefusal("Busy", "This Workspace is unmounting.");
      slot.attached.add(task.lease);
      await slot.ready;
      binary ??= install(vm).catch(error => { binary = undefined; throw error; });
      await binary;
      if (task.cancelled) throw new Error("Workspace server startup cancelled.");
      task.pty = await vm.spawn(SERVER, [], {cwd: slot.target, user: "root", cols: 80, rows: 24});
      if (task.cancelled) throw new Error("Workspace server startup cancelled.");
      const wait = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("The guest preview server did not report its listening port.")), 10_000);
      });
      const port = task.port = await Promise.race([readStart(task.pty), wait]);
      void task.pty.ended.then(result => {
        slot.attached.delete(task.lease);
        if (server !== task) return;
        server = undefined;
        send("browser-server-ended", {port, exit: result.code ?? result.type});
      }).catch(() => {});
      return {port, path: slot.target};
    } catch (error) {
      if (server === task) server = undefined;
      await task.pty?.close().catch(() => {});
      task.slot?.attached.delete(task.lease);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function stop() {
    const task = server;
    if (!task) return;
    server = undefined;
    task.cancelled = true;
    try { await task.pty?.close(); }
    finally { task.slot?.attached.delete(task.lease); }
  }

  async function probe(port) {
    const {vm} = getContext();
    const response = await vm.fetch(guestUrl(port, "/"), {
      method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    return {status: response.status};
  }

  async function relay({id, port, path, method}) {
    if (typeof id !== "string" || requests.has(id)) throw new Error("Invalid Preview request.");
    if (!["GET", "HEAD"].includes(method)) throw new Error("Preview serves GET and HEAD requests.");
    if (requests.size >= MAX_REQUESTS) throw new Error("The guest has too many active Preview requests.");
    const {vm} = getContext();
    const abort = new AbortController();
    const release = () => requests.delete(id);
    requests.set(id, abort);
    try {
      const response = await vm.fetch(guestUrl(port, path), {
        method,
        headers: {"accept-encoding": "identity"},
        redirect: "manual",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
      });
      const {status, headers, body} = response;
      if (!body) release();
      return {status, headers: [...headers], body: body && forwardBody(body, release)};
    } catch (error) {
      release();
      throw error;
    }
  }

  return {
    ...createGraphicsActions(context),
    "browser-preview-start": start,
    "browser-preview-stop": stop,
    "browser-preview-probe": probe,
    "browser-preview-fetch": relay,
    "browser-preview-cancel"(id) {
      requests.get(id)?.abort();
    },
  };
}
