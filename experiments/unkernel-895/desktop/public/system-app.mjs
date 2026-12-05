const mebibyte = 1024 * 1024;
const formatBytes = bytes => {
  if (typeof bytes !== "number") return "—";
  if (bytes >= 1024 * mebibyte) return (bytes / (1024 * mebibyte)).toFixed(2) + " GiB";
  if (bytes >= mebibyte) return (bytes / mebibyte).toFixed(1) + " MiB";
  return Math.ceil(bytes / 1024) + " KiB";
};

function element(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

function tool(label, id) {
  return element("button", label, {class: "tool", type: "button", "data-testid": id});
}

function setting(label, values, current, id) {
  const select = element("select", "", {id});
  for (const [value, text] of values) select.add(new Option(text, value, false, value === current));
  const node = element("label", label, {for: id});
  node.append(select);
  return {node, select};
}

export function mountSystem(container, desktop) {
  const panel = element("div", "", {class: "system-app", "data-testid": "system-app"});
  const hero = element("header", "", {class: "system-heading"});
  const title = element("h3", "Control Panel");
  const subtitle = element("p", "Linux guest and LayerFS");
  const state = element("span", "Online", {class: "system-state", "data-testid": "system-live-state"});
  hero.append(title, subtitle, state);
  const status = element("p", "", {class: "system-status", role: "status", "data-testid": "system-status"});
  const metrics = element("section", "", {"aria-labelledby": "system-metrics-title"});
  metrics.append(element("h4", "Live measurements", {id: "system-metrics-title"}));
  const readings = element("dl", "", {class: "system-metrics"});
  const values = new Map();
  for (const [id, name] of Object.entries({
    cpu: "CPU activity", memory: "Linux memory in use", allocated: "Guest allocation",
    layerfs: "LayerFS linear memory", opfs: "Workspace OPFS files", origin: "Browser origin storage",
    network: "Guest network", traffic: "Network traffic since boot", relay: "Guest socket traffic since boot", processes: "PTY sessions", disk: "Guest disk overlay",
  })) {
    const value = element("dd", "Reading…", {"data-testid": "system-metric-" + id});
    const row = element("div");
    row.append(element("dt", name), value);
    readings.append(row);
    values.set(id, value);
  }
  const sampled = element("p", "", {class: "system-sampled"});
  const measureStorage = tool("Measure OPFS", "system-measure-opfs");
  metrics.append(readings, sampled, measureStorage);

  const startup = element("section", "", {"aria-labelledby": "system-startup-title"});
  startup.append(element("h4", "Startup settings", {id: "system-startup-title"}));
  const current = desktop.settings();
  const saved = element("form", "", {class: "system-startup"});
  const cpu = setting("CPUs", [[1, "1"], [2, "2"], [4, "4"]], current.cpus, "system-cpus");
  const memory = setting("Memory", [[768, "768 MiB"], [1024, "1 GiB"], [1536, "1.5 GiB"], [2048, "2 GiB"]], current.memoryMiB, "system-memory");
  const keep = element("input", "", {type: "checkbox", id: "system-persist-disk"});
  keep.checked = current.persistDisk;
  const keepLabel = element("label", "", {class: "system-checkbox", for: keep.id});
  keepLabel.append(keep, "Keep guest disk writes across boots");
  const save = element("button", "Save Settings", {class: "tool", type: "submit", "data-testid": "system-save"});
  saved.append(cpu.node, memory.node, keepLabel, save);
  startup.append(saved, element("p", "Changes apply on the next boot. Workspace drafts use their own local storage.", {class: "system-sampled"}));

  const storage = element("section", "", {"aria-labelledby": "system-storage-title"});
  storage.append(element("h4", "Storage and session", {id: "system-storage-title"}));
  const exportData = tool("Export Guest Data", "system-export-data");
  const exportDisk = tool("Export Guest Disk", "system-export-disk");
  const resetDisk = tool("Reset Guest Disk", "system-reset-disk");
  const fresh = tool("Fresh Demo", "system-fresh-demo");
  const reboot = tool("Reboot Linux", "system-reboot");
  const powerOff = tool("Power Off", "system-power-off");
  const storageTools = element("div", "", {class: "system-buttons"});
  storageTools.append(exportData, exportDisk, resetDisk, fresh, reboot, powerOff);
  storage.append(storageTools, element("p", "Export Guest Data saves files from /data. Export Guest Disk saves the virtual disk image for backup. Reopen a Workspace by name to recover its draft.", {class: "system-sampled"}));
  const pause = tool("Pause Linux", "system-pause");
  if (desktop.getConfig()?.persistDisk) storageTools.append(pause);
  if (typeof showSaveFilePicker !== "function") exportData.hidden = exportDisk.hidden = true;

  const transferSection = element("section", "", {"aria-labelledby": "system-transfers-title"});
  transferSection.append(element("h4", "Transfers", {id: "system-transfers-title"}));
  const transferList = element("ul", "", {class: "system-transfers", "data-testid": "system-transfers"});
  transferSection.append(transferList);
  panel.append(hero, status, metrics, startup, storage, transferSection);
  container.append(panel);

  let visible = true;
  let pending = false;
  let paused = false;
  let disposed = false;
  let exportSignal;
  let storageMeasured = false;

  function report(message, error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
  }

  async function refresh() {
    if (disposed || pending || !visible || paused) return;
    pending = true;
    try {
      const info = await desktop.sampleMetrics();
      const cpu = info.cpuPercent === null ? "Sampling…" : info.cpuPercent.toFixed(1) + "%";
      values.get("cpu").textContent = cpu + " · " + info.cpus + " active / " + info.configuredCpus + " configured";
      values.get("memory").textContent = formatBytes(info.memoryTotal - info.memoryAvailable) + " / " + formatBytes(info.memoryTotal);
      values.get("allocated").textContent = info.memoryMiB + " MiB allocated / " + info.configuredMemoryMiB + " MiB configured";
      values.get("layerfs").textContent = formatBytes(info.layerfsBytes) + " / " + formatBytes(info.layerfsCap) + " cap";
      values.get("origin").textContent = formatBytes(info.originBytes) + " used · " + formatBytes(info.quotaBytes) + " quota";
      values.get("network").textContent = info.network;
      values.get("traffic").textContent = info.networkRx === null ? "Unavailable" : "RX " + formatBytes(info.networkRx) + " · TX " + formatBytes(info.networkTx);
      values.get("relay").textContent = info.relayIn === null ? "Unavailable" : "Host received " + formatBytes(info.relayIn) + " · sent " + formatBytes(info.relayOut);
      values.get("processes").textContent = info.ptys + " · " + info.workspaceCount + " mounted Workspaces";
      values.get("disk").textContent = (info.diskPersistent ? "Saved in OPFS" : "Temporary") + " · " + formatBytes(info.diskBytes);
      if (!storageMeasured) values.get("opfs").textContent = "Measure to see usage";
      sampled.textContent = "Sampled " + new Date(info.measuredAt).toLocaleTimeString();
    } catch (error) {
      if (!disposed && visible) sampled.textContent = "Metrics unavailable · " + error.message;
    } finally { pending = false; }
  }

  function showTransfers() {
    const entries = desktop.transfers().toReversed().slice(0, 8);
    const rows = entries.map(({direction, name, bytes, total, state}) => {
      const progress = typeof total === "number" ? formatBytes(bytes) + " / " + formatBytes(total) : formatBytes(bytes);
      const title = element("strong", name);
      const result = element("span", [direction, progress, state].filter(Boolean).join(" · "));
      const row = element("li");
      row.append(title, result);
      return row;
    });
    if (!rows.length) rows.push(element("li", "No transfers in this session."));
    transferList.replaceChildren(...rows);
  }

  measureStorage.addEventListener("click", async () => {
    measureStorage.disabled = true;
    try {
      const result = await desktop.client.request("system-opfs");
      storageMeasured = true;
      values.get("opfs").textContent = formatBytes(result.bytes) + " in " + result.files + " files" + (result.incomplete ? " · partial" : "");
    } catch (error) { report(error.message, true); }
    finally { measureStorage.disabled = false; }
  });

  saved.addEventListener("submit", event => {
    event.preventDefault();
    try {
      desktop.saveSettings({cpus: Number(cpu.select.value), memoryMiB: Number(memory.select.value), persistDisk: keep.checked});
      report("Startup settings saved. Reboot to apply.");
    } catch (error) { report(error.message, true); }
  });

  async function power(action, control, question) {
    if (!confirm(question)) return;
    for (const button of [reboot, powerOff, resetDisk, pause, exportData, exportDisk]) button.disabled = true;
    report(action === "reset-disk" ? "Syncing and resetting the guest disk…" : "Syncing and stopping Linux…");
    state.textContent = "Stopping";
    try { await desktop.power(action); }
    catch (error) {
      report(error.message, true);
      state.textContent = "Online";
      for (const button of [reboot, powerOff, resetDisk, pause, exportData, exportDisk]) button.disabled = false;
      control.focus();
    }
  }
  reboot.addEventListener("click", () => power("reboot", reboot, "Reboot Linux and end the running guest processes?"));
  powerOff.addEventListener("click", () => power("off", powerOff, "Power off Linux and end the running guest processes?"));
  resetDisk.addEventListener("click", () => power("reset-disk", resetDisk, "Erase saved changes to the guest disk and reboot? Workspace drafts remain available."));
  fresh.addEventListener("click", () => desktop.freshDemo());

  pause.addEventListener("click", async () => {
    pause.disabled = true;
    report(paused ? "Resuming Linux…" : "Waiting for a consistent pause point…");
    try {
      await desktop.client.request(paused ? "system-resume" : "system-pause");
      paused = !paused;
      state.textContent = paused ? "Paused" : "Online";
      pause.textContent = paused ? "Resume Linux" : "Pause Linux";
      for (const button of [reboot, powerOff, resetDisk, exportData, exportDisk]) button.disabled = paused;
      report(paused ? "Linux is paused in this tab." : "Linux resumed.");
      if (!paused) refresh();
    } catch (error) { report(error.message, true); }
    finally { pause.disabled = false; }
  });

  async function exportFile(button, otherButton, operation, suggestedName) {
    if (exportSignal) {
      exportSignal.abort();
      return;
    }
    const label = button.textContent;
    try {
      const handle = await showSaveFilePicker({suggestedName});
      exportSignal = new AbortController();
      button.textContent = "Cancel Export";
      otherButton.disabled = true;
      const {body} = await desktop.client.request(operation);
      const destination = await handle.createWritable();
      await body.pipeTo(destination, {signal: exportSignal.signal});
      report("Guest export saved.");
    } catch (error) {
      if (error.name !== "AbortError") report(error.message, true);
    } finally {
      exportSignal = undefined;
      button.textContent = label;
      otherButton.disabled = false;
    }
  }
  exportData.addEventListener("click", () => exportFile(exportData, exportDisk, "system-export-data", "layerfs-guest-data.tar.gz"));
  exportDisk.addEventListener("click", () => exportFile(exportDisk, exportData, "system-export-disk", "layerfs-guest-data.kwsparse"));

  desktop.transferEvents.addEventListener("change", showTransfers);
  const timer = setInterval(refresh, 1800);
  showTransfers();
  refresh();
  return {
    focus() { measureStorage.focus(); },
    visibility(value) { visible = value; if (value) refresh(); },
    dispose() {
      disposed = true;
      clearInterval(timer);
      desktop.transferEvents.removeEventListener("change", showTransfers);
      exportSignal?.abort();
      if (paused) return desktop.client.request("system-resume");
    },
  };
}
