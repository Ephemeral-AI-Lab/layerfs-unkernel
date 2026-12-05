import { domCodeToLinux } from "/unkernel/web.mjs";

const WAYLAND_PORT = 1023;
const MAX_FRAME_BYTES = 24 * 1024 * 1024;
const APP_PACKAGES = {
  firefox: ["firefox-esr=153.8.0esr-1~deb13u1", "fonts-dejavu-core=2.37-8"],
  editor: ["mousepad=0.6.3-1"],
};
const COMMANDS = {firefox: "firefox-esr", editor: "mousepad", glimmer: "glimmer"};
const FIREFOX_PROFILE = "/home/user/.cache/layerfs-firefox";

const PACKAGES_OPTIONS = [
  "-o", "Acquire::Retries=0", "-o", "Acquire::Languages=none",
  "-o", "Acquire::http::Timeout=25", "-o", "Dpkg::Use-Pty=0", "-q",
];

function running(result) {
  return result.type === "exit" && result.code === 0;
}

function listenOutput(stream, callback) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  return (async () => {
    let pending = "";
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        pending += decoder.decode(value, {stream: true});
        const lines = pending.split(/[\r\n]+/);
        pending = lines.pop().slice(-2048);
        for (const line of lines) if (line) callback(line.slice(0, 2048));
      }
      if (pending) callback(pending);
    } finally {
      reader.releaseLock();
    }
  })();
}

