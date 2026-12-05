import { spawn } from "node:child_process";
import { open, mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const chromeBin = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const url = new URL(process.env.TERMINAL_URL ?? "http://127.0.0.1:47672/");

export async function chromeCheck(name, main) {
  const timestamp = new Date().toISOString().replaceAll(/[^0-9TZ]/g, "-");
  const evidence = join(project, "evidence", `${name}-browser-${timestamp}`);
  await mkdir(evidence, {recursive: true});
  const profile = process.env.BROWSER_TEST_PROFILE ?? await mkdtemp(join(tmpdir(), "layerfs-browser-check-"));
  if (process.env.BROWSER_TEST_PROFILE) await rm(join(profile, "DevToolsActivePort"), {force: true});
  const log = await open(join(evidence, "chrome.stderr.log"), "w");
  const chrome = spawn(chromeBin, [
    "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", "about:blank",
  ], {stdio: ["ignore", log.fd, log.fd]});
  const run = {
    url: url.href, started: new Date().toISOString(), checks: [],
    requests: [], errors: [], failedResponses: [],
  };
  let socket;
  let page;
  let phase = "Chrome startup";
  const deadline = performance.now() + 116_000;

  async function waitFor(label, predicate, timeout = 12_000) {
    const end = Math.min(deadline, performance.now() + timeout);
    do {
      const result = await predicate();
      if (result) return result;
      await sleep(80);
    } while (performance.now() < end);
    throw new Error(`Timed out waiting for ${label}`);
  }

  try {
    const port = await waitFor("DevTools endpoint", async () => {
      if (chrome.exitCode !== null) throw new Error(`Chrome exited ${chrome.exitCode}`);
      return readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    });
    const [portNum, path] = port.trim().split("\n");
    socket = new WebSocket(`ws://127.0.0.1:${portNum}${path}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Chrome CDP websocket timed out")), 5000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, {once: true});
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Chrome CDP websocket failed")); }, {once: true});
    });

    const waiting = new Map();
    let sequence = 0;
    function send(method, params = {}, sessionId) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`CDP response timed out for ${method}`));
        }, 9000);
        waiting.set(id, {resolve, reject, timer, method});
        socket.send(JSON.stringify({id, method, params, sessionId}));
      });
    }
    socket.addEventListener("message", ({data}) => {
      const event = JSON.parse(data);
      if (event.id) {
        const entry = waiting.get(event.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        waiting.delete(event.id);
        if (event.error) entry.reject(new Error(`${entry.method}: ${event.error.message}`));
        else entry.resolve(event.result);
      } else if (event.sessionId === page) {
        if (event.method === "Network.requestWillBeSent") run.requests.push(event.params.request.url);
        if (event.method === "Network.responseReceived" && event.params.response.status >= 400) {
          const {url, status} = event.params.response;
          run.failedResponses.push({url, status});
        }
        if (event.method === "Network.loadingFailed" && !event.params.canceled) run.errors.push(event.params.errorText);
        if (event.method === "Runtime.exceptionThrown") run.errors.push(event.params.exceptionDetails.exception?.description);
        if (event.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(event.params.type)) {
          run.errors.push(event.params.args.map(arg => arg.value ?? arg.description).join(" "));
        }
      }
    });
    run.chrome = await send("Browser.getVersion");
    const {targetInfos} = await send("Target.getTargets");
    const target = targetInfos.find(item => item.type === "page" && item.url === "about:blank");
    ({sessionId: page} = await send("Target.attachToTarget", {targetId: target.targetId, flatten: true}));
    const call = (method, params) => send(method, params, page);

    async function evaluate(fn, ...args) {
      const result = await call("Runtime.evaluate", {
        expression: `(${fn.toString()})(...${JSON.stringify(args)})`,
        awaitPromise: true, returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      }
      return result.result.value;
    }

    async function click(selector) {
      const position = await waitFor("visible control " + selector, () => evaluate(selector => {
        const element = document.querySelector(selector);
        if (!element || element.disabled || !element.getClientRects().length) return null;
        const rect = element.getBoundingClientRect();
        return {x: rect.x + rect.width * .5, y: rect.y + rect.height * .5};
      }, selector), 7000);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await call("Input.dispatchMouseEvent", {type, ...position, button: "left", clickCount: 1});
      }
    }

    async function key(name, code, keyCode, modifiers = 0, text) {
      const values = {key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers};
      await call("Input.dispatchKeyEvent", {type: "keyDown", ...values, text});
      await call("Input.dispatchKeyEvent", {type: "keyUp", ...values});
    }

    const enter = () => key("Enter", "Enter", 13, 0, "\r");
    const terminal = '[data-testid="terminal-pane"]:not([hidden])';
    async function command(text) {
      await evaluate(selector => document.querySelector(selector + " .xterm-helper-textarea")?.focus(), terminal);
      await call("Input.insertText", {text});
      await enter();
    }

    const termText = () => evaluate(selector => {
      const rows = document.querySelectorAll(selector + " .xterm-rows > div");
      return Array.from(rows, row => row.textContent).join("\n");
    }, terminal);
    const setWidth = (width, height) => call("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });

    async function screenshot(file) {
      const {data} = await call("Page.captureScreenshot", {format: "png", fromSurface: true});
      await writeFile(join(evidence, file), Buffer.from(data, "base64"));
      return file;
    }

    async function check(name, fn) {
      phase = name;
      const start = performance.now();
      try {
        const detail = await fn();
        run.checks.push({name, result: "PASS", elapsedMs: Math.round(performance.now() - start), detail});
        console.log("PASS " + name);
      } catch (error) {
        run.checks.push({name, result: "FAIL", elapsedMs: Math.round(performance.now() - start), error: error.message});
        throw error;
      }
    }

    await call("Page.enable");
    await call("Network.enable");
    await call("Runtime.enable");
    await setWidth(1440, 900);
    const start = performance.now();
    await call("Page.navigate", {url: url.href});
    await waitFor("interactive Bash on the default Workspace", () => evaluate(() =>
      document.body.dataset.state === "ready" && Boolean(document.querySelector('.tab-shell[data-status="ready"]'))), 30_000);
    run.bootToPromptMs = Math.round(performance.now() - start);
    await waitFor("saved desktop windows finish restoring", () => evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("layerfs-desktop-v1:home:layout") ?? "{}");
      return Object.keys(saved).filter(id => !id.startsWith("_") && id !== "terminal" && !saved[id].hidden).every(id => {
        const item = document.querySelector(`[data-app-window="${id}"]`);
        return item && !item.querySelector(".desktop-app-error");
      });
    }), 8000);
    await main({run, waitFor, evaluate, click, key, enter, command, termText, setWidth, screenshot, check, send, call});
    run.ok = true;
  } catch (error) {
    run.ok = false;
    run.failedAt = phase;
    run.message = error.message;
    console.error(phase, error);
    process.exitCode = 1;
    await Promise.race([new Promise(resolve => {
      if (!socket || !page || socket.readyState !== 1) return resolve();
      const id = 2 ** 31 - 1;
      socket.addEventListener("message", async ({data}) => {
        const response = JSON.parse(data);
        if (response.id !== id) return;
        if (response.result) await writeFile(join(evidence, "failure.png"), Buffer.from(response.result.data, "base64"));
        resolve();
      });
      socket.send(JSON.stringify({id, method: "Page.captureScreenshot", sessionId: page}));
    }), sleep(2000)]);
  } finally {
    run.ended = new Date().toISOString();
    await writeFile(join(evidence, "result.json"), JSON.stringify(run, null, 2) + "\n");
    console.log(join(evidence, "result.json"));
    socket?.close();
    chrome.kill();
    await Promise.race([new Promise(resolve => chrome.once("close", resolve)), sleep(1500)]);
    await log.close();
    if (!process.env.BROWSER_TEST_PROFILE) await rm(profile, {force: true, recursive: true});
  }
}
