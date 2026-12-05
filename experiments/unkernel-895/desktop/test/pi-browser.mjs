import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

const app = dirname(dirname(fileURLToPath(import.meta.url)));
const url = process.env.TERMINAL_URL ?? "http://127.0.0.1:47672/";
const previewOrigin = new URL(url);
previewOrigin.hostname = "localhost";
const browser = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const evidence = join(app, "evidence", "pi-browser-" + new Date().toISOString().replace(/[:.]/g, "-"));
const profile = await mkdtemp(join(tmpdir(), "layerfs-pi-chrome-"));
const workspace = "pi-acceptance-" + Date.now().toString(36);
const native = process.env.PI_TEST_MODE === "native";
const receipt = {url, workspace, interface: native ? "RPC desktop panel" : "Linux PTY", browser: "", verdict: "FAIL", checks: [], chromeErrors: []};
const deadline = performance.now() + 116_000;
const piApp = '[data-testid="pi-app"]';
const piTerm = piApp + " .pi-pty";
const terminal = '[data-testid="terminal-pane"]:not([hidden])';
let socket;
let chrome;

async function until(label, predicate, limit = 7000) {
  const stop = Math.min(performance.now() + limit, deadline);
  while (performance.now() < stop) {
    const result = await predicate();
    if (result) return result;
    await wait(50);
  }
  throw new Error("Timed out waiting for " + label + ".");
}

