const apps = {
  terminal: {title: "Terminal", width: 1060, height: 648, x: 154, y: 54},
  pi: {title: "Pi", width: 800, height: 555, x: 211, y: 85},
  files: {title: "Files", width: 800, height: 580, x: 116, y: 106},
  browser: {title: "Browser", width: 930, height: 630, x: 185, y: 60},
  system: {title: "System", width: 660, height: 561, x: 268, y: 103},
};

const create = (tag, className, text) => Object.assign(document.createElement(tag), {className, textContent: text ?? ""});
const find = id => document.getElementById(id);
const limit = (value, min, max) => Math.min(max, Math.max(min, value));
const appIcon = id => Object.assign(create("span", "app-icon app-icon-" + id), {ariaHidden: "true"});

function button(className, label) {
  return Object.assign(create("button", className, label), {type: "button"});
}

function control(name, icon) {
  const result = button("window-control");
  result.setAttribute("aria-label", name);
  result.title = name;
  result.append(create("span", icon));
  return result;
}

export function createDesktopShell({storageKey, onLaunch, onTerminalClose}) {
  const stage = find("desktop-stage");
  const desktopShortcuts = find("desktop-shortcuts");
  const launcher = find("desktop-launcher");
  const launcherItems = find("launcher-items");
  const start = find("start-button");
  const showDesktop = find("show-desktop");
  const tasks = find("task-list");
  const windows = new Map();
  const stack = [];
  let active;
  let booting = true;
  let showSet;
  let saved = {};

  try { saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}") || {}; }
  catch { /* Default layout also works with storage disabled. */ }

  function persist() {
    if (booting) return;
    const layout = {_active: active};
    for (const [id, win] of windows) {
      layout[id] = {rect: win.rect, mode: win.mode, hidden: win.hidden};
    }
    try { localStorage.setItem(storageKey, JSON.stringify(layout)); }
    catch { /* Window placement is optional. */ }
  }

  function size() {
    return {width: stage.clientWidth, height: stage.clientHeight};
  }

  function isNarrow() { return size().width <= 680; }

  function constrain(rect) {
    const {width, height} = size();
    const w = limit(rect.w, Math.min(width, 340), width);
    const h = limit(rect.h, Math.min(height, 245), height);
    return {x: limit(rect.x, 0, width - w), y: limit(rect.y, 0, height - h), w, h};
  }

  function defaultRect(id) {
    const app = apps[id];
    const {width, height} = size();
    const x = Math.min(app.x, Math.max(7, width - 356));
    const y = Math.min(app.y, Math.max(7, height - 262));
    return constrain({x, y, w: Math.min(app.width, width - x - 18), h: Math.min(app.height, height - y - 18)});
  }

  function displayed(win) {
    const {width, height} = size();
    if (isNarrow() || win.mode === "maximized") return {x: 0, y: 0, w: width, h: height};
    if (win.mode === "left") return {x: 0, y: 0, w: Math.floor(width / 2), h: height};
    if (win.mode === "right") {
      const x = Math.floor(width / 2);
      return {x, y: 0, w: width - x, h: height};
    }
    return constrain(win.rect);
  }

  function render(win) {
    const {x, y, w, h} = displayed(win);
    const style = win.element.style;
    style.setProperty("--window-left", x + "px");
    style.setProperty("--window-top", y + "px");
    style.setProperty("--window-width", w + "px");
    style.setProperty("--window-height", h + "px");
    const raised = win.mode !== "normal";
    win.maximize.setAttribute("aria-pressed", String(raised));
    win.maximize.setAttribute("aria-label", raised ? "Restore window" : "Maximize window");
    win.maximize.title = raised ? "Restore window" : "Maximize window";
    win.grip.hidden = raised;
  }

  function focusOf(win) {
    if (win.lastFocus?.isConnected && !win.lastFocus.closest("[hidden]")) win.lastFocus.focus();
    else if (win.hooks?.focus) win.hooks.focus();
    else win.title.focus();
  }

  function restack() {
    for (const [index, id] of stack.entries()) {
      const win = windows.get(id);
      win.element.style.zIndex = 10 + index;
      win.element.dataset.active = String(id === active);
      win.task.setAttribute("aria-pressed", String(id === active && !win.hidden));
    }
  }

  function activate(id, takeFocus = true) {
    const win = windows.get(id);
    if (!win) return;
    if (active !== id) {
      stack.splice(stack.indexOf(id), 1);
      stack.push(id);
    }
    win.hidden = false;
    win.element.hidden = false;
    active = id;
    showSet = undefined;
    showDesktop.setAttribute("aria-pressed", "false");
    restack();
    render(win);
    win.hooks?.visibility?.(true);
    if (takeFocus) focusOf(win);
    persist();
  }

  function topVisible() {
    return stack.findLast(id => !windows.get(id).hidden);
  }

  function conceal(win, focus = true) {
    win.hidden = true;
    win.element.hidden = true;
    win.hooks?.visibility?.(false);
    if (active === win.id) {
      active = topVisible();
      if (focus) {
        if (active) focusOf(windows.get(active));
        else win.task.focus();
      }
    }
    restack();
    persist();
  }

  async function close(win) {
    if (win.closing) return;
    win.closing = true;
    if (win.id === "terminal") {
      try {
        if (await onTerminalClose() !== false) conceal(win);
      } finally { win.closing = false; }
      return;
    }
    try {
      await win.loading?.catch(() => {});
      await win.hooks?.dispose?.();
    } catch (error) {
      const status = win.body.querySelector(".desktop-app-error") ?? create("p", "desktop-app-error");
      status.textContent = error.message;
      win.body.prepend(status);
      win.closing = false;
      return;
    }
    windows.delete(win.id);
    stack.splice(stack.indexOf(win.id), 1);
    win.element.remove();
    win.task.remove();
    if (active === win.id) active = topVisible();
    restack();
    if (active) focusOf(windows.get(active));
    else start.focus();
    persist();
  }

  function toggleMaximize(win) {
    if (isNarrow()) return;
    win.mode = win.mode === "normal" ? "maximized" : "normal";
    render(win);
    persist();
  }

  function startDrag(win, event, resizing) {
    if (isNarrow() || event.button !== 0 || event.target.closest("button")) return;
    event.preventDefault();
    activate(win.id, false);
    const target = event.currentTarget;
    const initial = displayed(win);
    const originX = event.clientX;
    const originY = event.clientY;
    let started = win.mode === "normal";
    let origin = initial;
    target.setPointerCapture(event.pointerId);
    const move = e => {
      const dx = e.clientX - originX;
      const dy = e.clientY - originY;
      if (!started && Math.hypot(dx, dy) < 6) return;
      if (!started) {
        started = true;
        const rect = constrain(win.rect);
        origin = {x: originX - stage.getBoundingClientRect().left - rect.w / 2, y: originY - stage.getBoundingClientRect().top - 17, w: rect.w, h: rect.h};
        win.mode = "normal";
      }
      win.rect = constrain(resizing
        ? {...origin, w: Math.min(size().width - origin.x, origin.w + dx), h: Math.min(size().height - origin.y, origin.h + dy)}
        : {...origin, x: origin.x + dx, y: origin.y + dy});
      render(win);
    };
    const end = e => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      if (started && !resizing && e.type === "pointerup" && Math.hypot(e.clientX - originX, e.clientY - originY) > 6) {
        const bounds = stage.getBoundingClientRect();
        if (e.clientY - bounds.top < 12) win.mode = "maximized";
        else if (e.clientX - bounds.left < 17) win.mode = "left";
        else if (bounds.right - e.clientX < 17) win.mode = "right";
        render(win);
      }
      persist();
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  }

  function keyboardWindow(win, event) {
    if (event.target !== win.title || isNarrow()) return;
    const vector = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[event.key];
    if (!vector) return;
    event.preventDefault();
    if (event.altKey) {
      win.mode = {ArrowLeft: "left", ArrowRight: "right", ArrowUp: "maximized", ArrowDown: "normal"}[event.key];
    } else {
      win.mode = "normal";
      const [x, y] = vector.map(value => value * 18);
      win.rect = event.shiftKey
        ? constrain({...win.rect, w: win.rect.w + x, h: win.rect.h + y})
        : constrain({...win.rect, x: win.rect.x + x, y: win.rect.y + y});
    }
    render(win);
    persist();
  }

  function register(id, element, task, maximize, minimize, closeButton, body) {
    const previous = saved[id];
    const validRect = previous?.rect && ["x", "y", "w", "h"].every(key => Number.isFinite(previous.rect[key]));
    const title = element.querySelector(".titlebar");
    const grip = create("span", "resize-grip");
    grip.setAttribute("aria-hidden", "true");
    element.append(grip);
    const win = {id, element, body, task, title, grip, maximize, rect: validRect ? previous.rect : defaultRect(id),
      mode: ["normal", "maximized", "left", "right"].includes(previous?.mode) ? previous.mode : "normal"};
    windows.set(id, win);
    stack.push(id);
    element.dataset.appWindow = id;
    task.dataset.appTask = id;
    task.setAttribute("aria-label", apps[id].title);
    task.title = apps[id].title;
    title.tabIndex = 0;
    title.title = "Arrow keys move, Shift + arrows resize, Alt + arrows snap";
    element.addEventListener("pointerdown", () => { if (active !== id) activate(id, false); }, {capture: true});
    element.addEventListener("focusin", event => {
      if (!event.target.closest(".window-controls")) win.lastFocus = event.target;
      if (active !== id) activate(id, false);
    });
    title.addEventListener("pointerdown", event => startDrag(win, event, false));
    title.addEventListener("dblclick", event => { if (!event.target.closest("button")) toggleMaximize(win); });
    title.addEventListener("keydown", event => keyboardWindow(win, event));
    grip.addEventListener("pointerdown", event => startDrag(win, event, true));
    task.addEventListener("click", () => {
      if (active === id && !win.hidden) conceal(win);
      else onLaunch(id, undefined, true);
    });
    maximize.addEventListener("click", () => toggleMaximize(win));
    minimize.addEventListener("click", () => conceal(win));
    closeButton.addEventListener("click", () => close(win));
    render(win);
    return win;
  }

  function addApp(id) {
    const label = apps[id].title;
    const element = create("article", "window desktop-window");
    element.id = id + "-window";
    const title = create("header", "titlebar");
    const heading = create("h2", "", label);
    heading.id = id + "-window-title";
    element.setAttribute("aria-labelledby", heading.id);
    const controls = create("div", "window-controls");
    const minimize = control("Minimize window", "minimize-icon");
    const maximize = control("Maximize window", "maximize-icon");
    const closeButton = control("Close " + label + " window", "close-icon");
    controls.append(minimize, maximize, closeButton);
    title.append(appIcon(id), heading, controls);
    const body = create("div", "window-body");
    body.id = id + "-app";
    element.append(title, body);
    const task = button("task-button");
    task.setAttribute("aria-controls", element.id);
    task.append(appIcon(id), create("span", "", label));
    stage.insertBefore(element, find("boot-console"));
    tasks.append(task);
    return register(id, element, task, maximize, minimize, closeButton, body);
  }

  function toggleLauncher(show, returnFocus = true) {
    start.setAttribute("aria-expanded", String(show));
    launcher.hidden = !show;
    if (show) launcherItems.querySelector("button")?.focus();
    else if (returnFocus) start.focus();
  }

  for (const [id, app] of Object.entries(apps)) {
    const shortcut = button("desktop-shortcut");
    const li = button("launcher-command");
    for (const item of [shortcut, li]) {
      item.dataset.openApp = id;
      item.append(appIcon(id), create("span", "", app.title));
    }
    desktopShortcuts.append(shortcut);
    launcherItems.append(li);
  }
  document.addEventListener("click", event => {
    const choice = event.target.closest("[data-open-app]");
    if (choice) {
      toggleLauncher(false, false);
      onLaunch(choice.dataset.openApp);
    } else if (!event.target.closest("#desktop-launcher, #start-button") && !launcher.hidden) {
      toggleLauncher(false, false);
    }
  });
  start.addEventListener("click", () => toggleLauncher(launcher.hidden));
  document.addEventListener("keydown", event => {
    if (document.querySelector("dialog[open]")) return;
    if ((event.altKey && event.code === "Space") || event.key === "ContextMenu") {
      event.preventDefault();
      toggleLauncher(launcher.hidden);
    } else if (!launcher.hidden && event.key === "Escape") {
      event.preventDefault();
      toggleLauncher(false);
    } else if (event.altKey && event.key === "F6") {
      event.preventDefault();
      const other = [...stack].reverse().find(id => id !== active && !windows.get(id).hidden);
      if (other) activate(other);
    }
  });
  launcherItems.addEventListener("keydown", event => {
    const choices = Array.from(launcherItems.querySelectorAll("button"));
    const index = choices.indexOf(event.target);
    const next = {ArrowDown: (index + 1) % choices.length, ArrowUp: (index + choices.length - 1) % choices.length, Home: 0, End: choices.length - 1}[event.key];
    if (next === undefined) return;
    event.preventDefault();
    choices[next].focus();
  });
  showDesktop.addEventListener("click", () => {
    if (showSet) {
      const {ids, previous} = showSet;
      showSet = undefined;
      for (const id of ids) activate(id, false);
      if (previous) activate(previous);
      showDesktop.setAttribute("aria-pressed", "false");
      return;
    }
    const previous = active;
    const ids = stack.filter(id => !windows.get(id).hidden);
    for (const id of ids) conceal(windows.get(id), false);
    showSet = {ids, previous};
    showDesktop.setAttribute("aria-pressed", "true");
    showDesktop.focus();
  });
  new ResizeObserver(() => { for (const win of windows.values()) render(win); }).observe(stage);
  register("terminal", find("terminal-window"), find("terminal-task"), find("maximize-window"), find("minimize-window"), find("close-terminal-window"));
  activate("terminal", false);
  return {
    ensure: id => windows.get(id) ?? addApp(id),
    activate,
    async restore() {
      for (const id of Object.keys(apps)) {
        if (id === "terminal" || !saved[id]) continue;
        const win = addApp(id);
        if (saved[id].hidden) conceal(win, false);
        else await onLaunch(id, undefined, false, true);
      }
      if (saved.terminal?.hidden) conceal(windows.get("terminal"), false);
      const preferred = saved._active;
      const top = windows.has(preferred) && !windows.get(preferred).hidden ? preferred : topVisible();
      if (top) activate(top);
      else showDesktop.focus();
    },
    async prepareShutdown() {
      for (const id of stack.toReversed()) {
        if (id === "terminal" || id === "system") continue;
        const win = windows.get(id);
        await win.loading?.catch(() => {});
        await win.hooks?.dispose?.();
        win.hooks = undefined;
      }
    },
    isVisible: id => windows.has(id) && !windows.get(id).hidden,
    finishBoot: () => { booting = false; persist(); },
  };
}
