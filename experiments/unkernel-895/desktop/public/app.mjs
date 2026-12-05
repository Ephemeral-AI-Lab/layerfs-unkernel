import { Terminal } from "/vendor/xterm/xterm.mjs";
import { FitAddon } from "/vendor/xterm/addon-fit.mjs";
import { GuestClient } from "./guest-client.mjs";
import { createDesktopShell } from "./desktop-shell.mjs";
import { createExtraPty } from "./extra-pty.mjs";

const find = (id) => document.getElementById(id);
const ui = {
  window: find("terminal-window"),
  task: find("terminal-task"),
  minimize: find("minimize-window"),
  maximize: find("maximize-window"),
  tabs: find("terminal-tabs"),
  terminals: find("terminals"),
  empty: find("terminal-empty"),
  emptyTitle: find("terminal-empty-title"),
  emptyMessage: find("terminal-empty-message"),
  newTerminal: find("new-terminal"),
  commit: find("commit-workspace"),
  update: find("update-workspace"),
  unmount: find("unmount-workspace"),
  toggleHistory: find("toggle-history"),
  frame: find("workspace-frame"),
  history: find("command-history"),
  commandList: find("command-list"),
  commandEmpty: find("command-empty"),
  activePath: find("active-path"),
  status: find("status-message"),
  statusLed: find("status-led"),
  connection: find("connection-label"),
  clock: find("desktop-clock"),
  newDialog: find("new-terminal-dialog"),
  newForm: find("new-terminal-form"),
  project: find("new-project"),
  branch: find("new-branch"),
  workspace: find("new-workspace"),
  commitDialog: find("commit-dialog"),
  commitForm: find("commit-form"),
  commitDescription: find("commit-description"),
  commitMessage: find("commit-message"),
  restart: find("restart-app"),
};

const client = new GuestClient();
const sessionId = new URLSearchParams(location.search).get("demo");
const freshId = /^[a-f0-9-]{36}$/.test(sessionId ?? "") ? sessionId : null;
const namespace = freshId ? "demo-" + freshId : "home";
const stateKey = "layerfs-desktop-v1:" + namespace;
const subscribers = new Set();
const transferEvents = new EventTarget();
const transfers = new Map();
let powerBusy = false;
let lastMetrics;
let metricRequest;
let lastIdentity;
const appModules = {
  pi: ["./pi-app.mjs", "mountPi"],
  files: ["./files-app.mjs", "mountFiles"],
  browser: ["./browser-app.mjs", "mountBrowser"],
  system: ["./system-app.mjs", "mountSystem"],
};
const sessions = new Map();
const historyLimit = 60;
const terminalTheme = {
  background: "#101a1e", foreground: "#d9e7df", cursor: "#a8e8a9",
  cursorAccent: "#101a1e", selectionBackground: "#47635e",
  black: "#19262a", red: "#d87874", green: "#9bd2a3", yellow: "#e6ca88",
  blue: "#86adca", magenta: "#c6a1c8", cyan: "#92d3d0", white: "#e0e7df",
  brightBlack: "#79908b", brightRed: "#f19b98", brightGreen: "#b9eab8",
  brightYellow: "#f0dda6", brightBlue: "#aecae5", brightMagenta: "#e1bce4",
  brightCyan: "#aff2e9", brightWhite: "#fcfff6",
};
let configuration;
let activeId;
let nextId = 0;
let guestReady = false;
let historyVisible = true;
let fitFrame;

function settings() {
  try {
    const stored = JSON.parse(localStorage.getItem(stateKey + ":settings") ?? "{}");
    return {
      cpus: [1, 2, 4].includes(stored.cpus) ? stored.cpus : 2,
      memoryMiB: [768, 1024, 1536, 2048].includes(stored.memoryMiB) ? stored.memoryMiB : 1024,
      persistDisk: stored.persistDisk !== false,
    };
  } catch { return {cpus: 2, memoryMiB: 1024, persistDisk: true}; }
}

function saveSettings(value) {
  localStorage.setItem(stateKey + ":settings", JSON.stringify(value));
}

function reportBoot(stage, line, failed = false) {
  const log = find("boot-log");
  const item = document.createElement("li");
  item.dataset.stage = stage;
  if (failed) item.dataset.error = "";
  item.textContent = line;
  log.append(item);
}

