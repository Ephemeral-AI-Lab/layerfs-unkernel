const RUNTIME = "/opt/layerfs-pi-node22.22.3-pi0.74.0";
const NODE = RUNTIME + "/bin/node";
const CLI = RUNTIME + "/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
const FIXTURE = RUNTIME + "/fixture-provider.mjs";
const PROFILE = "/run/layerfs-pi";
const ARCHIVE = "/pi-runtime/node-pi.tar.gz";
const TIMEOUT = 65_000;
const RECORD_LIMIT = 1024 * 1024;
const installs = new WeakMap();
const fixtures = new WeakMap();

async function checked(vm, file, args, options) {
  const answer = await vm.exec(file, args, {user: "root", timeout: 15_000, ...options});
  if (answer.exitCode !== 0) {
    throw new Error(answer.stderr.trim().slice(-500) || `Linux process exited with status ${answer.exitCode}.`);
  }
  return answer.stdout.trimEnd();
}

async function install(vm, progress) {
  const installed = await vm.exec("test", ["-f", RUNTIME + "/runtime.json"], {user: "root", timeout: 8_000});
  if (installed.exitCode !== 0) {
    progress("Installing pinned ARM64 Node and Pi in Linux…");
    const stage = await checked(vm, "mktemp", ["-d", RUNTIME + ".tmp.XXXXXXXX"]);
    const proc = await vm.spawn("tar", ["--warning=no-unknown-keyword", "-xf", "-", "-C", stage], {
      user: "root", pty: false, timeout: 10_000,
    });
    proc.stdout.cancel().catch(() => {});
    const tail = new Response(proc.stderr).text();
    try {
      const signal = AbortSignal.timeout(TIMEOUT);
      const bundle = await fetch(ARCHIVE, {signal});
      if (!bundle.ok || !bundle.body) {
        throw new Error(`Pi bundle was unavailable (HTTP ${bundle.status}). Run scripts/pi-prepare.sh and relaunch Pi.`);
      }
      await bundle.body.pipeThrough(new DecompressionStream("gzip")).pipeTo(proc.stdin, {signal});
      const result = await proc.ended;
      const stderr = await tail;
      if (result.type !== "exit" || result.code !== 0) {
        throw new Error(stderr.trim().slice(-500) || "Linux could not extract the Pi bundle.");
      }
      await checked(vm, "mv", ["-T", "--", stage, RUNTIME]);
    } catch (error) {
      await proc.close().catch(() => {});
      await vm.exec("rm", ["-rf", "--", stage], {user: "root", timeout: 10_000}).catch(() => {});
      throw error;
    }
  }
  const probe = await checked(vm, NODE, ["-p", "process.platform + ' ' + process.arch + ' ' + process.version"]);
  if (probe !== "linux arm64 v22.22.3") throw new Error("The guest Pi bundle reported an unexpected Node runtime.");
  return probe;
}

function available(vm, progress) {
  if (!installs.has(vm)) {
    installs.set(vm, install(vm, progress).catch(error => {
      installs.delete(vm);
      throw error;
    }));
  }
  return installs.get(vm);
}

async function workingDirectory(vm, root, directory) {
  if (!directory || directory === "." || directory === "/") return root;
  if (typeof directory !== "string" || directory.length > 4096
      || directory.startsWith("/") || directory.includes("\0") || directory.split("/").includes("..")) {
    throw new Error("Choose a directory within the Pi Workspace.");
  }
  const path = await checked(vm, "realpath", ["-e", "--", root + "/" + directory]);
  if (path !== root && !path.startsWith(root + "/")) throw new Error("That directory leaves the Pi Workspace.");
  const answer = await vm.exec("test", ["-d", path], {user: "root", timeout: 8_000});
  if (answer.exitCode !== 0) throw new Error("That path is not a directory in the Pi Workspace.");
  return path;
}

