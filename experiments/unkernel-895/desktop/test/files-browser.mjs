import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const url = process.env.TERMINAL_URL ?? "http://127.0.0.1:47672/";
const chromeBin = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const branch = process.env.FILES_PUBLISH_BRANCH;
if (branch && branch !== "desktop-qualification") {
  throw new Error("Files acceptance can publish only on the dedicated desktop-qualification fixture Branch.");
}
const label = Date.now().toString(36);
const directory = `files-${label}`;
const firstWorkspace = `${directory}-a`;
const secondWorkspace = `${directory}-b`;
const binaryName = "bytes ᚠ.bin";
const evidence = join(root, "evidence", "files-chrome-" + new Date().toISOString().replace(/[:.]/g, "-"));
const profile = await mkdtemp(join(tmpdir(), "layerfs-files-chrome-"));
const downloads = join(profile, "Downloads");
const fixtureInput = join(profile, binaryName);
const fixtureBytes = new Uint8Array(131_319);
for (let i = 0; i < fixtureBytes.length; i++) fixtureBytes[i] = (i * 233 + (i >> 10) * 43) & 255;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const expectedHash = digest(fixtureBytes);
const run = {
  verdict: "FAIL", url, browser: null, branch, directory, firstWorkspace, secondWorkspace,
  startedAt: new Date().toISOString(), checks: [], browserErrors: [],
};
const deadline = performance.now() + 116_000;
const terminalInput = '[data-testid="terminal-pane"]:not([hidden]) .xterm-helper-textarea';
const terminalRows = '[data-testid="terminal-pane"]:not([hidden]) .xterm-rows';
let chrome, chromeLog, socket;