function setBootView(state, heading) {
  document.body.dataset.state = state;
  find("boot-heading").textContent = heading;
  find("desktop-runtime-label").textContent = state === "ready" ? "Linux online" : heading;
  find("boot-console").hidden = state === "ready" || state === "paused";
  find("boot-retry").hidden = !["error", "off"].includes(state);
  find("boot-retry").textContent = state === "off" ? "Power On" : "Try Again";
  if (state !== "ready") find("tray-metrics").textContent = heading;
}

function updateWorkspace() {
  const session = current();
  const fields = session?.mounted ? {
    project: session.project, branch: session.branch, workspace: session.workspace,
    id: session.id, path: session.path,
  } : null;
  const identity = JSON.stringify(fields);
  if (lastIdentity === identity) return;
  lastIdentity = identity;
  for (const name of ["project", "branch", "workspace"]) {
    const node = find("identity-" + name);
    node.textContent = fields?.[name] ?? "—";
    node.title = fields?.[name] ?? "";
  }
  for (const subscriber of subscribers) subscriber(fields);
}

function getWorkspace() {
  const session = current();
  if (!session?.mounted) return null;
  const {project, branch, workspace, id, path} = session;
  return {project, branch, workspace, id, path};
}

function subscribeWorkspace(subscriber) {
  subscribers.add(subscriber);
  return () => subscribers.delete(subscriber);
}

function registerTransfer(event) {
  if (!event?.id) return;
  if (transfers.size >= 50 && !transfers.has(event.id)) transfers.delete(transfers.keys().next().value);
  transfers.set(event.id, event);
  transferEvents.dispatchEvent(new Event("change"));
}

function openTerminal(fields) {
  openApp("terminal", undefined, true);
  if (fields?.workspace) return openSession(fields);
  return showNewDialog();
}

function freshDemo() {
  const next = new URL(location.pathname, location.origin);
  next.searchParams.set("demo", crypto.randomUUID());
  window.open(next, "_blank", "noopener");
}

async function power(action) {
  if (powerBusy) return;
  powerBusy = true;
  try {
    await client.request("system-shutdown", action === "reset-disk");
    guestReady = false;
    client.destroy();
    if (action !== "off") {
      location.reload();
      return;
    }
    for (const session of [...sessions.values()]) removeSession(session);
    setBootView("off", "Linux is powered off");
    find("boot-log").replaceChildren();
    reportBoot("off", "Workspace drafts can be reopened after power-on.");
    await shell.prepareShutdown().catch(() => {});
    find("boot-retry").focus();
  } finally { powerBusy = false; }
}

async function sampleMetrics() {
  if (!guestReady) throw new Error("Linux is offline.");
  if (lastMetrics && Date.now() - lastMetrics.measuredAt < 800) return lastMetrics;
  metricRequest ??= client.request("system-metrics").then(info => lastMetrics = info)
    .finally(() => { metricRequest = undefined; });
  return metricRequest;
}

async function updateTray() {
  if (document.hidden || document.body.dataset.state !== "ready") return;
  try {
    const info = await sampleMetrics();
    if (document.body.dataset.state !== "ready") return;
    const cpu = info.cpuPercent === null ? "" : Math.round(info.cpuPercent) + "% CPU · ";
    const used = Math.round((info.memoryTotal - info.memoryAvailable) / (1024 * 1024));
    const text = cpu + used + " MiB in use";
    find("tray-metrics").textContent = text;
    find("tray-runtime").title = text + " · Open System";
  } catch {
    if (document.body.dataset.state === "ready") find("tray-metrics").textContent = "Linux online";
  }
}

const desktop = {
  client, getWorkspace, subscribeWorkspace, openTerminal, registerTransfer, transferEvents,
  transfers: () => [...transfers.values()],
  openPi: fields => openApp("pi", fields),
  openApp,
  getConfig: () => configuration, settings, saveSettings, freshDemo, power, sampleMetrics,
  createPty: (host, options) => createExtraPty(client, host, options, terminalTheme),
};

