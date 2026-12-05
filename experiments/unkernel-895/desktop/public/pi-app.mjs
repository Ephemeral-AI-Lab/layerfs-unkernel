const FIXTURE_PROMPT = "Update the LayerFS desktop fixture and run its test.";

function suggestedWorkspace(value) {
  return (value || "desktop").slice(0, 61) + "-pi";
}

function replaceOptions(select, values, preferred) {
  select.replaceChildren(...values.map(value => {
    const option = document.createElement("option");
    option.value = option.textContent = value;
    return option;
  }));
  if (values.includes(preferred)) select.value = preferred;
}

export function mountPi(container, desktop) {
  container.innerHTML = `
    <section class="pi-app" aria-label="Pi coding agent" data-testid="pi-app">
      <form class="pi-form">
        <div class="pi-heading">
          <h2>Pi coding agent</h2>
          <p>Run Pi in a private Workspace from the Branch you choose.</p>
        </div>
        <div class="pi-fields">
          <label>Project<select name="project" required></select></label>
          <label>Branch<select name="branch" required></select></label>
          <label>Workspace<input name="workspace" maxlength="64" required autocomplete="off" spellcheck="false"></label>
          <label>Model<select name="model">
            <option value="default">No model</option>
            <option value="fixture">Offline fixture model</option>
          </select></label>
          <label>Interface<select name="interface">
            <option value="tui">Linux terminal</option>
            <option value="native">Desktop panel</option>
          </select></label>
        </div>
        <p class="pi-path" hidden></p>
        <p class="pi-model-note">Use Pi’s local terminal commands or choose the offline fixture model.</p>
        <div class="pi-form-actions"><button class="tool" data-testid="pi-start" type="submit">Start Pi</button></div>
      </form>
      <div class="pi-session" hidden>
        <div class="pi-toolbar">
          <button type="button" class="tool" data-testid="pi-open-workspace">Open in Terminal</button>
          <button type="button" class="tool" data-testid="pi-stop">Stop Pi</button>
          <code class="pi-workspace-label"></code>
        </div>
        <div class="pi-pty" role="group" aria-label="Pi Linux terminal" data-testid="pi-pty"></div>
        <section class="pi-native" aria-label="Pi desktop panel" data-testid="pi-native" hidden>
          <ol class="pi-transcript" role="log" aria-label="Pi conversation"></ol>
          <form class="pi-prompt">
            <label for="desktop-pi-prompt">Prompt</label>
            <textarea id="desktop-pi-prompt" rows="2" maxlength="16000" required></textarea>
            <div class="pi-prompt-actions">
              <button class="tool primary" type="submit" data-testid="pi-send">Send</button>
              <button class="tool" type="button" data-testid="pi-interrupt" disabled>Interrupt</button>
            </div>
          </form>
        </section>
      </div>
      <footer class="pi-status" role="status" aria-live="polite" data-testid="pi-status">Choose a Workspace to start Pi.</footer>
    </section>
  `;
  const app = container.querySelector(".pi-app");
  const find = selector => app.querySelector(selector);
  const form = find(".pi-form");
  const view = find(".pi-session");
  const host = find(".pi-pty");
  const status = find(".pi-status");
  const path = find(".pi-path");
  const native = find(".pi-native");
  const transcript = find(".pi-transcript");
  const prompt = find(".pi-prompt");
  const promptInput = find("#desktop-pi-prompt");
  const sendButton = find('[data-testid="pi-send"]');
  const interruptButton = find('[data-testid="pi-interrupt"]');
  const startButton = find('[data-testid="pi-start"]');
  const stopButton = find('[data-testid="pi-stop"]');
  const terminalButton = find('[data-testid="pi-open-workspace"]');
  const {project, branch, workspace, model} = form.elements;
  let preset;
  let modified = false;
  let current;
  let disposed = false;

  function report(message, state, error = false) {
    app.dataset.state = state;
    status.textContent = message;
    status.dataset.error = String(error);
  }

  function projects() {
    return desktop.getConfig()?.projects ?? [];
  }

  function branches(preferred) {
    replaceOptions(branch, projects().find(item => item.project === project.value)?.branches ?? [], preferred);
    startButton.disabled = !branch.value;
  }

  function selectWorkspace(fields) {
    preset = fields;
    const defaults = fields ?? desktop.getWorkspace() ?? desktop.getConfig();
    const selectedProject = defaults?.project ?? defaults?.defaultProject;
    const selectedBranch = defaults?.branch ?? defaults?.defaultBranch;
    const defaultWorkspace = defaults?.workspace ?? defaults?.defaultWorkspace;
    replaceOptions(project, projects().map(item => item.project), selectedProject);
    branches(selectedBranch);
    workspace.value = fields?.workspace ?? suggestedWorkspace(defaultWorkspace);
    path.hidden = !fields?.directory && !fields?.selectedFile;
    path.textContent = fields?.selectedFile
      ? `Selected file: ${fields.selectedFile}`
      : fields?.directory ? `Start in ${fields.directory}` : "";
  }

  function showConfiguration() {
    terminalButton.disabled = false;
    stopButton.disabled = false;
    stopButton.textContent = "Stop Pi";
    view.hidden = true;
    form.hidden = false;
  }

  function addTranscript(kind, label, content = "") {
    const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 28;
    const item = document.createElement("li");
    const heading = document.createElement("strong");
    const body = document.createElement("p");
    item.dataset.kind = kind;
    heading.textContent = label;
    body.textContent = content;
    item.append(heading, body);
    transcript.append(item);
    if (transcript.children.length > 150) transcript.firstElementChild.remove();
    if (atBottom) transcript.scrollTop = transcript.scrollHeight;
    return body;
  }

  function setNativeBusy(busy) {
    promptInput.disabled = busy;
    sendButton.disabled = busy;
    interruptButton.disabled = !busy || app.dataset.state === "opening";
  }

  function finish(session, message, failed = false) {
    if (current !== session) return;
    current = undefined;
    session.pty?.close().catch(() => {});
    showConfiguration();
    if (!disposed) {
      report(message, failed ? "error" : "closed", failed);
      if (container.contains(document.activeElement) || document.activeElement === document.body) startButton.focus();
    }
  }

  async function stop() {
    const session = current;
    if (!session) return;
    session.stopping = true;
    stopButton.disabled = true;
    report("Stopping Pi…", "stopping");
    try {
      if (session.native) {
        await desktop.client.request("pi-rpc-close", session.id);
      } else {
        await session.pty.close();
      }
      finish(session, "Pi stopped. Your Workspace draft is retained.");
    } catch (error) {
      if (current !== session) return;
      session.stopping = false;
      stopButton.disabled = false;
      if (!disposed) report(error.message, "error", true);
    }
  }

  function label(fields) {
    return [fields.project, fields.branch, fields.workspace].join(" / ");
  }

  async function launch(event) {
    event.preventDefault();
    if (current || !form.reportValidity()) return;
    const fields = {
      project: project.value,
      branch: branch.value,
      workspace: workspace.value.trim(),
      directory: preset?.project === project.value && preset.branch === branch.value && preset.workspace === workspace.value.trim()
        ? preset.directory : undefined,
    };
    if (!fields.workspace) {
      report("Enter a Workspace name.", "error", true);
      workspace.focus();
      return;
    }
    const fixture = model.value === "fixture";
    const nativeMode = form.elements.interface.value === "native";
    form.hidden = true;
    view.hidden = false;
    host.hidden = nativeMode;
    native.hidden = !nativeMode;
    host.replaceChildren();
    transcript.replaceChildren();
    terminalButton.disabled = true;
    stopButton.textContent = "Cancel launch";
    find(".pi-workspace-label").textContent = label(fields);
    find(".pi-workspace-label").title = label(fields);
    report("Mounting the Pi Workspace…", "opening");
    let session;
    try {
      if (nativeMode) {
        const id = "pi-panel-" + crypto.randomUUID();
        session = {id, fields, fixture, native: true, tools: new Map()};
        current = session;
        promptInput.value = "";
        setNativeBusy(true);
        const mounted = await desktop.client.request("pi-rpc-open", {id, ...fields, fixture});
        if (current === session) {
          session.fields = {...fields, ...mounted};
          terminalButton.disabled = false;
          stopButton.textContent = "Stop Pi";
        }
        return;
      }
      const pty = desktop.createPty(host, {program: "pi", ...fields, fixture});
      session = {id: pty.id, pty, fields, fixture};
      current = session;
      const mounted = await pty.ready;
      if (current !== session || session.stopping || disposed) return;
      session.fields = {...fields, ...mounted};
      terminalButton.disabled = false;
      stopButton.textContent = "Stop Pi";
      pty.fit();
      if (app.closest("[data-active='true']")) pty.focus();
      report(fixture ? "Pi process started · offline fixture model" : "Pi process started · Linux ARM64", "running");
    } catch (error) {
      if (session) {
        if (!session.stopping) finish(session, error.message, true);
      } else {
        showConfiguration();
        report(error.message, "error", true);
      }
    }
  }

  function updateSelection() {
    if (!current && !preset && !modified) selectWorkspace();
  }

  function progress({detail}) {
    if (current?.id === detail.id && !current.stopping) report(detail.message, "opening");
  }

  function exited({detail}) {
    if (current?.id !== detail.id) return;
    const failed = detail.exitCode !== 0 && !current.stopping;
    finish(current, failed
      ? `Pi exited with status ${detail.exitCode ?? "unknown"}. Reopen Pi to try again.`
      : "Pi stopped. Your Workspace draft is retained.", failed);
  }

  function gotRpc({detail}) {
    const session = current;
    if (session?.id !== detail.id || !session.native || session.stopping) return;
    switch (detail.type) {
      case "response":
        if (!detail.success) {
          addTranscript("error", "Pi", detail.error || "The command did not complete.");
          report("Pi could not complete the command.", "error", true);
          setNativeBusy(false);
        } else if (detail.command === "get_state") {
          report(detail.model
            ? "Pi ready · " + (session.fixture ? "offline fixture model" : detail.model.id)
            : "Pi ready · no model is configured.", "running");
          setNativeBusy(!detail.model);
          interruptButton.disabled = true;
          if (detail.model && app.closest("[data-active='true']")) promptInput.focus();
        }
        break;
      case "text": {
        if (!session.reply) session.reply = addTranscript("reply", "Pi");
        session.reply.textContent = (session.reply.textContent + detail.value).slice(-50_000);
        transcript.scrollTop = transcript.scrollHeight;
        break;
      }
      case "tool_execution_start":
        session.tools.set(detail.call, addTranscript("tool", detail.name, "Running…"));
        break;
      case "tool_execution_end": {
        const label = `${detail.name} · ${detail.failed ? "Failed" : "Complete"}`;
        const body = session.tools.get(detail.call);
        session.tools.delete(detail.call);
        if (body?.isConnected) {
          body.parentElement.dataset.kind = detail.failed ? "error" : "tool";
          body.previousElementSibling.textContent = label;
          body.textContent = detail.result;
        } else {
          addTranscript(detail.failed ? "error" : "tool", label, detail.result);
        }
        break;
      }
      case "agent_end":
        if (detail.error) addTranscript("error", "Pi", detail.error);
        session.reply = undefined;
        report(detail.error ? "Pi could not finish the request." : "Pi ready.", detail.error ? "error" : "running", Boolean(detail.error));
        setNativeBusy(false);
        if (app.closest("[data-active='true']")) promptInput.focus();
        break;
      case "error":
        addTranscript("error", "Pi", detail.error);
        report("Pi's RPC connection failed.", "error", true);
        setNativeBusy(true);
        break;
      case "exit":
        finish(session, detail.requested ? "Pi stopped. Your Workspace draft is retained."
          : `Pi desktop panel exited (${detail.code ?? "connection lost"}).`, !detail.requested);
        break;
    }
  }

  form.addEventListener("submit", launch);
  form.addEventListener("change", () => { modified = true; });
  workspace.addEventListener("input", () => { modified = true; });
  project.addEventListener("change", () => branches(branch.value));
  model.addEventListener("change", () => {
    find(".pi-model-note").textContent = model.value === "fixture"
      ? `Deterministic local tools test. Prompt: ${FIXTURE_PROMPT}`
      : "Use Pi’s local terminal commands or choose the offline fixture model.";
  });
  stopButton.addEventListener("click", stop);
  terminalButton.addEventListener("click", () => {
    const fields = current?.fields;
    if (fields) desktop.openTerminal(fields);
  });
  desktop.client.addEventListener("pi-status", progress);
  desktop.client.addEventListener("exit", exited);
  desktop.client.addEventListener("pi-rpc", gotRpc);
  prompt.addEventListener("submit", async event => {
    event.preventDefault();
    const message = promptInput.value.trim();
    if (!current?.native || !message || sendButton.disabled) return;
    addTranscript("user", "You", message);
    promptInput.value = "";
    report("Pi is working…", "working");
    setNativeBusy(true);
    try {
      await desktop.client.request("pi-rpc-command", current.id, "prompt", message);
    } catch (error) {
      if (!current?.native) return;
      addTranscript("error", "Pi", error.message);
      setNativeBusy(false);
      report("Pi could not send the request.", "error", true);
    }
  });
  interruptButton.addEventListener("click", async () => {
    if (!current?.native) return;
    interruptButton.disabled = true;
    try {
      await desktop.client.request("pi-rpc-command", current.id, "abort");
    } catch (error) {
      if (current?.native) addTranscript("error", "Pi", error.message);
    }
  });
  const unsubscribe = desktop.subscribeWorkspace(updateSelection);
  selectWorkspace();

  const onResize = new ResizeObserver(() => current?.pty?.fit());
  onResize.observe(host);
  return {
    open(fields) {
      if (!fields) return;
      if (!current) {
        selectWorkspace(fields);
      } else if (fields.project !== current.fields.project || fields.branch !== current.fields.branch
          || fields.workspace !== current.fields.workspace) {
        report("Stop Pi before selecting another Workspace.", app.dataset.state);
      }
    },
    focus() {
      if (current?.native && !promptInput.disabled) promptInput.focus();
      else if (current?.pty) current.pty.focus();
      else if (current) stopButton.focus();
      else project.focus();
    },
    visibility(visible) {
      if (visible) current?.pty?.fit();
    },
    dispose() {
      disposed = true;
      onResize.disconnect();
      unsubscribe();
      desktop.client.removeEventListener("pi-status", progress);
      desktop.client.removeEventListener("exit", exited);
      desktop.client.removeEventListener("pi-rpc", gotRpc);
      return stop();
    },
  };
}