async function until(label, predicate, limit = 8000) {
  const stop = Math.min(deadline, performance.now() + limit);
  while (performance.now() < stop) {
    const result = await predicate();
    if (result) return result;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const pending = new Map();
let sequence = 0;
function cdp(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome timed out for ${method}.`));
    }, 8500);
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
  const result = await cdp("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function check(name, task) {
  const start = performance.now();
  try {
    const details = await task();
    run.checks.push({name, status: "PASS", ms: Math.round(performance.now() - start), details});
    console.log("PASS", name);
  } catch (error) {
    run.checks.push({name, status: "FAIL", ms: Math.round(performance.now() - start), error: error.message});
    throw error;
  }
}

async function click(selector, label = "") {
  const point = await until(`${selector} ${label}`, () => evaluate((selector, label) => {
    for (const node of document.querySelectorAll(selector)) {
      if (node.disabled || !node.getClientRects().length || !node.textContent.includes(label)) continue;
      node.scrollIntoView({block: "nearest", inline: "nearest"});
      const rect = node.getBoundingClientRect();
      const point = {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
      if (node.contains(document.elementFromPoint(point.x, point.y))) return point;
    }
    return null;
  }, selector, label));
  await cdp("Input.dispatchMouseEvent", {type: "mousePressed", button: "left", clickCount: 1, ...point});
  await cdp("Input.dispatchMouseEvent", {type: "mouseReleased", button: "left", clickCount: 1, ...point});
}

function rendered(selector) {
  return evaluate(selector => document.querySelector(selector)?.innerText ?? "", selector);
}

function waitText(selector, value, limit) {
  return until(`text ${value} in ${selector}`, async () => {
    const text = await rendered(selector);
    return text.includes(value) && text;
  }, limit);
}

async function key(keyName, code, keyCode, text) {
  const data = {key: keyName, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode};
  await cdp("Input.dispatchKeyEvent", {type: "keyDown", ...data, ...(text ? {text, unmodifiedText: text} : {})});
  await cdp("Input.dispatchKeyEvent", {type: "keyUp", ...data});
}

async function command(line) {
  await until("interactive Terminal focus", () => evaluate(selector => (
    document.querySelector(selector) === document.activeElement), terminalInput));
  await cdp("Input.insertText", {text: line});
  await key("Enter", "Enter", 13, "\r");
}

async function field(selector, value, eventName = "input") {
  const changed = await evaluate((selector, value, eventName) => {
    const node = document.querySelector(selector);
    if (!node) return false;
    node.value = value;
    node.dispatchEvent(new Event(eventName, {bubbles: true}));
    return node.value === value;
  }, selector, value, eventName);
  assert.equal(changed, true, `Could not enter ${JSON.stringify(value)} into ${selector}`);
}

async function normalLauncher(app) {
  await click("#start-button");
  await click(`#launcher-items [data-open-app="${app}"], #launcher-items [data-app="${app}"]`);
}

async function makeTerminal(workspace) {
  await normalLauncher("terminal");
  await click('[data-testid="new-terminal"]');
  await field("#new-project", "terminal-notes", "change");
  await field("#new-branch", branch ?? "work", "change");
  await field("#new-workspace", workspace);
  await click('[data-testid="open-terminal"]');
  await until(`Terminal ${workspace}`, () => evaluate(workspace => {
    const tab = document.querySelector('[data-testid="terminal-tab"][aria-selected="true"]');
    return tab?.textContent.includes(workspace) && tab.closest("[data-status]")?.dataset.status === "ready";
  }, workspace), 12_000);
}

async function selectTerminal(workspace) {
  await normalLauncher("terminal");
  await click('[data-testid="terminal-tab"]', workspace);
}

async function capture(name) {
  const {data} = await cdp("Page.captureScreenshot", {format: "png", captureBeyondViewport: false});
  await writeFile(join(evidence, name + ".png"), Buffer.from(data, "base64"));
}

const viewport = (width, height, isMobile = false) => cdp("Emulation.setDeviceMetricsOverride", {
  width, height, deviceScaleFactor: 1, mobile: isMobile,
});
const target = name => `[data-testid="${name}"]`;
const fileRow = name => `${target("files-rows")} tr[data-name=${JSON.stringify(name)}] button`;
const listed = name => waitText(target("files-rows"), name);
const filesStatus = value => waitText(target("files-status"), value, 12_000);
const transferRow = (name, direction, state) => `${target("files-transfer-list")} [data-name=${JSON.stringify(name)}][data-direction="${direction}"][data-state="${state}"]`;

async function attachInput(path) {
  const {root} = await cdp("DOM.getDocument");
  const {nodeId} = await cdp("DOM.querySelector", {nodeId: root.nodeId, selector: target("files-upload-input")});
  assert.ok(nodeId, "Chrome file input is available");
  await cdp("DOM.setFileInputFiles", {nodeId, files: [path]});
}

async function changes() {
  await click("#files-changes-tab");
  await waitText(target("files-review-state"), "Workspace changes", 12_000);
}

async function compare(path) {
  await field("#files-diff-path", path);
  await click(target("files-diff"));
}

async function commit(message, expected) {
  await click(target("files-review-commit"));
  await field("#files-commit-message", message);
  await click(target("files-confirm-commit"));
  return filesStatus(expected);
}

try {
  await mkdir(evidence, {recursive: true});
  await mkdir(downloads);
  await writeFile(fixtureInput, fixtureBytes);
  chromeLog = await open(join(evidence, "chrome.log"), "w");
  chrome = spawn(chromeBin, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--window-size=1420,920", "about:blank",
  ], {stdio: ["ignore", chromeLog.fd, chromeLog.fd]});
  const ended = once(chrome, "exit");
  ended.catch(() => {});
  const port = await until("Chrome debugging socket", async () => {
    const result = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    return result.split("\n")[0] || null;
  });
  const chromeHttp = "http://127.0.0.1:" + port;
  const info = await (await fetch(chromeHttp + "/json/version")).json();
  run.browser = info.Browser;
  const pages = await (await fetch(chromeHttp + "/json/list")).json();
  socket = new WebSocket(pages.find(item => item.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
  let downloadProgress;
  socket.addEventListener("message", ({data}) => {
    const message = JSON.parse(data);
    if (pending.has(message.id)) {
      const receive = pending.get(message.id);
      pending.delete(message.id);
      receive(message);
    } else if (message.method === "Runtime.exceptionThrown") {
      run.browserErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    } else if (message.method === "Browser.downloadProgress") {
      downloadProgress = message.params;
    }
  });
  await Promise.all([
    cdp("Runtime.enable"), cdp("Page.enable"), cdp("DOM.enable"), viewport(1420, 920),
    cdp("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: downloads, eventsEnabled: true}),
  ]);
  await cdp("Page.navigate", {url});
  await check("Default Terminal and Files open through the desktop Start menu", async () => {
    await until("desktop Bash ready", () => evaluate(() => document.body.dataset.state === "ready"), 50_000);
    await normalLauncher("files");
    await listed("README.md");
    return rendered(target("files-workspace"));
  });

  await check("Files shows real Workspace directory contents and navigates a folder", async () => {
    await makeTerminal(firstWorkspace);
    await command(`mkdir -p '${directory}'; printf 'initial workspace line\\n' > '${directory}/review.txt'; ln -s /etc '${directory}/outside'; printf 'FILES_%s\\n' FIXTURE_READY`);
    await waitText(terminalRows, "FILES_FIXTURE_READY");
    await normalLauncher("files");
    await listed(directory);
    await click(fileRow(directory));
    await listed("review.txt");
    await listed("outside");
    await click(fileRow("outside"));
    assert.ok(await evaluate(() => document.querySelector('[data-testid="files-download"]').disabled
      && document.querySelector('[data-testid="files-open-terminal"]').disabled));
    await capture("files-desktop");
    return rendered(target("files-location"));
  });

  await check("Upload streams repeatable binary bytes into the Workspace and opens the containing path in Terminal", async () => {
    await attachInput(fixtureInput);
    await filesStatus("Uploaded");
    await listed(binaryName);
    await click(fileRow(binaryName));
    await click(target("files-open-terminal"));
    await command(`printf 'FILES_%s\\n' MOUNT_PATH; pwd; sha256sum '${binaryName}'`);
    await waitText(terminalRows, expectedHash);
    const terminal = await rendered(terminalRows);
    assert.match(terminal, new RegExp("/workspaces/[^/]+/" + directory));
    return {size: fixtureBytes.length, sha256: expectedHash};
  });

  await check("Open in Pi carries the exact Workspace and file from Files", async () => {
    await normalLauncher("files");
    const local = await rendered(target("files-location"));
    if (!local.includes(directory)) await click(fileRow(directory));
    await click(fileRow("review.txt"));
    await click(target("files-open-pi"));
    await waitText(target("pi-app"), "Selected file: " + directory + "/review.txt");
    const selection = await evaluate(() => {
      const app = document.querySelector('[data-testid="pi-app"]');
      return [app.querySelector('[name="project"]').value, app.querySelector('[name="branch"]').value,
        app.querySelector('[name="workspace"]').value];
    });
    assert.deepEqual(selection, ["terminal-notes", branch ?? "work", firstWorkspace]);
    await click('#pi-window button[aria-label="Close Pi window"]');
    return selection.join(" / ");
  });

  await check("Download streams the same bytes and saves through Chrome", async () => {
    await normalLauncher("files");
    const local = await rendered(target("files-location"));
    if (!local.includes(directory)) await click(fileRow(directory));
    await click(fileRow(binaryName));
    await click(target("files-download"));
    await filesStatus("Saved to Chrome downloads");
    const saved = await until("downloaded binary", async () => {
      const bytes = await readFile(join(downloads, binaryName)).catch(() => null);
      return bytes?.length === fixtureBytes.length && bytes;
    });
    assert.equal(digest(saved), expectedHash);
    await click("#files-transfer-tab");
    await until("complete upload and download", () => evaluate((upload,download) => (
      Boolean(document.querySelector(upload) && document.querySelector(download))),
      transferRow(binaryName, "upload", "complete"), transferRow(binaryName, "download", "complete")));
    await capture("transfers");
    return {size: saved.length, sha256: digest(saved), chromeDownloadState: downloadProgress?.state ?? "saved to configured directory"};
  });

  await check("An existing file is protected and the transfer view reports the refusal", async () => {
    await click("#files-folder-tab");
    await attachInput(fixtureInput);
    await filesStatus("File exists");
    await click("#files-transfer-tab");
    await until("refused upload", () => evaluate(selector => Boolean(document.querySelector(selector)),
      transferRow(binaryName, "upload", "failed")));
    return rendered(target("files-status"));
  });

  await check("An active upload cancels cleanly without a new Workspace file", async () => {
    const cancelName = "cancel-this.bin";
    const cancelPath = join(profile, cancelName);
    await writeFile(cancelPath, Buffer.alloc(4 * 1024 * 1024, 186));
    await click("#files-folder-tab");
    await attachInput(cancelPath);
    await click("#files-transfer-tab");
    await click(transferRow(cancelName, "upload", "running") + " button");
    await filesStatus("Cancelled");
    await click("#files-folder-tab");
    await click(target("files-refresh"));
    await listed("review.txt");
    assert.ok(!(await rendered(target("files-rows"))).includes(cancelName));
    return rendered(target("files-status"));
  });

  await check("Workspace diff compares the actual guest file against its Store base", async () => {
    await changes();
    await compare(directory + "/review.txt");
    const patch = await waitText(target("files-difference"), "+ initial workspace line");
    await capture("changes");
    return patch;
  });

  if (branch) {
    await check("Explicit Commit, history and Update follow real Store heads and bytes", async () => {
      await makeTerminal(secondWorkspace);
      await command(`test ! -e '${directory}/review.txt' && printf 'FILES_%s\\n' STILL_PINNED`);
      await waitText(terminalRows, "FILES_STILL_PINNED");
      await selectTerminal(firstWorkspace);
      await normalLauncher("files");
      await changes();
      const message = "Files acceptance " + label;
      const status = await commit(message, "Committed");
      await waitText(target("files-history"), message, 12_000);
      await click(target("files-history") + " button", message);
      await waitText(target("files-published"), directory + "/review.txt");
      await click(target("files-published") + " summary", directory + "/review.txt");
      await waitText(target("files-published"), "+ initial workspace line");
      await selectTerminal(secondWorkspace);
      await normalLauncher("files");
      await changes();
      await click(target("files-review-update"));
      const updated = await filesStatus("Updated to " + status.match(/Committed ([a-f0-9]{12})/)[1]);
      await selectTerminal(secondWorkspace);
      await command(`sha256sum '${directory}/${binaryName}'`);
      await waitText(terminalRows, expectedHash);
      return {status, updated, rereadSha256: expectedHash};
    });

    await check("The Store returns a real merge conflict on two divergent Workspace drafts", async () => {
      await selectTerminal(secondWorkspace);
      await command(`printf 'other workspace edit\\n' > '${directory}/review.txt'; printf 'FILES_%s\\n' SECOND_EDIT`);
      await waitText(terminalRows, "FILES_SECOND_EDIT");
      await selectTerminal(firstWorkspace);
      await command(`printf 'first workspace edit\\n' > '${directory}/review.txt'; printf 'FILES_%s\\n' FIRST_EDIT`);
      await waitText(terminalRows, "FILES_FIRST_EDIT");
      await selectTerminal(secondWorkspace);
      await normalLauncher("files");
      await changes();
      await commit("Files second edit " + label, "Committed");
      await selectTerminal(firstWorkspace);
      await normalLauncher("files");
      await changes();
      await commit("Files conflicting edit " + label, "conflict");
      const paths = await waitText(target("files-conflict"), directory + "/review.txt");
      await capture("conflict");
      return paths;
    });
  } else {
    run.checks.push({name: "Explicit fixture Commit, Update, history, and conflict", status: "BLOCKED",
      reason: "FILES_PUBLISH_BRANCH was not supplied."});
  }

  await check("Files fits narrow screens and keyboard tabs reveal the review", async () => {
    await viewport(390, 760, true);
    await click("#files-folder-tab");
    await listed(directory);
    await key("ArrowRight", "ArrowRight", 39);
    await until("selected Changes tab", () => evaluate(() => (
      document.querySelector("#files-changes-tab").getAttribute("aria-selected") === "true")));
    await click("#files-folder-tab");
    await capture("files-narrow");
    const measured = [];
    for (const width of [390, 320, 375, 414, 768]) {
      await viewport(width, 760, true);
      const details = await until(`viewport ${width}`, () => evaluate(expected => innerWidth === expected && ({
        cssViewport: innerWidth, appWidth: Math.round(document.querySelector(".files-app").getBoundingClientRect().width),
        horizontalPageOverflow: document.documentElement.scrollWidth > innerWidth,
      }), width));
      assert.ok(details.appWidth <= details.cssViewport);
      assert.equal(details.horizontalPageOverflow, false);
      measured.push(details);
    }
    return measured;
  });
  run.verdict = run.checks.some(check => check.status === "BLOCKED") ? "BLOCKED" : "PASS";
} catch (error) {
  run.failure = error.message;
  run.debug = socket ? await evaluate(() => ({
    status: document.querySelector("#status-message")?.textContent,
    filesStatus: document.querySelector('[data-testid="files-status"]')?.textContent,
    view: document.querySelector('.files-tabs [aria-selected="true"]')?.textContent,
  })).catch(() => undefined) : undefined;
  if (socket) await capture("failure").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (socket) socket.close();
  if (chrome?.exitCode === null) {
    chrome.kill("SIGTERM");
    await Promise.race([once(chrome, "exit"), sleep(2500)]).catch(() => {});
    if (chrome.exitCode === null) chrome.kill("SIGKILL");
  }
  await chromeLog?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 2});
  run.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, "receipt.json"), JSON.stringify(run, null, 2) + "\n");
  console.log(evidence);
}