const shell = createDesktopShell({
  storageKey: stateKey + ":layout", onLaunch: openApp,
  onTerminalClose: async () => {
    for (const session of [...sessions.values()]) {
      if (session.busy || !session.mounted) return false;
      await closeSession(session);
      if (sessions.has(session.id)) return false;
    }
  },
});

async function openApp(id, fields, forceFocus = false, restore = false) {
  if (!guestReady && id !== "terminal") return;
  const win = shell.ensure(id);
  shell.activate(id, false);
  if (id === "terminal") {
    if (!restore) {
      if (current()) focusSession(current());
      else if (guestReady) showNewDialog();
    }
    return;
  }
  const [source, entryPoint] = appModules[id];
  if (!win.loading && !win.hooks) {
    const loading = textNode("p", "desktop-app-error", "Opening " + win.title.textContent + "…");
    win.body.replaceChildren(loading);
    win.loading = import(source).then(module => {
      win.body.replaceChildren();
      const mounted = module[entryPoint](win.body, desktop);
      win.hooks = typeof mounted === "function" ? {dispose: mounted} : mounted ?? {};
      win.hooks.visibility ??= win.hooks.setVisible;
    }).catch(error => {
      loading.textContent = "Could not open " + win.title.textContent + " · " + messageFor(error);
      win.body.replaceChildren(loading);
      throw error;
    }).finally(() => { win.loading = undefined; });
  }
  try { await win.loading; } catch { return; }
  win.hooks?.open?.(fields);
  win.hooks?.visibility?.(shell.isVisible(id));
  if (!restore && (forceFocus || win.element.dataset.active === "true")) shell.activate(id);
}

find("boot-retry").addEventListener("click", () => location.reload());

client.addEventListener("system-power", ({detail}) => {
  if (detail.state === "paused") setBootView("paused", "Linux paused");
  if (detail.state === "running") setBootView("ready", "Linux online");
});

function textNode(tag, className, value) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}

function report(message, failed = false) {
  ui.status.textContent = message;
  ui.status.title = message;
  ui.status.dataset.error = String(failed);
}

function messageFor(error) {
  return error instanceof Error ? error.message : String(error);
}

function connection(state, label) {
  ui.statusLed.dataset.status = state;
  ui.connection.textContent = label;
}

function updateClock() {
  const now = new Date();
  ui.clock.dateTime = now.toISOString();
  ui.clock.textContent = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  ui.clock.title = now.toLocaleDateString([], { dateStyle: "full" });
}

function current() {
  return sessions.get(activeId);
}

function focusSession(session) {
  if (!shell.isVisible("terminal") || !session) return;
  if (session.mounted && !session.exited && !session.closing) session.terminal.focus();
  else session.tab.focus();
}

function fitActive() {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => {
    const session = current();
    if (shell.isVisible("terminal") && session?.host.clientWidth && session.host.clientHeight) {
      session.fit.fit();
    }
  });
}

function displayDuration(ms) {
  const seconds = Math.max(0, ms / 1000);
  if (seconds < 60) return seconds.toFixed(2) + " s";
  const minutes = Math.floor(seconds / 60);
  return minutes + "m " + String(Math.floor(seconds % 60)).padStart(2, "0") + "s";
}

function fillCommandStatus(entry, row, result, duration) {
  const running = entry.finished !== true;
  if (running) {
    result.dataset.state = "running";
    result.textContent = "Running";
    duration.textContent = displayDuration(Date.now() - entry.startedAt);
    return;
  }
  const code = entry.exitCode;
  result.dataset.state = code === 0 ? "passed" : "failed";
  result.textContent = Number.isInteger(code) ? "Exit " + code : "Session ended";
  duration.textContent = displayDuration(entry.durationMs);
  row.dataset.durationMs = String(entry.durationMs);
  if (Number.isInteger(code)) row.dataset.exitCode = String(code);
}

