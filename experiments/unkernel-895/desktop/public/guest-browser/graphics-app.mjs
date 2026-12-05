const APP_NAMES = {firefox: "Firefox ESR", editor: "Mousepad", glimmer: "Glimmer"};

function button(label, id) {
  const node = document.createElement("button");
  node.className = "tool";
  node.type = "button";
  node.dataset.testid = id;
  node.textContent = label;
  return node;
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function createAudio() {
  const context = new AudioContext();
  let next = 0;
  const sources = new Set();
  void context.resume().catch(() => {});
  return {
    append({format: {rate, channels, format}, data, frames}) {
      if (context.state !== "running" || next - context.currentTime > 0.25 || !frames) return;
      const buffer = context.createBuffer(channels, frames, rate);
      const bytes = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (let channel = 0; channel < channels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let index = 0; index < frames; index++) {
          const offset = index * channels + channel;
          samples[index] = format === 1 ? (bytes.getUint8(offset) - 128) / 128
            : bytes.getInt16(offset * 2, true) / 32768;
        }
      }
      const source = context.createBufferSource();
      const volume = context.createGain();
      volume.gain.value = 0.5;
      source.buffer = buffer;
      source.connect(volume).connect(context.destination);
      source.start(Math.max(context.currentTime + 0.015, next));
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        source.disconnect();
        volume.disconnect();
      };
      next = Math.max(context.currentTime + 0.015, next) + buffer.duration;
      return true;
    },
    close() {
      for (const source of sources) source.stop();
      sources.clear();
      void context.close().catch(() => {});
    },
  };
}

function compositorSource(client) {
  let closed = false;
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (closed) return {done: true};
          try {
            const link = await client.request("browser-graphics-connect");
            const close = () => { void client.request("browser-graphics-close-link", link.id).catch(() => {}); };
            if (closed) { close(); return {done: true}; }
            return {value: {readable: link.body, writable: link.writable, close}, done: false};
          } catch (error) {
            if (closed) return {done: true};
            throw error;
          }
        },
      };
    },
    close() {
      if (closed) return;
      closed = true;
      void client.request("browser-graphics-close-link").catch(() => {});
    },
  };
}

function compositorBuffers(client) {
  const readv = async (token, spans) => {
    const {bytes} = await client.request("browser-graphics-read-buffer", token, spans.map(({offset, dst}) => [offset, dst.length]));
    let end = 0;
    for (const {dst} of spans) {
      dst.set(bytes.subarray(end, end + dst.length));
      end += dst.length;
    }
  };
  return {
    open(handle) { return client.request("browser-graphics-open-buffer", handle); },
    read(token, offset, dst) { return readv(token, [{offset, dst}]); },
    readv,
    close(token) { void client.request("browser-graphics-close-buffer", token).catch(() => {}); },
  };
}