export async function preparePiSpawn({vm, options, slot, send}) {
  const progress = message => send("pi-status", {id: options.id, message});
  await slot.ready;
  const cwd = await workingDirectory(vm, slot.target, options.directory);
  await available(vm, progress);
  const profile = PROFILE + "/" + (options.fixture ? "fixture" : "agent") + "-" + slot.name;
  await checked(vm, "install", ["-d", "-m", "0700", "--", profile]);
  const args = [CLI, "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"];
  if (options.fixture) {
    if (!fixtures.has(vm)) {
      const load = (async () => {
        const response = await fetch("/pi/fixture-provider.mjs", {signal: AbortSignal.timeout(10_000)});
        if (!response.ok) throw new Error("Cannot load the deterministic Pi fixture provider.");
        await checked(vm, "sh", ["-ec", 'umask 022; cat > "$1.tmp"; mv -fT -- "$1.tmp" "$1"', "sh", FIXTURE], {
          input: await response.text(),
        });
      })().catch(error => {
        fixtures.delete(vm);
        throw error;
      });
      fixtures.set(vm, load);
    }
    await fixtures.get(vm);
    args.push("--extension", FIXTURE, "--provider", "layerfs-fixture", "--model", "fixture");
  }
  if (options.rpc) args.push("--mode", "rpc");
  progress("Starting Pi 0.74.0 in the Workspace…");
  return {
    file: NODE, args, cwd,
    env: {
      PI_CODING_AGENT_DIR: profile,
      PI_OFFLINE: "1",
      PATH: RUNTIME + "/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    },
  };
}

function text(value, limit = 6000) {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function protocolEvent(record) {
  switch (record.type) {
    case "response": {
      const model = record.data?.model;
      return {
        type: "response", command: record.command, success: record.success,
        model: model ? {id: text(model.id, 120), provider: text(model.provider, 120)} : undefined,
        error: text(record.error, 1200),
      };
    }
    case "message_update": {
      const update = record.assistantMessageEvent;
      if (update?.type === "text_delta") return {type: "text", value: text(update.delta)};
      return null;
    }
    case "tool_execution_start":
    case "tool_execution_end":
      return {
        type: record.type, name: text(record.toolName, 120), call: text(record.toolCallId, 160),
        failed: Boolean(record.isError),
        result: text(record.result?.content?.find(block => block.type === "text")?.text, 1600),
      };
    case "agent_end": {
      const message = record.messages?.at(-1);
      return {type: record.type, error: text(message?.errorMessage, 1200)};
    }
    default:
      return null;
  }
}

async function receive(stdout, report) {
  const scanner = stdout.pipeThrough(new TextDecoderStream()).getReader();
  let prefix = "";
  try {
    for (;;) {
      const {value, done} = await scanner.read();
      if (done) return;
      let offset = 0;
      for (let end = value.indexOf("\n", offset); end !== -1; end = value.indexOf("\n", offset)) {
        const line = prefix + value.slice(offset, end);
        if (line.length > RECORD_LIMIT) throw new Error("Pi produced an oversized RPC message.");
        prefix = "";
        offset = end + 1;
        if (!line.trim()) continue;
        const event = protocolEvent(JSON.parse(line));
        if (event) report(event);
      }
      prefix += value.slice(offset);
      if (prefix.length > RECORD_LIMIT) throw new Error("Pi produced an oversized RPC message.");
    }
  } finally {
    await scanner.cancel().catch(() => {});
    scanner.releaseLock();
  }
}

export function createPiActions({getContext, workspaceFor, send}) {
  const running = new Map();
  const rpc = (session, payload) => send("pi-rpc", {...payload, id: session.id});

  function write(session, payload) {
    const encoded = new TextEncoder().encode(JSON.stringify(payload) + "\n");
    return session.stdin.write(encoded);
  }

  async function close(id) {
    const session = running.get(id);
    if (!session) return;
    session.closing = true;
    if (session.proc) {
      await session.proc.close();
    }
  }

  return {
    async "pi-rpc-open"(options) {
      const {id} = options;
      const {vm} = getContext();
      if (!vm || typeof id !== "string" || running.has(id)) throw new Error("Pi cannot open this session.");
      const slot = workspaceFor(options);
      if (slot.unmounting) throw new Error("The Pi Workspace is unmounting.");
      const session = {id, slot, closing: false};
      running.set(id, session);
      slot.attached.add(id);
      const release = () => {
        running.delete(id);
        slot.attached.delete(id);
      };
      try {
        const spawn = await preparePiSpawn({vm, options: {...options, rpc: true}, slot, send});
        if (session.closing) throw new Error("Pi launch canceled.");
        const proc = await vm.spawn(spawn.file, spawn.args, {cwd: spawn.cwd, env: spawn.env, pty: false, user: "root"});
        session.proc = proc;
        session.stdin = proc.stdin.getWriter();
        proc.stderr.cancel().catch(() => {});
        void receive(proc.stdout, event => rpc(session, event)).catch(error => {
          if (!session.closing) rpc(session, {type: "error", error: error.message});
          return close(id).catch(() => {});
        }).finally(async () => {
          const ended = await proc.ended.catch(() => null);
          session.stdin.releaseLock();
          release();
          rpc(session, {type: "exit", code: ended?.code, requested: session.closing});
        });
        if (session.closing) {
          await close(id);
          throw new Error("Pi launch canceled.");
        }
        await write(session, {type: "get_state"});
        return {project: slot.project, branch: slot.branch, workspace: slot.workspace, path: slot.target};
      } catch (error) {
        if (session.proc) await close(id).catch(() => {});
        else release();
        throw error;
      }
    },
    async "pi-rpc-command"(id, command, message) {
      const session = running.get(id);
      if (!session?.stdin || session.closing) throw new Error("The Pi panel has no running session.");
      if (command === "abort") return write(session, {type: "abort"});
      if (command !== "prompt" || typeof message !== "string" || !message.trim() || message.length > 16_000) {
        throw new Error("Enter a valid Pi prompt.");
      }
      return write(session, {type: "prompt", message});
    },
    "pi-rpc-close": close,
    async "pi-shutdown"() {
      for (const id of [...running.keys()]) await close(id);
    },
  };
}