function drawHistory() {
  ui.commandList.replaceChildren();
  const session = current();
  const entries = session?.commands ?? [];
  ui.commandEmpty.hidden = entries.length > 0;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    const item = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "command-row";
    row.dataset.testid = "command-row";
    row.dataset.commandId = String(entry.id);
    row.setAttribute("aria-pressed", String(session.selectedCommand === entry.id));
    row.title = entry.command;
    const command = textNode("code", "command-text", entry.command);
    command.dataset.testid = "command-text";
    const duration = textNode("span", "command-duration", "");
    duration.dataset.testid = "command-duration";
    const result = textNode("span", "command-result", "");
    result.dataset.testid = "command-result";
    fillCommandStatus(entry, row, result, duration);
    row.append(command, duration, result);
    row.addEventListener("click", () => {
      session.selectedCommand = entry.id;
      for (const sibling of ui.commandList.querySelectorAll(".command-row")) {
        sibling.setAttribute("aria-pressed", String(sibling === row));
      }
      if (entry.marker && !entry.marker.isDisposed) {
        session.terminal.scrollToLine(entry.marker.line);
      }
    });
    item.append(row);
    ui.commandList.append(item);
  }
}

function refreshDurations() {
  if (!shell.isVisible("terminal") || !historyVisible || document.hidden) return;
  const session = current();
  if (!session) return;
  const now = Date.now();
  for (const row of ui.commandList.querySelectorAll(".command-row")) {
    const entry = session.commands.find((item) => String(item.id) === row.dataset.commandId);
    if (entry && entry.finished !== true) {
      row.querySelector(".command-duration").textContent = displayDuration(now - entry.startedAt);
    }
  }
}

function refreshControls() {
  const session = current();
  ui.newTerminal.disabled = !guestReady;
  const workspaceReady = Boolean(session?.mounted && !session.busy);
  for (const action of [ui.commit, ui.update, ui.unmount]) action.disabled = !workspaceReady;
  if (session) {
    ui.activePath.textContent = session.workspace + " · " + session.branch;
    ui.activePath.title = session.path ?? session.project + " / " + session.branch + " / " + session.workspace;
  } else {
    ui.activePath.textContent = "No terminal selected";
    ui.activePath.title = "";
  }
  updateWorkspace();
}

function selectSession(id, focusTerminal = true) {
  activeId = id;
  for (const session of sessions.values()) {
    const selected = session.id === id;
    session.tabShell.classList.toggle("active", selected);
    session.tab.setAttribute("aria-selected", String(selected));
    session.tab.tabIndex = selected ? 0 : -1;
    session.panel.hidden = !selected;
  }
  ui.empty.hidden = Boolean(current());
  if (!current() && guestReady) {
    ui.emptyTitle.textContent = "No terminal open";
    ui.emptyMessage.textContent = "Open a terminal to start working in a LayerFS Workspace.";
  }
  drawHistory();
  refreshControls();
  fitActive();
  if (shell.isVisible("terminal")) current()?.tab.scrollIntoView({block: "nearest", inline: "nearest"});
  if (focusTerminal) focusSession(current());
}

function setTabStatus(session, state) {
  session.tabLight.dataset.status = state;
  session.tabShell.dataset.status = state;
}

function createSession(fields) {
  const id = "terminal-" + ++nextId;
  const panel = document.createElement("section");
  panel.id = id + "-panel";
  panel.dataset.testid = "terminal-pane";
  panel.className = "terminal-pane";
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-labelledby", id + "-tab");
  const host = document.createElement("div");
  host.className = "terminal-emulator";
  const opening = textNode("span", "terminal-opening", "Opening Workspace…");
  opening.setAttribute("aria-hidden", "true");
  panel.append(host, opening);

  const shell = document.createElement("div");
  shell.className = "tab-shell";
  shell.setAttribute("role", "presentation");
  const tab = document.createElement("button");
  tab.type = "button";
  tab.id = id + "-tab";
  tab.className = "tab-button";
  tab.setAttribute("role", "tab");
  tab.setAttribute("aria-controls", panel.id);
  tab.dataset.testid = "terminal-tab";
  tab.title = fields.project + " / " + fields.branch + " / " + fields.workspace;
  const light = document.createElement("span");
  light.className = "tab-light";
  light.setAttribute("aria-hidden", "true");
  tab.append(light, textNode("span", "tab-name", fields.workspace));
  const close = textNode("button", "tab-close", "×");
  close.type = "button";
  close.dataset.testid = "close-terminal";
  close.setAttribute("aria-label", "Close " + fields.workspace + " terminal");
  close.title = "Close shell";
  close.disabled = true;
  shell.append(tab, close);
  ui.tabs.append(shell);
  ui.terminals.append(panel);

  const terminal = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace',
    fontSize: 13,
    lineHeight: 1.15,
    scrollback: 4000,
    theme: terminalTheme,
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  const session = {
    ...fields, id, prompt: Promise.withResolvers(), panel, host, tab, tabLight: light, tabShell: shell, close, opening,
    terminal, fit, commands: [], mounted: false, busy: false,
  };
  sessions.set(id, session);
  setTabStatus(session, "opening");
  tab.addEventListener("click", () => selectSession(id));
  close.addEventListener("click", () => closeSession(session));
  const input = (data) => {
    if (session.mounted && !session.exited && !session.closing) {
      client.input(id, data);
    }
  };
  terminal.onData(input);
  terminal.onBinary((data) => input(Uint8Array.from(data, (char) => char.charCodeAt(0))));
  terminal.onResize(({ cols, rows }) => {
    if (session.mounted && !session.exited) client.resize(id, { cols, rows });
  });
  return session;
}