let sequence = 0;
const pending = new Map();
function cdp(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome timed out for ${method}.`));
    }, 8000);
    pending.set(id, ({result, error}) => {
      clearTimeout(timer);
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
    socket.send(JSON.stringify({id, method, params}));
  });
}

async function evaluate(fn, ...args) {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const value = await cdp("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
  if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
  return value.result.value;
}

async function measure(name, task) {
  const start = performance.now();
  try {
    const details = await task();
    receipt.checks.push({name, status: "PASS", ms: Math.round(performance.now() - start), details});
    console.log("PASS", name);
  } catch (error) {
    receipt.checks.push({name, status: "FAIL", ms: Math.round(performance.now() - start), error: error.message});
    throw error;
  }
}

async function click(selector) {
  const point = await until(selector, () => evaluate(selector => {
    const node = [...document.querySelectorAll(selector)].find(item => !item.disabled && item.getClientRects().length);
    node?.scrollIntoView({block: "nearest", inline: "nearest"});
    if (!node || node.disabled) return null;
    const rect = node.getBoundingClientRect();
    const point = {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
    return node.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
  }, selector));
  await cdp("Input.dispatchMouseEvent", {type: "mousePressed", button: "left", clickCount: 1, ...point});
  await cdp("Input.dispatchMouseEvent", {type: "mouseReleased", button: "left", clickCount: 1, ...point});
}

async function enter(command, scope) {
  await until("PTY input focus", () => evaluate(scope => {
    const textbox = document.querySelector(scope + " .xterm-helper-textarea");
    return Boolean(textbox && textbox === document.activeElement);
  }, scope));
  await cdp("Input.insertText", {text: command});
  const data = {key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13};
  await cdp("Input.dispatchKeyEvent", {type: "keyDown", ...data, text: "\r", unmodifiedText: "\r"});
  await cdp("Input.dispatchKeyEvent", {type: "keyUp", ...data});
}

async function readTerminal(scope) {
  return evaluate(scope => document.querySelector(scope + " .xterm-rows")?.innerText ?? "", scope);
}

async function screenshot(name) {
  const {data} = await cdp("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
  await writeFile(join(evidence, name + ".png"), Buffer.from(data, "base64"));
}

const size = (width, height) => cdp("Emulation.setDeviceMetricsOverride", {
  width, height, deviceScaleFactor: 1, mobile: false,
});

try {
  await mkdir(evidence, {recursive: true});
  const log = await open(join(evidence, "chrome.stderr.log"), "w");
  try {
    chrome = spawn(browser, [
      "--headless=new", "--remote-debugging-port=0", "--no-default-browser-check", "--no-first-run",
      "--disable-extensions", `--user-data-dir=${profile}`, "about:blank",
    ], {stdio: ["ignore", log.fd, log.fd]});
  } finally {
    await log.close();
  }
  const port = await until("Chrome DevTools port", async () => {
    const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    return Number(text.split("\n")[0]) || false;
  }, 8000);
  const local = "http://127.0.0.1:" + port;
  receipt.browser = (await (await fetch(local + "/json/version")).json()).Browser;
  const pages = await (await fetch(local + "/json/list")).json();
  socket = new WebSocket(pages.find(page => page.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  socket.addEventListener("message", ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
    if (message.method === "Runtime.exceptionThrown") {
      const error = message.params.exceptionDetails;
      receipt.chromeErrors.push(error.exception?.description ?? error.text);
    }
  });

  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await size(1360, 900);
  await cdp("Page.navigate", {url});
  await measure("Fresh Chrome boots to interactive Bash", async () => {
    await until("LayerFS Bash", () => evaluate(() => document.body?.dataset.state === "ready"), 45_000);
    await enter("uname -m", terminal);
    assert.match(await until("guest ARM64", async () => {
      const output = await readTerminal(terminal);
      return output.includes("aarch64") && output;
    }), /aarch64/);
  });

  await measure("The launcher starts real Pi on its own LayerFS Workspace", async () => {
    await click('[data-open-app="pi"]');
    const initialWorkspace = await until("Pi launch form", () => evaluate(() => document.querySelector('.pi-form [name="workspace"]')?.value));
    assert.match(initialWorkspace, /-pi$/);
    await evaluate(value => {
      document.querySelector('.pi-form [name="workspace"]').value = value;
      const model = document.querySelector('.pi-form [name="model"]');
      model.value = "fixture";
      model.dispatchEvent(new Event("change", {bubbles: true}));
    }, workspace);
    if (native) await evaluate(() => { document.querySelector('.pi-form [name="interface"]').value = "native"; });
    await evaluate(nativeMode => {
      document.querySelector('[data-testid="pi-start"]').addEventListener("click", () => {
        const begin = performance.now();
        const pi = document.querySelector(".pi-app");
        const observer = new MutationObserver(() => {
          const ready = nativeMode ? pi.dataset.state === "running" : /v0\.74\.0/.test(pi.querySelector(".xterm-rows")?.textContent ?? "");
          if (ready) {
            window.piStartupMs = Math.round(performance.now() - begin);
            observer.disconnect();
          }
        });
        observer.observe(pi, {attributes: true, childList: true, characterData: true, subtree: true});
      }, {capture: true, once: true});
    }, native);
    await click('[data-testid="pi-start"]');
    await until("Pi process", async () => {
      const state = await evaluate(() => {
        const status = document.querySelector(".pi-status");
        return [status.parentNode.dataset.state, status.textContent];
      });
      if (state[0] === "error") throw new Error(state[1]);
      return state[0] === "running";
    }, 38_000);
    return {defaultWorkspace: initialWorkspace, selectedWorkspace: workspace};
  });

  await measure("Pi Workspace is real FUSE and can open in a second shell", async () => {
    await click('[data-testid="pi-open-workspace"]');
    await enter(`printf '%s\\n' '<h1>LayerFS fixture: waiting</h1><script>top.postMessage(document.querySelector("h1").textContent, "*")</script>' > pi-fixture.html; printf "grep -q 'LayerFS fixture: Pi passed' pi-fixture.html && echo PI_FIXTURE_TEST_OK\\n" > pi-fixture-test.sh; stat -f -c '%T' . | tr a-z A-Z; /opt/layerfs-pi-node22.22.3-pi0.74.0/bin/node -p "process.platform+' '+process.arch+' '+process.version"`, terminal);
    const output = await until("FUSE Workspace mount", async () => {
      const output = await readTerminal(terminal);
      return /(?:^|\n)FUSE[^\n]*/.test(output) && /(?:^|\n)linux arm64 v22\.22\.3/.test(output) && output;
    }, 10_000);
    return {filesystem: output.split("\n").find(line => /^FUSE/.test(line)), node: "linux arm64 v22.22.3"};
  });

  const preview = part => `[data-testid="browser-preview-${part}"]`;
  const rendered = expected => until("guest page contents", () => evaluate(expected => window.piPreviewMessages.find(event => event.value === expected), expected), 12_000);
  await measure("Preview serves the original fixture from the Pi Workspace", async () => {
    await evaluate((frameSelector, origin) => {
      window.piPreviewMessages = [];
      window.addEventListener("message", event => {
        const frame = document.querySelector(frameSelector);
        if (event.origin === origin && event.source?.parent === frame?.contentWindow && typeof event.data === "string") {
          window.piPreviewMessages.push({value: event.data, origin: event.origin});
        }
      });
    }, preview("frame"), previewOrigin.origin);
    await click('#desktop-shortcuts [data-open-app="browser"]');
    await click(preview("start"));
    await until("guest HTTP port", () => evaluate((input, button) => {
      const address = document.querySelector(input).value;
      return /^http:\/\/localhost:\d+\/$/.test(address) && !document.querySelector(button).disabled;
    }, preview("address"), preview("go")), 12_000);
    await evaluate(selector => {
      const address = document.querySelector(selector);
      address.value = new URL("/pi-fixture.html", address.value).href;
    }, preview("address"));
    await click(preview("go"));
    const previous = await rendered("LayerFS fixture: waiting");
    assert.equal(previous.origin, previewOrigin.origin);
    return previous;
  });

  async function promptPi(message) {
    if (!native) {
      const focused = await evaluate(scope => document.querySelector(scope + " .xterm-helper-textarea") === document.activeElement, piTerm);
      if (!focused) await click(piTerm + " .xterm-screen");
      return enter(message, piTerm);
    }
    await click("#desktop-pi-prompt");
    const focusState = () => evaluate(() => {
      const node = document.querySelector("#desktop-pi-prompt");
      const active = document.activeElement;
      return {pageFocused: document.hasFocus(), active: active?.id || active?.tagName, characters: node?.value.length};
    });
    const before = await focusState();
    await cdp("Input.insertText", {text: message});
    const after = await focusState();
    (receipt.nativeInput ??= []).push({before, after, expectedCharacters: message.length});
    assert.equal(after.characters, message.length, "Chrome did not deliver the prompt text");
    await click('[data-testid="pi-send"]');
  }

  const readPi = () => native
    ? evaluate(() => document.querySelector(".pi-transcript")?.innerText ?? "")
    : readTerminal(piTerm);

  if (native && process.env.PI_TEST_INTERRUPT === "1") {
    await measure("The Pi desktop interrupt cancels a live guest Bash tool", async () => {
      await click("#terminal-task");
      await enter("sed -i '1i sleep 30' pi-fixture-test.sh; printf 'pi-interrupt:%s\\n' armed", terminal);
      await until("Arm a long-running guest tool", async () => /(?:^|\n)pi-interrupt:armed/.test(await readTerminal(terminal)));
      await click('[data-app-task="pi"]');
      await promptPi("Update the LayerFS desktop fixture and run its test.");
      await until("The agent started the guest Bash tool", async () => /bash\s+Running/.test(await readPi()));
      const started = performance.now();
      await click('[data-testid="pi-interrupt"]');
      await until("The interrupted agent accepts prompts again", () => evaluate(() =>
        !document.querySelector('[data-testid="pi-send"]').disabled
      ), 8000);
      const elapsedMs = Math.round(performance.now() - started);
      assert.ok(elapsedMs < 8000);
      assert.doesNotMatch(await readPi(), /PI_FIXTURE_TEST_OK/);
      await click("#terminal-task");
      await enter("sed -i 's/LayerFS fixture: Pi passed/LayerFS fixture: waiting/' pi-fixture.html; sed -i '1d' pi-fixture-test.sh; printf 'pi-interrupt:%s\\n' reset", terminal);
      await until("Reset fixture after interruption", async () => /(?:^|\n)pi-interrupt:reset/.test(await readTerminal(terminal)));
      return {returnToPromptMs: elapsedMs};
    });
  }

  await measure("The offline model triggers actual Pi edit and Bash tools", async () => {
    await click('[data-app-task="pi"]');
    await until("Pi prompt", async () => {
      if (native) return evaluate(() => !document.querySelector("#desktop-pi-prompt")?.disabled);
      const output = await readPi();
      return /v0\.74\.0|fixture-provider\.mjs/i.test(output) && output;
    }, 40_000);
    receipt.piStartupMs = await evaluate(() => window.piStartupMs);
    await promptPi("What is the weather?");
    await until("Unsupported fixture prompt response", async () => (await readPi()).includes("Fixture model accepts this prompt"), 12_000);
    await promptPi("Update the LayerFS desktop fixture and run its test.");
    const result = await until("Pi tool proof", async () => {
      const output = await readPi();
      return output.includes("Fixture verified") && output.includes("PI_FIXTURE_TEST_OK") && output;
    }, 40_000);
    await writeFile(join(evidence, native ? "pi-rpc.txt" : "pi-tui.txt"), result);
    await screenshot("pi-desktop");
  });

  await measure("Pi fits the narrow Chrome viewport", async () => {
    await size(390, 780);
    const geometry = await until("Pi narrow viewport", () => evaluate(() => {
      const win = document.querySelector('[data-app-window="pi"]');
      const rect = win?.getBoundingClientRect();
      if (!rect?.height || innerWidth !== 390 || rect.width > 390) return null;
      return {width: innerWidth, left: rect.left, right: rect.right, bottom: rect.bottom};
    }));
    assert.ok(geometry.left >= 0 && geometry.right <= geometry.width);
    await wait(300);
    await screenshot("pi-narrow");
    await size(1360, 900);
    return geometry;
  });

  await measure("The independent Bash PTY sees and tests Pi's exact edits", async () => {
    await click("#terminal-task");
    await enter("cat pi-fixture.html; bash pi-fixture-test.sh", terminal);
    const result = await until("Shared Workspace edits", async () => {
      const output = await readTerminal(terminal);
      return /(?:^|\n)<h1>LayerFS fixture: Pi passed<\/h1>/.test(output) && /(?:^|\n)PI_FIXTURE_TEST_OK/.test(output) && output;
    }, 10_000);
    await writeFile(join(evidence, "independent-pty.txt"), result);
  });

  await measure("The running guest server reloads Pi’s actual edit in Preview", async () => {
    await click('[data-app-task="browser"]');
    await click(preview("reload"));
    const result = await rendered("LayerFS fixture: Pi passed");
    assert.equal(result.origin, previewOrigin.origin);
    await screenshot("pi-edit-preview");
    await click(preview("stop"));
    return result;
  });

  await measure("Pi can stop while its Workspace is still open in Bash", async () => {
    await click('[data-app-task="pi"]');
    await click('[data-testid="pi-stop"]');
    await until("Pi stopped", () => evaluate(() => document.querySelector(".pi-app")?.dataset.state === "closed"));
    await click("#terminal-task");
    await enter("bash pi-fixture-test.sh && printf '%s\\n' PI_DRAFT_RETAINED", terminal);
    await until("Retained Pi draft", async () => /(?:^|\n)PI_DRAFT_RETAINED/.test(await readTerminal(terminal)));
  });
  receipt.verdict = "PASS";
} catch (error) {
  receipt.error = error.message;
  if (socket?.readyState === WebSocket.OPEN) {
    await screenshot("failure").catch(() => {});
    receipt.piTerminal = await readTerminal(piTerm).catch(() => "");
    receipt.terminal = await readTerminal(terminal).catch(() => "");
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  socket?.close();
  if (chrome?.exitCode === null) {
    chrome.kill("SIGTERM");
    await Promise.race([once(chrome, "exit"), wait(3000)]);
  }
  await rm(profile, {recursive: true, force: true, maxRetries: 2});
  await writeFile(join(evidence, "report.json"), JSON.stringify(receipt, null, 2));
  console.log(evidence);
}
