const previewHost = new URL(location.href);
previewHost.hostname = "localhost";
const scope = new URL("/guest-browser/preview/", previewHost);
const relayName = "layerfs-guest-preview";

function item(tag, attributes, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text) node.textContent = text;
  return node;
}

function button(label, testId) {
  return item("button", {class: "tool", type: "button", "data-testid": testId}, label);
}

function guestAddress(raw) {
  const value = raw.trim();
  const input = /^\d{1,5}(?:\/|$)/.test(value) ? "http://localhost:" + value : value;
  const url = new URL(input);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username || url.password) {
    throw new Error("Enter a guest address such as http://localhost:8000/.");
  }
  const port = Number(url.port || 80);
  if (port < 1 || port > 65535) throw new Error("Enter a guest port from 1 to 65535.");
  return {port, path: url.pathname + url.search + url.hash};
}

export function mountBrowser(container, desktop) {
  const key = crypto.randomUUID().replaceAll("-", "");
  const {client} = desktop;
  const root = item("div", {class: "guest-browser"});
  const tabs = item("div", {class: "guest-browser-tabs", role: "tablist", "aria-label": "Browser views"});
  const previewTab = button("Preview", "browser-preview-tab");
  const graphicsTab = button("Guest apps", "browser-graphics-tab");
  const preview = item("div", {class: "guest-preview", id: "guest-preview-panel", role: "tabpanel", "aria-labelledby": "guest-preview-tab"});
  const graphics = item("div", {class: "guest-graphics", id: "guest-graphics-panel", role: "tabpanel", "aria-labelledby": "guest-graphics-tab"});
  for (const [tab, panel] of [[previewTab, preview], [graphicsTab, graphics]]) {
    tab.id = panel.id.replace("panel", "tab");
    tab.setAttribute("aria-controls", panel.id);
    tab.setAttribute("role", "tab");
  }
  tabs.append(previewTab, graphicsTab);

  const tools = item("div", {class: "guest-browser-tools"});
  const start = button("Serve Workspace", "browser-preview-start");
  const stop = button("Stop server", "browser-preview-stop");
  stop.hidden = true;
  const workspaceLabel = item("span", {class: "guest-browser-context"});
  tools.append(start, stop, workspaceLabel);
  const form = item("form", {class: "guest-browser-address"});
  const label = item("label", {for: "guest-preview-address"}, "Guest address");
  const address = item("input", {
    id: "guest-preview-address", "data-testid": "browser-preview-address",
    placeholder: "http://localhost:8000/", required: "", spellcheck: "false",
    autocapitalize: "off", autocomplete: "off",
  });
  const go = button("Go", "browser-preview-go");
  go.type = "submit";
  const refresh = button("Reload", "browser-preview-reload");
  refresh.disabled = true;
  form.append(label, address, go, refresh);
  const surface = item("div", {class: "guest-browser-surface"});
  const empty = item("div", {class: "guest-browser-empty"});
  empty.append(
    item("h2", {}, "Preview a guest server"),
    item("p", {}, "Serve the selected Workspace or enter the port of a dev server already running in Linux."),
  );
  const frame = item("iframe", {
    title: "Guest Preview", sandbox: "allow-scripts allow-same-origin", referrerpolicy: "no-referrer",
    "data-testid": "browser-preview-frame",
  });
  frame.hidden = true;
  surface.append(empty, frame);
  const status = item("p", {
    class: "guest-browser-status", role: "status", "aria-live": "polite",
    "data-testid": "browser-preview-status",
  }, "Waiting for a guest HTTP server.");
  preview.append(tools, form, surface, status);
  root.append(tabs, preview, graphics);
  container.replaceChildren(root);

  let selection = desktop.getWorkspace();
  let activeRequest = 0;
  let connectedPort;
  let server;
  let graphicsApp;
  let disposed = false;
  let visible = true;
  let currentTab;
  const requests = new Set();

  function setStatus(text, failed = false) {
    status.textContent = text;
    status.dataset.error = String(failed);
  }

  function reconcileWorkspace(fields) {
    selection = fields;
    const label = fields && [fields.project, fields.branch, fields.workspace].join(" / ");
    workspaceLabel.textContent = server?.label ?? label ?? "Select a Workspace in Terminal";
    workspaceLabel.title = workspaceLabel.textContent;
    start.disabled = !selection || Boolean(server);
  }

  function display(tab) {
    currentTab = tab;
    const showingPreview = tab === "preview";
    preview.hidden = !showingPreview;
    graphics.hidden = showingPreview;
    previewTab.setAttribute("aria-selected", String(showingPreview));
    graphicsTab.setAttribute("aria-selected", String(!showingPreview));
    previewTab.tabIndex = showingPreview ? 0 : -1;
    graphicsTab.tabIndex = showingPreview ? -1 : 0;
    graphicsApp?.setVisible(visible && !showingPreview);
    if (!showingPreview && !graphicsApp) {
      graphics.textContent = "Loading guest app controls…";
      void import("./guest-browser/graphics-app.mjs").then(({mountGraphics}) => {
        if (disposed) return;
        graphicsApp = mountGraphics(graphics, desktop, () => {
          try { return guestAddress(address.value); } catch { return undefined; }
        });
        graphicsApp.setVisible(visible && currentTab === "graphics");
      }).catch(error => { graphics.textContent = error.message; });
    }
  }

  async function navigate() {
    const sequence = ++activeRequest;
    go.disabled = true;
    refresh.disabled = true;
    frame.hidden = true;
    empty.hidden = false;
    try {
      const {port, path} = guestAddress(address.value);
      setStatus(`Connecting to Linux on port ${port}…`);
      const result = await client.request("browser-preview-probe", port);
      if (disposed || sequence !== activeRequest) return;
      connectedPort = port;
      const bridge = new URL("bridge.html", scope);
      bridge.search = new URLSearchParams({key, port, path});
      frame.src = bridge.href;
      frame.hidden = false;
      empty.hidden = true;
      refresh.disabled = false;
      setStatus(`Guest port ${port} · HTTP ${result.status}`);
    } catch (error) {
      if (sequence !== activeRequest || disposed) return;
      connectedPort = undefined;
      frame.removeAttribute("src");
      setStatus(`${error.message} Check that the dev server is listening on guest loopback.`, true);
    } finally {
      if (!disposed && sequence === activeRequest) go.disabled = false;
    }
  }

  async function startServer() {
    if (server || !selection) return;
    const fields = selection;
    const label = [fields.project, fields.branch, fields.workspace].join(" / ");
    const task = server = {label};
    reconcileWorkspace(selection);
    stop.hidden = false;
    stop.textContent = "Cancel start";
    setStatus("Starting a server in the selected Workspace…");
    try {
      const {port} = await client.request("browser-preview-start", fields);
      if (server !== task || disposed) return;
      task.port = port;
      stop.textContent = "Stop server";
      address.value = `http://localhost:${port}/`;
      await navigate();
    } catch (error) {
      if (server !== task || disposed) return;
      server = undefined;
      stop.hidden = true;
      reconcileWorkspace(selection);
      setStatus(error.message, true);
    }
  }

  async function stopServer() {
    if (!server) return;
    const {port} = server;
    server = undefined;
    stop.hidden = true;
    if (!port || port === connectedPort) {
      activeRequest++;
      connectedPort = undefined;
      frame.hidden = true;
      frame.removeAttribute("src");
      empty.hidden = false;
      refresh.disabled = true;
      go.disabled = false;
    }
    reconcileWorkspace(selection);
    try {
      await client.request("browser-preview-stop");
      if (!disposed) setStatus("Workspace server stopped.");
    } catch (error) {
      if (!disposed) setStatus(error.message, true);
    }
  }

  function onServerEnded({detail}) {
    if (server?.port !== detail.port) return;
    server = undefined;
    stop.hidden = true;
    reconcileWorkspace(selection);
    setStatus(`Workspace server ended (${detail.exit}).`, true);
  }

  async function onRelay(event) {
    const {data, ports: [reply]} = event;
    if (disposed || event.origin !== previewHost.origin || event.source !== frame.contentWindow ||
        data?.type !== relayName || data.key !== key || data.port !== connectedPort || !reply) return;
    requests.add(data.id);
    reply.onmessage = ({data: signal}) => {
      if (signal?.type === "cancel") void client.request("browser-preview-cancel", data.id).catch(() => {});
    };
    reply.postMessage({type: "accept"});
    try {
      const result = await client.request("browser-preview-fetch", data);
      if (disposed) { await result.body?.cancel(); return; }
      reply.postMessage({type: "response", ...result}, result.body ? [result.body] : []);
    } catch (error) {
      reply.postMessage({type: "error", message: error.message});
    } finally {
      requests.delete(data.id);
      reply.close();
    }
  }

  previewTab.addEventListener("click", () => display("preview"));
  graphicsTab.addEventListener("click", () => display("graphics"));
  tabs.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const selected = event.key === "Home" ? "preview" : event.key === "End" ? "graphics"
      : currentTab === "preview" ? "graphics" : "preview";
    display(selected);
    (selected === "preview" ? previewTab : graphicsTab).focus();
  });
  form.addEventListener("submit", event => { event.preventDefault(); void navigate(); });
  refresh.addEventListener("click", navigate);
  start.addEventListener("click", startServer);
  stop.addEventListener("click", stopServer);
  client.addEventListener("browser-server-ended", onServerEnded);
  window.addEventListener("message", onRelay);
  const unsubscribe = desktop.subscribeWorkspace(reconcileWorkspace);
  reconcileWorkspace(selection);
  display("preview");
  return {
    focus() { (currentTab === "preview" ? previewTab : graphicsTab).focus(); },
    setVisible(show) {
      visible = show;
      graphicsApp?.setVisible(show && currentTab === "graphics");
    },
    dispose() {
      disposed = true;
      unsubscribe?.();
      client.removeEventListener("browser-server-ended", onServerEnded);
      window.removeEventListener("message", onRelay);
      frame.removeAttribute("src");
      for (const id of requests) void client.request("browser-preview-cancel", id).catch(() => {});
      if (server) void stopServer();
      graphicsApp?.dispose();
    },
  };
}