function removeSession(session) {
  const ids = Array.from(sessions.keys());
  const previousIndex = ids.indexOf(session.id);
  sessions.delete(session.id);
  session.terminal.dispose();
  session.tabShell.remove();
  session.panel.remove();
  if (session.id === activeId) {
    const remainingIds = Array.from(sessions.keys());
    const next = remainingIds[Math.max(0, previousIndex - 1)];
    selectSession(next);
    if (!next) ui.newTerminal.focus();
  }
}

async function openSession(fields, startup = false) {
  const session = createSession(fields);
  selectSession(session.id);
  session.fit.fit();
  report("Opening " + fields.workspace + "…");
  try {
    const reply = await client.open({
      ...fields, id: session.id, cols: session.terminal.cols, rows: session.terminal.rows,
    });
    session.mounted = true;
    session.close.disabled = false;
    session.opening.remove();
    session.path = reply?.path;
    setTabStatus(session, session.exited ? "exited" : "ready");
    refreshControls();
    report(fields.workspace + (reply?.recovered ? " reopened" : " ready"));
    if (activeId === session.id) focusSession(session);
    return session;
  } catch (error) {
    removeSession(session);
    const message = messageFor(error);
    report("Open failed · " + message, true);
    if (!current()) {
      ui.emptyTitle.textContent = "Workspace could not open";
      ui.emptyMessage.textContent = message;
    }
    if (startup) throw error;
    return null;
  }
}

async function closeSession(session) {
  if (session.closing || session.busy || !session.mounted) return;
  session.closing = true;
  session.close.disabled = true;
  try {
    await client.close(session.id);
    removeSession(session);
    report("Shell closed · " + session.workspace + " remains mounted");
  } catch (error) {
    session.closing = false;
    session.close.disabled = false;
    report("Could not close shell · " + messageFor(error), true);
  }
}

async function perform(name, session, action) {
  if (!session?.mounted || session.busy || session.closing) return;
  session.busy = true;
  refreshControls();
  session.close.disabled = true;
  report(name + " · " + session.workspace + "…");
  try {
    return await action();
  } catch (error) {
    report(name + " failed · " + messageFor(error), true);
  } finally {
    session.busy = false;
    session.close.disabled = false;
    refreshControls();
    if (current() === session) focusSession(session);
  }
}

function showActionReply(label, workspace, reply) {
  const response = reply?.answer ?? reply?.result ?? reply;
  const type = response?.kind ?? "Done";
  const hash = response?.commit?.id ?? response?.head;
  const summary = [label, workspace, type];
  if (typeof hash === "string" && hash.length > 12) summary.push(hash.slice(0, 12));
  const needsAttention = /conflict|busy|uncertain|error|blocked|failed/i.test(type);
  report(summary.join(" · "), needsAttention);
}

function fieldsFromPicker() {
  const workspace = ui.workspace.value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(workspace)) {
    ui.workspace.setCustomValidity("Start with a letter or number. Use only letters, numbers, periods, underscores, and hyphens.");
    ui.workspace.reportValidity();
    return null;
  }
  return { project: ui.project.value, branch: ui.branch.value, workspace };
}