export function mountGraphics(container, desktop, getPreview) {
  const {client} = desktop;
  const toolbar = document.createElement("div");
  toolbar.className = "guest-browser-tools guest-graphics-tools";
  const commands = new Map();
  for (const [app, name] of Object.entries(APP_NAMES)) {
    const open = button(`Open ${name}`, `browser-graphics-${app}`);
    open.addEventListener("click", () => { void launch(app); });
    commands.set(app, open);
    toolbar.append(open);
  }
  const stop = button("Close guest app", "browser-graphics-stop");
  stop.hidden = true;
  toolbar.append(stop);
  const editorPath = document.createElement("input");
  editorPath.id = "mousepad-workspace-file";
  editorPath.dataset.testid = "browser-graphics-editor-path";
  editorPath.placeholder = "Optional relative path";
  editorPath.autocomplete = "off";
  editorPath.spellcheck = false;
  editorPath.maxLength = 256;
  const editorLabel = document.createElement("label");
  editorLabel.htmlFor = editorPath.id;
  editorLabel.textContent = "Mousepad file";
  const fileOptions = document.createElement("div");
  fileOptions.className = "guest-browser-address guest-editor-path";
  fileOptions.append(editorLabel, editorPath);
  const surface = document.createElement("div");
  surface.className = "guest-graphics-surface";
  const empty = document.createElement("div");
  empty.className = "guest-browser-empty";
  const heading = document.createElement("h2");
  heading.textContent = "Guest Linux apps";
  const description = document.createElement("p");
  description.textContent = "Firefox ESR and Mousepad open through Wayland. Their first launch installs Debian packages in this guest. Glimmer uses the Linux display and sound devices.";
  empty.append(heading, description);
  const stage = document.createElement("div");
  stage.className = "guest-wayland-stage";
  stage.dataset.testid = "browser-wayland-stage";
  stage.tabIndex = 0;
  stage.setAttribute("aria-label", "Guest display. Enter sends keyboard input to Linux. Alt Escape returns to Browser controls.");
  stage.hidden = true;
  const canvas = document.createElement("canvas");
  canvas.className = "guest-fb-canvas";
  canvas.setAttribute("aria-label", "Glimmer game display. Use arrow keys and Space.");
  canvas.dataset.testid = "browser-glimmer-canvas";
  canvas.tabIndex = 0;
  canvas.hidden = true;
  surface.append(empty, stage, canvas);
  const status = document.createElement("p");
  status.className = "guest-browser-status";
  status.setAttribute("role", "status");
  status.dataset.testid = "browser-graphics-status";
  status.textContent = "Select an app to open.";
  const footer = document.createElement("div");
  footer.className = "guest-graphics-footer";
  const pan = document.createElement("div");
  pan.className = "guest-wayland-pan";
  pan.setAttribute("role", "group");
  pan.setAttribute("aria-label", "Pan across the guest window");
  const left = button("Pan left", "browser-graphics-pan-left");
  const right = button("Pan right", "browser-graphics-pan-right");
  pan.append(left, right);
  pan.hidden = true;
  footer.append(status, pan);
  container.replaceChildren(toolbar, fileOptions, surface, footer);

  let job;
  let compositor;
  let visible = true;
  let disposed = false;
  let stageFrame;
  let painted = 0;
  let generatedAudioFrames = 0;
  let playedAudioFrames = 0;
  const keys = new Set();
  const guestBounds = new ResizeObserver(fitGuestBounds);
  guestBounds.observe(stage);

  function setStatus(text, failed = false) {
    status.textContent = text;
    status.dataset.error = String(failed);
  }

  function chrome() {
    for (const open of commands.values()) open.disabled = Boolean(job);
    editorPath.disabled = Boolean(job);
    fileOptions.hidden = Boolean(job) && job.app !== "editor";
    empty.hidden = Boolean(job);
    stop.hidden = !job;
    stage.hidden = !job || job.app === "glimmer";
    canvas.hidden = job?.app !== "glimmer";
    updatePan();
  }

  function updatePan() {
    const distance = stage.scrollWidth - stage.clientWidth;
    pan.hidden = Boolean(stage.hidden || !visible || distance <= 1);
    left.disabled = stage.scrollLeft <= 1;
    right.disabled = stage.scrollLeft >= distance - 1;
  }

  function panGuest(direction) {
    stage.scrollBy({left: direction * Math.max(80, Math.round(stage.clientWidth * .65)), behavior: "instant"});
    updatePan();
  }

  function fitGuestBounds() {
    updatePan();
    if (!compositor || !stage.clientWidth || !stage.clientHeight) return;
    // Wayland output size follows the container. Bounds send the actual
    // available area for an already maximized toplevel to reconfigure.
    compositor.engine.setBounds(stage.clientWidth, stage.clientHeight);
  }

  function updateWindows() {
    cancelAnimationFrame(stageFrame);
    stageFrame = requestAnimationFrame(() => {
      const windows = compositor?.windows() ?? [];
      stage.dataset.windowTitle = windows[0]?.title ?? "";
      for (const window of windows) {
        if (!window.maximized) window.setMaximized(true);
        window.setVisible(visible && !window.minimized);
      }
    });
  }

  function dropKeys() {
    for (const code of keys) void client.request("browser-graphics-key", code, false).catch(() => {});
    keys.clear();
  }

  function cleanDisplay() {
    if (job?.audio) job.audio.close();
    dropKeys();
    cancelAnimationFrame(stageFrame);
    compositor?.dispose();
    compositor = undefined;
    canvas.width = canvas.width;
    job = undefined;
    chrome();
  }

  async function drawFrames(active) {
    while (job === active && !disposed) {
      if (visible) {
        const frame = await client.request("browser-graphics-frame");
        if (job !== active || disposed) return;
        if (frame) {
          const {width, height, bytes, frames} = frame;
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }
          const context = canvas.getContext("2d");
          context.putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.length), width, height), 0, 0);
          canvas.dataset.frames = String(frames);
          if (active.state !== "running") {
            active.state = "running";
            setStatus("Glimmer is running in Linux.");
          }
        }
      }
      await wait(45);
    }
  }

  async function launch(app) {
    if (job || disposed) return;
    const active = job = {app, state: "starting"};
    painted = 0;
    generatedAudioFrames = 0;
    playedAudioFrames = 0;
    delete stage.dataset.frames;
    delete canvas.dataset.frames;
    delete canvas.dataset.pcmFrames;
    delete canvas.dataset.audioFrames;
    chrome();
    setStatus(`Starting ${APP_NAMES[app]}…`);
    try {
      if (app === "glimmer") {
        if (typeof AudioContext === "function") active.audio = createAudio();
        canvas.focus();
      } else {
        const wland = await import("/guest-browser/wland/client.mjs");
        if (job !== active) return;
        compositor = await wland.createWland({
          container: stage,
          link: wland.createStreamLink(compositorSource(client)),
          buffers: compositorBuffers(client),
          scale: 1,
          webgl: "never",
          autoFocus: false,
          clipboard: false,
          dnd: false,
          shortcuts: false,
          mount(win) {
            stage.append(win.element);
            guestBounds.observe(win.element);
          },
          unmount(win) {
            guestBounds.unobserve(win.element);
            win.element.remove();
          },
          onWindowsChange: updateWindows,
          onEvent(event) {
            if (job !== active) return;
            if (event.type === "commit") {
              stage.dataset.frames = String(++painted);
              if (active.state !== "running" && compositor?.windows().length) {
                active.state = "running";
                setStatus(`${APP_NAMES[app]} is running in Wayland.`);
              }
            }
            if (event.type === "error" && active.state !== "running") {
              setStatus(event.detail || "Wayland is waiting for guest pixels.", true);
            }
          },
        });
        if (job !== active || disposed) { compositor.dispose(); compositor = undefined; return; }
        fitGuestBounds();
      }
      const address = getPreview();
      await client.request("browser-graphics-start", app, {
        workspace: desktop.getWorkspace(),
        editorPath: app === "editor" ? editorPath.value.trim() : undefined,
        previewPort: address?.port,
        previewPath: address?.path,
      });
      if (app === "glimmer" && job === active) await drawFrames(active);
    } catch (error) {
      if (job !== active) return;
      cleanDisplay();
      setStatus(error.message, true);
    }
  }

  async function close() {
    if (!job) return;
    cleanDisplay();
    try {
      await client.request("browser-graphics-stop");
      if (!disposed) setStatus("Guest app closed.");
    } catch (error) {
      if (!disposed) setStatus(error.message, true);
    }
  }

  function onStatus({detail}) {
    if (detail.app !== job?.app) return;
    if (detail.state === "error" || detail.state === "stopped") {
      cleanDisplay();
      setStatus(detail.message, detail.state === "error");
    } else if (job.state !== "running") {
      setStatus(detail.message);
    }
  }

  function onAudio({detail}) {
    if (job?.app !== "glimmer") return;
    generatedAudioFrames += detail.frames;
    canvas.dataset.pcmFrames = String(generatedAudioFrames);
    if (visible && job.audio?.append(detail)) {
      playedAudioFrames += detail.frames;
      canvas.dataset.audioFrames = String(playedAudioFrames);
    }
  }

  left.addEventListener("click", () => panGuest(-1));
  right.addEventListener("click", () => panGuest(1));
  stage.addEventListener("scroll", updatePan);
  editorPath.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      void launch("editor");
    }
  });
  stage.addEventListener("keydown", event => {
    if (event.code === "Escape" && event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      compositor?.input.blur();
      stop.focus();
    } else if (event.target === stage && event.code === "Enter") {
      const window = compositor?.view.windows().at(-1);
      if (window) {
        event.preventDefault();
        compositor.input.focus(window.conn, window.surface);
      }
    }
  }, {capture: true});
  stage.addEventListener("pointerdown", event => {
    const element = event.target.closest(".wland-window");
    const key = element?.dataset.wlandWindow;
    const match = /^c(\d+)s(\d+)$/.exec(key ?? "");
    if (match) compositor?.input.focus(Number(match[1]), Number(match[2]));
  }, {capture: true});
  for (const type of ["keydown", "keyup"]) {
    canvas.addEventListener(type, event => {
      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "Enter", "Escape", "KeyW", "KeyA", "KeyS", "KeyD"].includes(event.code)) return;
      event.preventDefault();
      if (event.repeat) return;
      const pressed = type === "keydown";
      if (pressed) keys.add(event.code);
      else keys.delete(event.code);
      void client.request("browser-graphics-key", event.code, pressed).catch(() => {});
    });
  }
  canvas.addEventListener("blur", dropKeys);
  stop.addEventListener("click", close);
  client.addEventListener("browser-graphics-status", onStatus);
  client.addEventListener("browser-graphics-pcm", onAudio);
  chrome();
  return {
    setVisible(show) {
      visible = show;
      if (!show) {
        compositor?.input.blur();
        dropKeys();
      }
      if (show) fitGuestBounds();
      else updatePan();
      updateWindows();
    },
    dispose() {
      disposed = true;
      guestBounds.disconnect();
      client.removeEventListener("browser-graphics-status", onStatus);
      client.removeEventListener("browser-graphics-pcm", onAudio);
      void close();
    },
  };
}