export function createGraphicsActions({getContext, workspaceFor, send}) {
  let listener;
  let connection;
  let openingLink = false;
  let updateComplete = false;
  let process;
  let frameCount = 0;
  const buffers = new Map();

  function setStatus(app, state, message) {
    send("browser-graphics-status", {app, state, message});
  }

  async function runTracked(vm, job, command, args, options, sink) {
    if (job.cancelled) throw new Error("Guest app startup cancelled.");
    const child = await vm.spawn(command, args, {pty: false, ...options, signal: job.abort.signal});
    job.child = child;
    if (job.cancelled) {
      await child.close();
      throw new Error("Guest app startup cancelled.");
    }
    await child.stdin.getWriter().close();
    const drains = [listenOutput(child.stdout, sink), listenOutput(child.stderr, sink)];
    const result = await child.ended;
    await Promise.all(drains);
    return result;
  }

  async function install(vm, job, app, sink) {
    const command = COMMANDS[app];
    const found = await vm.exec("dpkg-query", ["-W", "-f", "${Status}", command], {user: "root", timeout: 5000});
    if (found.stdout.trim() === "install ok installed") return;

    setStatus(app, "installing", `Installing ${command} in Linux…`);
    const aptOptions = {user: "root", env: {DEBIAN_FRONTEND: "noninteractive"}};
    if (!updateComplete) {
      const refresh = await runTracked(vm, job, "apt-get", [...PACKAGES_OPTIONS, "update"], aptOptions, sink);
      if (!running(refresh)) throw new Error("Debian's package index could not be refreshed.");
      updateComplete = true;
    }
    const setup = await runTracked(vm, job, "dpkg", ["--configure", "-a"], aptOptions, sink);
    if (!running(setup)) throw new Error("Debian could not finish configuring an earlier installation.");
    const result = await runTracked(vm, job, "apt-get", [
      ...PACKAGES_OPTIONS, "install", "--no-install-recommends", "-y", ...APP_PACKAGES[app],
    ], aptOptions, sink);
    if (!running(result)) throw new Error(`Debian could not install the pinned ${command} package.`);
  }

  async function start(app, options = {}) {
    if (!Object.hasOwn(COMMANDS, app)) throw new Error("Unknown guest app.");
    if (process) throw new Error("Close the running guest app first.");
    const {vm} = getContext();
    const job = process = {app, cancelled: false, abort: new AbortController(), lease: Symbol("Mousepad guest editor")};
    let lastLine = "";
    let packageError = "";
    let lastMessage = 0;
    let state = "starting";
    const sink = line => {
      lastLine = line;
      if (/^Err:|^E: Failed to fetch|^dpkg: error/.test(line)) packageError = line;
      if (performance.now() - lastMessage > 300) {
        lastMessage = performance.now();
        setStatus(app, state, line);
      }
    };
    const execute = async () => {
      let editorFile;
      if (app === "editor" && options.workspace) {
        const slot = job.slot = workspaceFor(options.workspace);
        if (slot.unmounting) throw new Error("This Workspace is unmounting.");
        slot.attached.add(job.lease);
        await slot.ready;
        if (options.editorPath) {
          const path = options.editorPath;
          if (typeof path !== "string" || path.startsWith("/") || /[\x00-\x1f\x7f]/.test(path) ||
              path.split("/").some(part => !part || part === "." || part === "..")) {
            throw new Error("Enter a relative file path inside the Workspace.");
          }
          const canonical = await vm.exec("realpath", ["-m", "--", `${slot.target}/${path}`], {user: "root", timeout: 5000});
          editorFile = canonical.stdout.trimEnd();
          if (canonical.exitCode !== 0 || !editorFile.startsWith(slot.target + "/")) {
            throw new Error("That file resolves outside the Workspace.");
          }
        }
      } else if (app === "editor" && options.editorPath) {
        throw new Error("Select a Workspace in Terminal before opening a file.");
      }
      if (app !== "glimmer") {
        state = "installing";
        await install(vm, job, app, sink);
        const prep = await vm.exec("/usr/lib/kw/bin/wland", ["--boot"], {user: "root", timeout: 9000, signal: job.abort.signal});
        if (prep.exitCode !== 0) throw new Error(prep.stderr.trim() || "The guest Wayland relay could not start.");
      }
      state = "starting";
      if (app === "glimmer") {
        if (!vm.evdev) throw new Error("This guest boot did not enable the framebuffer.");
        const result = await runTracked(vm, job, "glimmer", [], {user: "root"}, sink);
        if (!running(result)) throw new Error(lastLine || "Glimmer stopped unexpectedly.");
        return result;
      }

      let args;
      let user;
      let cwd;
      let env;
      if (app === "firefox") {
        user = "user";
        const result = await vm.exec("bash", ["-ec",
          'mkdir -p "$1"; printf "%s\\n" "$2" > "$1/user.js"', "bash", FIREFOX_PROFILE,
          [
            'user_pref("browser.shell.checkDefaultBrowser", false);',
            'user_pref("browser.startup.homepage_override.mstone", "ignore");',
            'user_pref("browser.tabs.warnOnClose", false);',
            'user_pref("browser.aboutwelcome.enabled", false);',
            'user_pref("datareporting.policy.firstRunURL", "");',
            'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
            'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
            'user_pref("dom.ipc.processCount", 2);',
          ].join("\n"),
        ], {user, timeout: 5000, signal: job.abort.signal});
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not prepare the Linux Firefox profile.");
        let url = "about:blank";
        if (options.previewPort) {
          const port = Number(options.previewPort);
          const path = String(options.previewPath ?? "/");
          if (Number.isInteger(port) && port >= 1 && port <= 65535 && path.startsWith("/") && !path.startsWith("//")) {
            const target = new URL(path, `http://127.0.0.1:${port}`);
            if (target.hostname === "127.0.0.1" && Number(target.port || 80) === port) url = target.href;
          }
        }
        args = [COMMANDS[app], "--no-remote", "--profile", FIREFOX_PROFILE, url];
        env = {MOZ_ENABLE_WAYLAND: "1", XDG_RUNTIME_DIR: "/run/user/1000"};
      } else {
        user = "root";
        env = {XDG_RUNTIME_DIR: "/run/user/0", WAYLAND_DISPLAY: "/run/user/1000/wayland-0"};
        cwd = job.slot?.target;
        args = ["dbus-run-session", "--", COMMANDS[app], "--disable-server"];
        if (editorFile) args.push("--", editorFile);
      }
      setStatus(app, "starting", `Opening ${COMMANDS[app]} in Wayland…`);
      const result = await runTracked(vm, job, "/usr/lib/kw/bin/wland", args, {user, cwd, env}, sink);
      if (!running(result) && !job.cancelled) throw new Error(lastLine || `Guest app ended (${result.code ?? result.type}).`);
      return result;
    };
    job.done = execute().then(() => {
      if (process !== job) return;
      process = undefined;
      setStatus(app, "stopped", "Guest app closed.");
    }).catch(error => {
      if (process !== job) return;
      process = undefined;
      setStatus(app, "error", [error.message, packageError || (lastLine === error.message ? "" : lastLine)].filter(Boolean).join(" "));
    }).finally(() => job.slot?.attached.delete(job.lease));
    return {app};
  }

  async function stop() {
    const job = process;
    if (!job) return;
    process = undefined;
    job.cancelled = true;
    job.abort.abort();
    try { await job.child?.close().catch(() => {}); }
    finally { job.slot?.attached.delete(job.lease); }
    setStatus(job.app, "stopped", "Guest app closed.");
  }

  async function connect() {
    const {vm} = getContext();
    if (!vm.vsock || !vm.shm) throw new Error("This guest cannot open Wayland. Enable shared memory and vsock.");
    if (openingLink) throw new Error("The Wayland connection is already waiting.");
    openingLink = true;
    try {
      listener ??= vm.vsock.listen(WAYLAND_PORT);
      const stream = await listener.accept();
      if (!stream) throw new Error("The Wayland listener closed.");
      const id = crypto.randomUUID();
      connection = {id, stream};
      return {id, body: stream.readable, writable: stream.writable};
    } finally {
      openingLink = false;
    }
  }

  function closeLink(id) {
    if (connection && (id === undefined || connection.id === id)) {
      connection.stream.close();
      connection = undefined;
    }
    if (id === undefined) {
      listener?.close();
      listener = undefined;
      for (const file of buffers.values()) void file.close();
      buffers.clear();
    }
  }

  return {
    "browser-graphics-start": start,
    "browser-graphics-stop": stop,
    "browser-graphics-connect": connect,
    "browser-graphics-close-link": closeLink,
    async "browser-graphics-open-buffer"(handle) {
      const {vm} = getContext();
      if (handle.kind !== "kwshm" || !Number.isSafeInteger(handle.id) ||
          !Number.isSafeInteger(handle.size) || handle.size < 1 || buffers.size >= 256) {
        throw new Error("Wayland supplied an invalid or excess guest buffer.");
      }
      const file = await vm.shm.openId(handle.id);
      if (file.size !== handle.size) {
        await file.close();
        throw new Error("The guest Wayland buffer changed size.");
      }
      const token = crypto.randomUUID();
      buffers.set(token, file);
      return token;
    },
    async "browser-graphics-read-buffer"(token, spans) {
      const file = buffers.get(token);
      if (!file || !Array.isArray(spans) || spans.length > 512) throw new Error("The guest Wayland buffer is unavailable.");
      let length = 0;
      for (const [offset, size] of spans) {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) ||
            offset < 0 || size < 1 || offset + size > file.size) {
          throw new Error("Wayland requested pixels outside the buffer.");
        }
        length += size;
      }
      if (length > MAX_FRAME_BYTES) throw new Error("The guest Wayland frame exceeds the display limit.");
      const bytes = new Uint8Array(length);
      let end = 0;
      for (const [offset, size] of spans) {
        const target = bytes.subarray(end, end + size);
        try {
          if (!file.inPlace) target.set(await file.read(offset, size));
          else file.readSync(offset, size, target);
        } catch (error) {
          if (error.code !== "EAGAIN") throw error;
          target.set(await file.read(offset, size));
        }
        end += size;
      }
      return {bytes};
    },
    async "browser-graphics-close-buffer"(token) {
      const file = buffers.get(token);
      buffers.delete(token);
      await file?.close();
    },
    async "browser-graphics-frame"() {
      const {vm} = getContext();
      if (process?.app !== "glimmer") return null;
      const frame = await vm.readFrame();
      if (!frame) return null;
      frameCount++;
      const {width, height, data} = frame;
      return {width, height, frames: frameCount, bytes: new Uint8Array(data.buffer)};
    },
    "browser-graphics-key"(code, pressed) {
      const {vm} = getContext();
      if (process?.app === "glimmer" && typeof code === "string" && typeof pressed === "boolean") {
        const key = domCodeToLinux(code);
        if (key !== undefined) vm.evdev.key(key, pressed);
      }
    },
  };
}