function replaceOptions(select, values, selected) {
  select.replaceChildren();
  for (const value of values) {
    const option = new Option(value, value, false, value === selected);
    select.append(option);
  }
}

function updateBranches(desiredBranch) {
  const project = configuration.projects.find((entry) => entry.project === ui.project.value);
  replaceOptions(ui.branch, project?.branches ?? [], desiredBranch);
}

function showNewDialog() {
  if (!guestReady || ui.newDialog.open) return;
  const active = current();
  replaceOptions(ui.project, configuration.projects.map((entry) => entry.project), active?.project ?? configuration.defaultProject);
  updateBranches(active?.branch ?? configuration.defaultBranch);
  const suggested = configuration.defaultWorkspace ?? "workspace";
  ui.workspace.value = sessions.size ? suggested.slice(0, 59) + "-" + (nextId + 1) : suggested;
  ui.workspace.setCustomValidity("");
  ui.newDialog.showModal();
  ui.workspace.focus();
  ui.workspace.select();
}

client.addEventListener("prompt", ({detail}) => sessions.get(detail.id)?.prompt.resolve());

client.addEventListener("output", ({ detail }) => {
  const session = sessions.get(detail.id);
  if (!session) return;
  const ack = detail.defer?.();
  session.terminal.write(detail.data, ack);
});

client.addEventListener("command-start", ({ detail }) => {
  const session = sessions.get(detail.id);
  if (!session) return;
  const entry = {
    id: detail.commandId, command: detail.command, startedAt: detail.startedAt || Date.now(),
    marker: session.terminal.registerMarker(0),
  };
  session.commands.push(entry);
  if (session.commands.length > historyLimit) session.commands.shift().marker?.dispose();
  if (session.id === activeId) drawHistory();
});

client.addEventListener("command-end", ({ detail }) => {
  const session = sessions.get(detail.id);
  const entry = session?.commands.find((item) => item.id === detail.commandId);
  if (!entry) return;
  entry.finished = true;
  entry.exitCode = detail.exitCode;
  entry.durationMs = Number.isFinite(detail.durationMs) ? detail.durationMs : Date.now() - entry.startedAt;
  if (session.id === activeId) drawHistory();
});

client.addEventListener("exit", ({ detail }) => {
  const session = sessions.get(detail.id);
  if (!session || session.closing) return;
  session.exited = true;
  for (const entry of session.commands) {
    if (entry.finished) continue;
    entry.finished = true;
    entry.exitCode = detail.exitCode;
    entry.durationMs = Date.now() - entry.startedAt;
  }
  setTabStatus(session, "exited");
  if (session.id === activeId) drawHistory();
  const status = Number.isInteger(detail.exitCode) ? " · exit " + detail.exitCode : "";
  report("Shell ended · " + session.workspace + status + " · Workspace still mounted");
});

client.addEventListener("status", ({ detail }) => {
  if (detail.message) report(detail.message, detail.error === true);
  if (detail.stage) reportBoot(detail.stage, detail.message, detail.error);
  if (detail.stage === "halted") {
    guestReady = false;
    setBootView("error", "Linux stopped");
  }
});

ui.newTerminal.addEventListener("click", showNewDialog);
ui.project.addEventListener("change", () => updateBranches(configuration.defaultBranch));
ui.workspace.addEventListener("input", () => ui.workspace.setCustomValidity(""));
ui.newForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const fields = fieldsFromPicker();
  if (!fields) return;
  ui.newDialog.close();
  openSession(fields);
});
for (const cancel of document.querySelectorAll("[data-close-dialog]")) {
  cancel.addEventListener("click", () => cancel.closest("dialog").close());
}

ui.commit.addEventListener("click", () => {
  const session = current();
  if (!session?.mounted) return;
  ui.commitDescription.textContent = "Publish changes from " + session.workspace + " to " + session.branch + ".";
  ui.commitMessage.value = "";
  ui.commitDialog.showModal();
  ui.commitMessage.focus();
});
ui.commitForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const session = current();
  const message = ui.commitMessage.value.trim();
  if (!message) {
    ui.commitMessage.setCustomValidity("Enter a Commit message.");
    ui.commitMessage.reportValidity();
    return;
  }
  ui.commitDialog.close();
  perform("Commit", session, async () => showActionReply("Commit", session.workspace, await client.commit(session.id, message)));
});
ui.commitMessage.addEventListener("input", () => ui.commitMessage.setCustomValidity(""));
ui.commitDialog.addEventListener("close", () => ui.commitMessage.setCustomValidity(""));

