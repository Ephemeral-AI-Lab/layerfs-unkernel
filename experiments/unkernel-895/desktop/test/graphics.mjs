import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { loadavg } from "node:os";
import { chromeCheck } from "./preview-chrome.mjs";

const app = process.env.BROWSER_GRAPHICS_APP ?? "firefox";
const stage = process.env.BROWSER_GRAPHICS_STAGE ?? "app";
assert.ok(["firefox", "editor", "glimmer"].includes(app), "Choose firefox, editor, or glimmer.");
const shortcut = app => `#desktop-shortcuts [data-open-app="${app}"]`;
const task = app => `[data-app-task="${app}"]`;
const test = id => `[data-testid="browser-graphics-${id}"]`;
const exec = promisify(execFile);

await chromeCheck(app, async ({run, waitFor, evaluate, click, command, key, enter, termText, check, setWidth, screenshot, send, call}) => {
  async function activateTerminal() {
    const active = () => evaluate(() => {
      const terminal = document.querySelector("#terminal-window");
      return terminal.dataset.active === "true" && Boolean(terminal.getClientRects().length);
    });
    if (!await active()) await click("#terminal-task");
    await waitFor("Terminal active and visible", active);
  }

  async function terminalResponse(tag) {
    await activateTerminal();
    const start = performance.now();
    await command(`printf 'terminal:%s\\n' ${tag}`);
    await waitFor("visible " + tag, async () => (await termText()).includes("terminal:" + tag));
    return Math.round(performance.now() - start);
  }

  async function terminalSamples(label) {
    const samplesMs = [];
    for (let index = 0; index < 3; index++) samplesMs.push(await terminalResponse(label + "-" + index));
    return {samplesMs, medianMs: samplesMs.toSorted((left, right) => left - right)[1]};
  }

  async function metrics() {
    const {processInfo} = await send("SystemInfo.getProcessInfo");
    const renderers = [];
    for (const {id, type} of processInfo) {
      if (type !== "renderer") continue;
      const {stdout} = await exec("/bin/ps", ["-o", "rss=", "-p", String(id)]).catch(() => ({stdout: "0"}));
      renderers.push({pid: id, rssKiB: Number(stdout.trim())});
    }
    await click(shortcut("system"));
    const guest = await waitFor("System measurements", () => evaluate(() => {
      const get = id => document.querySelector(`[data-testid="system-metric-${id}"]`)?.textContent;
      const data = {guestMeasured: get("memory"), configured: get("allocated"), layerfsLinear: get("layerfs"), cpu: get("cpu")};
      return data.guestMeasured && !data.guestMeasured.includes("Reading") && data;
    }));
    return {hostLoad1m: loadavg()[0], renderers, rendererRssKiB: renderers.reduce((sum, row) => sum + row.rssKiB, 0), ...guest};
  }

  await check("boot and initial Bash activity without graphical assets", async () => {
    const terminalResponse = await terminalSamples("graphics-closed");
    const readings = await metrics();
    assert.equal(run.requests.some(url => url.includes("/wland/")), false);
    return {terminalResponse, ...readings};
  });

  run.graphicsProgress = [];
  let lastStatus = "";
  if (stage === "install") {
    await check(`${app} installs the pinned Debian package through Browser`, async () => {
      await click(shortcut("browser"));
      await click('[data-testid="browser-graphics-tab"]');
      await click(test(app));
      await waitFor("successful Debian package install and Wayland startup", async () => {
        const status = await evaluate(selector => document.querySelector(selector)?.textContent, test("status"));
        if (status !== lastStatus) {
          run.graphicsProgress.push(status);
          lastStatus = status;
        }
        if (/could not|error/i.test(status)) throw new Error(status);
        return /Opening .* in Wayland|running in Wayland/.test(status);
      }, 107_000);
      return {status: lastStatus, screenshot: await screenshot(app + "-installed.png")};
    });
    return;
  }
  await check(`${app} launches from Browser and presents real guest ${app === "glimmer" ? "framebuffer" : "Wayland"} pixels`, async () => {
    if (app === "editor") {
      await activateTerminal();
      await command("truncate -s 0 editor-chrome.txt; printf 'editor:%s\\n' fixture");
      await waitFor("LayerFS editor fixture", async () => (await termText()).includes("editor:fixture"));
    }
    await click(shortcut("browser"));
    if (app === "firefox") {
      await click('[data-testid="browser-preview-start"]');
      await waitFor("real HTTP server before Firefox launch", () => evaluate(() =>
        document.querySelector('[data-testid="browser-preview-status"]')?.textContent.includes("HTTP 200")));
    }
    await click('[data-testid="browser-graphics-tab"]');
    assert.equal(run.requests.some(url => url.includes("/wland/")), false);
    if (app === "editor") {
      await waitFor("Mousepad Workspace file control", () => evaluate(selector => Boolean(document.querySelector(selector)), test("editor-path")));
      await evaluate(selector => { document.querySelector(selector).value = "editor-chrome.txt"; }, test("editor-path"));
    }
    await click(test(app));
    const start = performance.now();
    const selector = app === "glimmer" ? '[data-testid="browser-glimmer-canvas"]' : '[data-testid="browser-wayland-stage"]';
    try {
      await waitFor(app + " painted output", async () => {
        const state = await evaluate((status, surface) => {
          const label = document.querySelector(status);
          const view = document.querySelector(surface);
          return {status: label?.textContent, failure: label?.dataset.error === "true", frames: Number(view?.dataset.frames ?? 0)};
        }, test("status"), selector);
        if (lastStatus !== state.status) run.graphicsProgress.push(state.status);
        lastStatus = state.status;
        if (state.failure) throw new Error(state.status);
        return state.frames > 0 && /running/.test(state.status);
      }, 100_000);
    } catch (error) {
      throw new Error(`${error.message}. Last guest status: ${lastStatus}`);
    }
    const launchMs = Math.round(performance.now() - start);
    if (app === "firefox") {
      await waitFor("Firefox displays the HTTP-served Workspace page", () => evaluate(selector =>
        document.querySelector(selector)?.dataset.windowTitle?.includes("Workspace Preview"), selector), 60_000);
    }
    if (app !== "glimmer") assert.equal(run.requests.some(url => url.includes("/wland/wland.wasm")), true);
    const desktop = await screenshot(app + "-desktop.png");
    return {launchMs, status: lastStatus, desktop};
  });

  if (app === "glimmer") {
    await check("guest framebuffer receives keyboard input and the guest emits PCM samples", async () => {
      const canvas = '[data-testid="browser-glimmer-canvas"]';
      await click(canvas);
      await key(" ", "Space", 32, 0, " ");
      await key("ArrowLeft", "ArrowLeft", 37);
      const audio = await waitFor("Glimmer PCM samples scheduled in Web Audio", () => evaluate(selector => {
        const {pcmFrames, audioFrames} = document.querySelector(selector).dataset;
        return Number(audioFrames) > 0 && {guestPcmFrames: Number(pcmFrames), webAudioScheduledFrames: Number(audioFrames)};
      }, canvas), 10_000);
      return {...audio, screenshot: await screenshot("glimmer-software.png")};
    });
  }

  if (app === "editor" && process.env.BROWSER_GRAPHICS_TRACE === "1") {
    await check("trace Mousepad keyboard from Chrome to its actual Wayland client", async () => {
      const stage = '[data-testid="browser-wayland-stage"]';
      await activateTerminal();
      await command("truncate -s 0 editor-trace.txt; env WAYLAND_DEBUG=client WAYLAND_DISPLAY=/run/user/1000/wayland-0 XDG_RUNTIME_DIR=/run/user/0 dbus-run-session -- mousepad --disable-server -- editor-trace.txt >/tmp/layerfs-mousepad-trace.log 2>&1 & printf 'debug:%s\\n' launched");
      await waitFor("debug Mousepad process requested", async () => (await termText()).includes("debug:launched"));
      await click(task("browser"));
      await waitFor("debug Mousepad toplevel", () => evaluate(selector =>
        document.querySelector(selector)?.querySelectorAll(".wland-window").length > 1, stage));
      await evaluate(selector => document.querySelector(selector).focus(), stage);
      await enter();
      await waitFor("debug GTK focus", () => evaluate(() => document.activeElement?.isContentEditable));
      const point = await evaluate(selector => {
        const rect = Array.from(document.querySelector(selector).querySelectorAll(".wland-window")).at(-1).getBoundingClientRect();
        return {x: rect.x + 37, y: rect.y + 145};
      }, stage);
      await call("Input.dispatchMouseEvent", {...point, type: "mouseMoved"});
      await call("Input.dispatchMouseEvent", {...point, type: "mousePressed", button: "left", clickCount: 1});
      await call("Input.dispatchMouseEvent", {...point, type: "mouseReleased", button: "left", clickCount: 1});
      for (const character of "debug") await key(character, "Key" + character.toUpperCase(), character.toUpperCase().charCodeAt(0), 0, character);
      await enter();
      await screenshot("mousepad-key-trace.png");
      await activateTerminal();
      await command("wc -c /tmp/layerfs-mousepad-trace.log; head -n 3 /tmp/layerfs-mousepad-trace.log; grep -E 'wl_(keyboard|seat|pointer)[@#][0-9]+' /tmp/layerfs-mousepad-trace.log | tail -n 12; printf 'trace:%s\\n' complete");
      await waitFor("Wayland client protocol lines", async () => (await termText()).includes("trace:complete"));
      return {trace: await termText(), screenshot: await screenshot("mousepad-trace-terminal.png")};
    });
    return;
  }

  if (app === "editor") {
    await check("Mousepad keyboard edit and native Save write exact bytes to LayerFS", async () => {
      const stage = '[data-testid="browser-wayland-stage"]';
      await waitFor("Mousepad opened the selected LayerFS file", () => evaluate(selector =>
        document.querySelector(selector)?.dataset.windowTitle?.includes("editor-chrome.txt"), stage));
      await evaluate(selector => document.querySelector(selector).focus(), stage);
      await enter();
      const sink = await waitFor("Wayland keyboard sink takes focus", () => evaluate(selector => {
        const active = document.activeElement;
        return document.querySelector(selector).contains(active) && active.isContentEditable &&
          {tag: active.tagName, editable: active.isContentEditable};
      }, stage), 5000);
      const clickPoint = await evaluate(selector => {
        const target = document.querySelector(selector + " .wland-window");
        const rect = target.getBoundingClientRect();
        const x = rect.left + 35;
        const y = rect.top + 145;
        const hit = document.elementFromPoint(x, y);
        window.mousepadKeys = [];
        document.addEventListener("keydown", event => {
          window.mousepadKeys.push({code: event.code, editable: event.target.isContentEditable});
        }, {capture: true});
        return {x, y, hit: hit?.outerHTML.slice(0, 100)};
      }, stage);
      const {x, y} = clickPoint;
      await call("Input.dispatchMouseEvent", {type: "mouseMoved", x, y});
      await call("Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", clickCount: 1});
      await call("Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button: "left", clickCount: 1});
      run.mousepadKeyboard = {sink, clickPoint};
      const previousFrame = await evaluate(selector => Number(document.querySelector(selector).dataset.frames), stage);
      for (const character of "layerfssave") {
        await key(character, "Key" + character.toUpperCase(), character.toUpperCase().charCodeAt(0), 0, character);
        await new Promise(resolve => setTimeout(resolve, 90));
      }
      await enter();
      run.mousepadKeyboard.events = await evaluate(() => window.mousepadKeys);
      await waitFor("Mousepad paints after the guest keystrokes", () => evaluate((selector, previous) =>
        Number(document.querySelector(selector).dataset.frames) > previous, stage, previousFrame));
      run.mousepadKeyboard.editedTitle = await waitFor("Mousepad marks the actual document dirty", () => evaluate(selector => {
        const title = document.querySelector(selector).dataset.windowTitle;
        return title.includes("*") && title;
      }, stage), 10000);
      const control = {key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17};
      await call("Input.dispatchKeyEvent", {...control, type: "keyDown", modifiers: 2});
      await key("s", "KeyS", 83, 2);
      await call("Input.dispatchKeyEvent", {...control, type: "keyUp", modifiers: 0});
      await waitFor("Mousepad clears its edited title on save", () => evaluate(selector =>
        !document.querySelector(selector).dataset.windowTitle?.includes("*"), stage));
      const preview = await screenshot("mousepad-edit.png");
      await activateTerminal();
      await command("cat editor-chrome.txt; if cmp -s editor-chrome.txt <(printf '%s\\n' layerfssave); then printf 'editor:%s\\n' byte-exact; fi");
      await waitFor("Bash reads the exact saved filename/bytes", async () =>
        (await termText()).includes("editor:byte-exact"));
      return {file: "editor-chrome.txt", bytes: 12, sink, preview};
    });
  }

  await check("Terminal input and metrics with guest app running", async () => {
    const terminalResponse = await terminalSamples("graphics-open");
    const process = app === "firefox" ? "firefox-esr" : app === "editor" ? "mousepad" : "glimmer";
    await command(`pgrep -a -f '^([^ ]*/)?${process}( |$)' && printf 'process:%s\\n' alive`);
    await waitFor("live Linux app process", async () => (await termText()).includes("process:alive"));
    return {terminalResponse, appProcess: process, ...await metrics()};
  });

  await check("guest app remains visible at a narrow viewport", async () => {
    await click(task("browser"));
    const wide = await evaluate(() => document.querySelector(".guest-wayland-stage .wland-window")?.getBoundingClientRect().width);
    await setWidth(390, 844);
    assert.equal(await evaluate(() => document.documentElement.scrollWidth), 390);
    if (app !== "glimmer") {
      const fitted = await waitFor("native Wayland resize or visible keyboard-accessible pan controls", () => evaluate(previous => {
        const stage = document.querySelector('[data-testid="browser-wayland-stage"]');
        const window = stage?.querySelector(".wland-window");
        const width = Math.round(window?.getBoundingClientRect().width ?? 0);
        const pan = document.querySelector('[data-testid="browser-graphics-pan-right"]');
        return width > 0 && (width < previous || previous <= stage.clientWidth) &&
          (width <= stage.clientWidth + 1 || pan?.getClientRects().length) &&
          {guestWidth: width, surfaceWidth: stage.clientWidth, panning: width > stage.clientWidth + 1};
      }, wide), 12_000);
      const screenshotFile = await screenshot(app + "-narrow.png");
      if (!fitted.panning) return {...fitted, screenshot: screenshotFile};
      await click(test("pan-right"));
      const right = await waitFor("guest view actually pans right", () => evaluate(() =>
        document.querySelector('[data-testid="browser-wayland-stage"]').scrollLeft));
      const rightSide = await screenshot(app + "-narrow-right.png");
      await click(test("pan-left"));
      await waitFor("guest view actually pans left", () => evaluate(() =>
        document.querySelector('[data-testid="browser-wayland-stage"]').scrollLeft === 0));
      return {...fitted, scrollLeftAfterPan: right, screenshot: screenshotFile, rightSide};
    }
    return screenshot(app + "-narrow.png");
  });

  await check("guest app closes and terminal returns focus", async () => {
    await click(test("stop"));
    await waitFor("guest app shutdown", () => evaluate(selector => document.querySelector(selector).textContent.includes("closed"), test("status")));
    return {terminalMs: await terminalResponse("graphics-stopped")};
  });
});