ui.update.addEventListener("click", () => {
  const session = current();
  perform("Update", session, async () => showActionReply("Update", session.workspace, await client.update(session.id)));
});

ui.unmount.addEventListener("click", () => {
  const session = current();
  perform("Unmount", session, async () => {
    const reply = await client.unmount(session.id);
    const type = (reply?.answer ?? reply?.result ?? reply)?.kind;
    if (type && !["Unmounted", "unmounted", "Ok", "ok"].includes(type)) {
      showActionReply("Unmount", session.workspace, reply);
      return;
    }
    removeSession(session);
    report("Unmounted · " + session.workspace);
  });
});

ui.toggleHistory.addEventListener("click", () => {
  historyVisible = !historyVisible;
  ui.history.hidden = !historyVisible;
  ui.frame.classList.toggle("history-hidden", !historyVisible);
  ui.toggleHistory.setAttribute("aria-pressed", String(historyVisible));
  fitActive();
});
ui.tabs.addEventListener("keydown", (event) => {
  if (event.target?.getAttribute("role") !== "tab") return;
  const ids = Array.from(sessions.keys());
  const index = ids.indexOf(activeId);
  let next;
  if (event.key === "ArrowRight") next = ids[(index + 1) % ids.length];
  else if (event.key === "ArrowLeft") next = ids[(index + ids.length - 1) % ids.length];
  else if (event.key === "Home") next = ids[0];
  else if (event.key === "End") next = ids.at(-1);
  else return;
  event.preventDefault();
  selectSession(next, false);
  sessions.get(next)?.tab.focus();
});
ui.restart.addEventListener("click", () => window.location.reload());

new ResizeObserver(fitActive).observe(ui.terminals);
updateClock();
setInterval(updateClock, 15000);
setInterval(updateTray, 8000);
setInterval(refreshDurations, 100);

async function start() {
  try {
    const response = await fetch("/terminal-config.json", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load the terminal configuration (" + response.status + ").");
    configuration = {...await response.json(), ...settings()};
    configuration.diskName = "layerfs-desktop-data-v1-" + namespace;
    configuration.storageName = "layerfs-desktop-workspaces-v1-" + namespace;
    if (freshId) configuration.defaultWorkspace = "demo-" + freshId.slice(0, 8);
    if (!configuration.projects?.some((entry) => entry.project === configuration.defaultProject)) {
      throw new Error("No default LayerFS project is configured.");
    }
    await client.boot(configuration);
    guestReady = true;
    connection("ready", "Linux online");
    refreshControls();
    reportBoot("workspace", "Mounting " + configuration.defaultProject + " / " + configuration.defaultBranch);
    const first = await openSession({
      project: configuration.defaultProject, branch: configuration.defaultBranch,
      workspace: configuration.defaultWorkspace ?? "workspace",
    }, true);
    if (!first) throw new Error("The default Workspace could not open.");
    const promptDeadline = AbortSignal.timeout(12_000);
    await Promise.race([first.prompt.promise, new Promise((_, reject) => {
      promptDeadline.addEventListener("abort", () => reject(new Error("Bash did not reach its first prompt.")), {once: true});
    })]);
    const elapsed = Math.round(performance.now());
    document.body.dataset.bootToPromptMs = String(elapsed);
    reportBoot("prompt", "Bash prompt ready in " + (elapsed / 1000).toFixed(2) + " s");
    setBootView("ready", "Linux online");
    await shell.restore();
    if (ui.window.dataset.active === "true") focusSession(first);
    shell.finishBoot();
    updateTray();
  } catch (error) {
    setBootView("error", "Linux could not start");
    reportBoot("error", messageFor(error), true);
    ui.emptyTitle.textContent = "Linux could not start";
    ui.emptyMessage.textContent = messageFor(error);
    ui.restart.hidden = false;
    connection("error", "Disconnected");
    report(messageFor(error), true);
  }
}

reportBoot("configuration", "Loading desktop configuration");
start();
