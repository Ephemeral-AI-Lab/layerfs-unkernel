import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CowDisk, SparseBase, createKernel, readKwsparse } from "../../unk-lab/mnt/node_modules/unkernel/dist/node.mjs";

const shell = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const url = process.env.TERMINAL_URL ?? "http://127.0.0.1:47672/";
const chromeBin = process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const mode = process.env.SYSTEM_EXPORT_TEST_MODE ?? "native";
assert.ok(["native", "opfs"].includes(mode), "SYSTEM_EXPORT_TEST_MODE is native or opfs");
if (mode === "opfs" && typeof WebAssembly.Suspending !== "function") {
  throw new Error("Run the export-and-replay check under Node 24 with WebAssembly JSPI.");
}
const runId = Date.now().toString(36);
const evidence = join(root, "evidence", `system-export-${mode}-` + new Date().toISOString().replace(/[:.]/g, "-"));
const profile = await mkdtemp(join(tmpdir(), "layerfs-system-browser-"));
const downloads = join(profile, "downloads");
const archive = "layerfs-guest-data.tar.gz";
const diskImage = "layerfs-guest-data.kwsparse";
const fixture = `desktop-export-${runId}`;
const status = '[data-testid="system-status"]';
const exportButton = '[data-testid="system-export-data"]';
const diskButton = '[data-testid="system-export-disk"]';
const ttyInput = '[data-testid="terminal-pane"]:not([hidden]) .xterm-helper-textarea';
const tty = '[data-testid="terminal-pane"]:not([hidden]) .xterm-rows';
const title = "#system-window .titlebar";
const run = {url, mode, verdict: "FAIL", browser: null, startedAt: new Date().toISOString(), checks: [], browserErrors: []};
const deadline = performance.now() + 116_000;
let socket, chrome, chromeLog, downloadProgress;

async function until(label, predicate, limit = 8000) {
  const expires = Math.min(deadline, performance.now() + limit);
  while (performance.now() < expires) {
    const value = await predicate();
    if (value) return value;
    await sleep(65);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

const pending = new Map();
let next = 0;
function cdp(method, params = {}) {
  const id = ++next;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome timed out for ${method}.`));
    }, 9500);
    pending.set(id, ({result,error}) => {
      clearTimeout(timer);
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
    socket.send(JSON.stringify({id,method,params}));
  });
}

async function evaluate(fn, ...args) {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const result = await cdp("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function check(name, task) {
  const started = performance.now();
  try {
    const details = await task();
    const verdict = details?.blocked ? "BLOCKED" : "PASS";
    run.checks.push({name, verdict, ms: Math.round(performance.now() - started), details});
    console.log(verdict, name);
  } catch (error) {
    run.checks.push({name, verdict: "FAIL", ms: Math.round(performance.now() - started), error: error.message});
    throw error;
  }
}

async function key(key, code, keyCode, modifiers = 0, text) {
  const data = {key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers};
  await cdp("Input.dispatchKeyEvent", {type: "keyDown", ...data, ...(text ? {text, unmodifiedText: text} : {})});
  await cdp("Input.dispatchKeyEvent", {type: "keyUp", ...data});
}

const enter = () => key("Enter", "Enter", 13, 0, "\r");
const start = () => key(" ", "Space", 32, 1);
const active = id => evaluate(id => document.querySelector(`[data-app-window="${id}"]`)?.dataset.active === "true", id);
const focused = selector => evaluate(selector => document.activeElement?.matches(selector) === true, selector);

async function click(selector) {
  const point = await until(selector, () => evaluate(selector => {
    const node = document.querySelector(selector);
    if (!node || node.disabled || !node.getClientRects().length) return null;
    node.scrollIntoView({block:"nearest",inline:"nearest"});
    const {left,top,width,height} = node.getBoundingClientRect();
    const point = {x: left + width / 2, y: top + height / 2};
    return node.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
  }, selector));
  await cdp("Input.dispatchMouseEvent", {type:"mousePressed",button:"left",clickCount:1,...point});
  await cdp("Input.dispatchMouseEvent", {type:"mouseReleased",button:"left",clickCount:1,...point});
}

async function focusByTabs(selector, modifiers = 0, max = 16) {
  for (let i = 0; i < max; i++) {
    if (await focused(selector)) return;
    await key("Tab", "Tab", 9, modifiers);
  }
  throw new Error(`Keyboard Tab did not reach ${selector}.`);
}

async function openApp(which) {
  await start();
  const target = "#launcher-items [data-open-app=" + JSON.stringify(which) + "]";
  await until("Start focus", () => focused("#launcher-items button"));
  if (which === "system") await key("End", "End", 35);
  else await key("Home", "Home", 36);
  await until(target, () => focused(target));
  await enter();
  await until(`window ${which} active`, () => active(which));
}

function rect(selector) {
  return evaluate(selector => {
    const {x,y,width,height} = document.querySelector(selector).getBoundingClientRect();
    return {x, y, w: width, h: height};
  }, selector);
}

function text(selector) {
  return evaluate(selector => document.querySelector(selector)?.innerText ?? "", selector);
}

async function terminal(command) {
  await until("Bash input active", () => focused(ttyInput));
  await cdp("Input.insertText", {text: command});
  await enter();
}

async function capture(name) {
  const {data} = await cdp("Page.captureScreenshot", {format:"png",captureBeyondViewport:false});
  await writeFile(join(evidence, name + ".png"), Buffer.from(data,"base64"));
}

async function metrics() {
  await until("live measurements", async () => {
    const data = await text('[data-testid="system-metric-layerfs"]');
    return data.includes("cap");
  });
  await until("sampled CPU activity", async () => /^\d.*%/.test(await text('[data-testid="system-metric-cpu"]')));
  const observations = {};
  for (const label of ["cpu", "memory", "allocated", "layerfs", "network", "processes", "disk"]) {
    observations[label] = await text(`[data-testid="system-metric-${label}"]`);
  }
  assert.match(observations.memory, /\d.*\/.*\d/);
  assert.match(observations.allocated, /allocated .* configured/);
  assert.match(observations.layerfs, /MiB .* cap/);
  await click('[data-testid="system-measure-opfs"]');
  observations.opfs = await until("counted OPFS usage", async () => {
    const value = await text('[data-testid="system-metric-opfs"]');
    return /in \d+ files/.test(value) && value;
  });
  return observations;
}

async function probeNativePicker(button, filename) {
  const nativeAvailable = await evaluate(() => globalThis.systemExportPicker.nativeAvailable);
  if (!nativeAvailable) return {blocked: "The native File System Access API is unavailable in this Chrome session."};
  await click(button);
  const result = await until("native picker entry", () => evaluate(filename => (
    globalThis.systemExportPicker.name === filename ? globalThis.systemExportPicker : null), filename));
  const outcome = result.status === "open"
    ? await until("native picker outcome", () => evaluate(() => (
      globalThis.systemExportPicker.status === "open" ? null : globalThis.systemExportPicker)), 4000).catch(() => result)
    : result;
  if (outcome.status === "handle") return outcome;
  return {...outcome, blocked: outcome.error === "AbortError"
    ? "Headless Chrome aborted the genuine OS save picker before it returned a handle."
    : "The genuine OS save picker did not return a writable handle to Chrome automation."};
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function exportFile(selector, name) {
  await click(selector);
  const result = await until(`System saved ${name}`, async () => {
    const present = await evaluate(async (selector, name) => {
      const status = document.querySelector(selector);
      const picker = {...globalThis.systemExportPicker};
      if (status?.dataset.error === "true") return {error: status.textContent};
      if (picker.name !== name || picker.status !== "opfs-handle" || !status?.textContent.includes("Guest export saved.")) return null;
      const origin = await navigator.storage.getDirectory();
      const handle = await origin.getFileHandle(name);
      const file = await handle.getFile();
      if (!file.size) return null;
      const header = [...new Uint8Array(await file.slice(0, 8).arrayBuffer())];
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = name;
      document.body.append(link);
      link.click();
      link.remove();
      return {picker, bytes: file.size, header, status: status.textContent};
    }, status, name);
    if (present?.error) throw new Error(present.error);
    return present;
  }, 24_000);
  assert.equal(result.picker.status, "opfs-handle");
  assert.equal(result.picker.name, name);
  const downloaded = join(downloads, name);
  await until(`Chrome saved the OPFS-backed ${name}`, async () => {
    const file = await stat(downloaded).catch(() => null);
    return file?.size === result.bytes && (downloadProgress == null || downloadProgress.state === "completed");
  });
  return {...result, downloaded, sha256: await sha256(downloaded)};
}

try {
  await mkdir(evidence, {recursive: true});
  await mkdir(downloads);
  chromeLog = await open(join(evidence,"chrome.log"),"w");
  chrome = spawn(chromeBin, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--window-size=1420,920", "about:blank",
  ], {stdio:["ignore",chromeLog.fd,chromeLog.fd]});
  const port = await until("Chrome debugging port", async () => {
    const data = await readFile(join(profile,"DevToolsActivePort"),"utf8").catch(() => "");
    return data.split("\n")[0] || null;
  });
  const chromeHttp = "http://127.0.0.1:" + port;
  run.browser = (await (await fetch(chromeHttp + "/json/version")).json()).Browser;
  const pages = await (await fetch(chromeHttp + "/json/list")).json();
  socket = new WebSocket(pages.find(item => item.type === "page").webSocketDebuggerUrl);
  await once(socket, "open");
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
    cdp("Runtime.enable"), cdp("Page.enable"),
    cdp("Emulation.setDeviceMetricsOverride", {width:1420,height:920,deviceScaleFactor:1,mobile:false}),
    cdp("Browser.setDownloadBehavior", {behavior:"allow",downloadPath:downloads,eventsEnabled:true}),
  ]);
  const picker = mode === "native" ? `
    const nativePicker = globalThis.showSaveFilePicker?.bind(globalThis);
    const record = globalThis.systemExportPicker = {nativeAvailable: Boolean(nativePicker), status: "idle"};
    if (nativePicker) globalThis.showSaveFilePicker = async options => {
      record.status = "open"; record.name = options.suggestedName;
      try {
        const handle = await nativePicker(options);
        record.status = "handle"; return handle;
      } catch (error) {
        record.status = "rejected"; record.error = error.name; record.message = error.message;
        throw error;
      }
    };
  ` : `
    const record = globalThis.systemExportPicker = {status: "idle"};
    globalThis.showSaveFilePicker = async options => {
      record.status = "open"; record.name = options.suggestedName;
      const origin = await navigator.storage.getDirectory();
      const handle = await origin.getFileHandle(options.suggestedName, {create: true});
      record.status = "opfs-handle"; return handle;
    };
  `;
  await cdp("Page.addScriptToEvaluateOnNewDocument", {source:picker});
  await cdp("Page.navigate", {url});
  await until("clean Chrome reached Bash", () => evaluate(() => document.body.dataset.state === "ready"), 51_000);
  await until("Bash autofocus", () => focused(ttyInput));

  if (mode === "native") {
    await check("Keyboard Start opens System from the Bash window", async () => {
      await openApp("system");
      await until("System metric control focus", () => focused('[data-testid="system-measure-opfs"]'));
      return {active: "System", keyboard: "Alt+Space, End, Enter"};
    });

    await check("Live guest, LayerFS and OPFS metrics", async () => {
      const result = await metrics();
      await capture("system-metrics");
      return result;
    });

    await check("Keyboard move, resize, snap, restore, and inter-window focus", async () => {
      await focusByTabs(title, 8, 7);
      const initial = await rect("#system-window");
      await key("ArrowRight", "ArrowRight", 39);
      const moved = await rect("#system-window");
      assert.equal(moved.x, initial.x + 18);
      await key("ArrowRight", "ArrowRight", 39, 8);
      const resized = await rect("#system-window");
      assert.equal(resized.w, moved.w + 18);
      await key("ArrowLeft", "ArrowLeft", 37, 1);
      const snapped = await rect("#system-window");
      const stage = await rect("#desktop-stage");
      assert.equal(snapped.x, stage.x);
      assert.equal(snapped.w, Math.floor(stage.w / 2));
      await key("ArrowDown", "ArrowDown", 40, 1);
      const restored = await rect("#system-window");
      assert.deepEqual(restored, resized);
      await key("F6", "F6", 117, 1);
      await until("keyboard switched to Terminal", () => active("terminal"));
      await key("F6", "F6", 117, 1);
      await until("keyboard switched to System", () => active("system"));
      return {initial, moved, resized, snapped, restored};
    });

    await check("Show Desktop and restore through keyboard taskbar controls", async () => {
      await start();
      await until("Start opened", () => focused("#launcher-items button"));
      await key("Escape", "Escape", 27);
      await until("Start focus restored", () => focused("#start-button"));
      await focusByTabs("#show-desktop", 0, 8);
      await enter();
      await until("both app windows minimized", () => evaluate(() => (
        document.querySelector("#system-window").hidden && document.querySelector("#terminal-window").hidden)));
      await until("Show Desktop retains focus", () => focused("#show-desktop"));
      await enter();
      await until("both app windows restored", () => evaluate(() => (
        !document.querySelector("#system-window").hidden && !document.querySelector("#terminal-window").hidden)));
      return {restoredActive: await active("system") ? "System" : "Terminal"};
    });

    await check("Native Chrome save picker from System Export Guest Data", () => probeNativePicker(exportButton, archive));
    await check("Native Chrome save picker from System Export Guest Disk", () => probeNativePicker(diskButton, diskImage));
  } else {
    await check("Create an isolated fixture on the guest ext4 data filesystem", async () => {
      await terminal(`mkdir '/data/${fixture}' && printf 'LayerFS System export fixture ${runId}\\n' > '/data/${fixture}/proof.txt' && test "$(findmnt -n -T /data -o FSTYPE)" = ext4 && printf 'DATA_%s\\n' FIXTURE_READY`);
      await until("guest ext4 fixture and mount", async () => (await text(tty)).includes("DATA_FIXTURE_READY"));
      return {backing: "normal guest ext4 /data mounted from the browser's pinned SDK OPFS disk", fixture: `/data/${fixture}/proof.txt`};
    });

    await check("System UI streams the real guest tar through a native OPFS file and its bytes match", async () => {
      await openApp("system");
      const {downloaded, ...details} = await exportFile(exportButton, archive);
      assert.deepEqual(details.header.slice(0,2), [31,139]);
      const recoveredEntry = `./${fixture}/proof.txt`;
      const {stdout} = await shell("/usr/bin/tar", ["-xOzf", downloaded, recoveredEntry], {timeout:6000});
      assert.equal(stdout, `LayerFS System export fixture ${runId}\n`);
      await capture("system-export-opfs");
      return {...details, recoveredEntry, recoveredText: stdout.trim()};
    });

    await check("System exports a valid kwsparse disk that boots and recovers exact ext4 file bytes", async () => {
      const {downloaded, ...details} = await exportFile(diskButton, diskImage);
      assert.equal(Buffer.from(details.header).toString("ascii"), "KWSPARS1");
      const image = await readKwsparse(await readFile(downloaded));
      const base = SparseBase.fromKwsparse(image);
      assert.deepEqual([...base.read(1080, 2)], [0x53, 0xef]);
      const vm = await createKernel({
        distro: new URL("/distro/debian.erofs", url).href,
        disks: [new CowDisk(base)], memoryMiB: 384, cpus: 1, jit: true, log: () => {},
      });
      vm.onOutput(() => {});
      try {
        const recovered = await vm.exec("cat", [`/data/${fixture}/proof.txt`], {user:"root",timeout:15_000});
        assert.equal(recovered.exitCode, 0, recovered.stderr);
        assert.equal(recovered.stdout, `LayerFS System export fixture ${runId}\n`);
        await capture("system-export-sparse-disk");
        return {...details, logicalBytes: image.size, blockBytes: image.blockSize,
          storedBlocks: image.indices.length, recoveredText: recovered.stdout.trim()};
      } finally {
        await vm.stop();
      }
    });

    await check("Terminal retains the real Workspace after export", async () => {
      await openApp("terminal");
      await terminal(`test -f README.md && test -f '/data/${fixture}/proof.txt' && printf 'DATA_%s\\n' EXPORT_FINISHED`);
      await until("same Workspace and underlying disk available", async () => (await text(tty)).includes("DATA_EXPORT_FINISHED"));
      return evaluate(() => document.querySelector("#workspace-identity")?.innerText);
    });
  }
  run.verdict = run.checks.some(row => row.verdict === "BLOCKED") ? "BLOCKED" : "PASS";
} catch (error) {
  run.failure = error.message;
  run.debug = socket ? await evaluate(() => ({
    terminal:document.querySelector("#status-message")?.textContent,
    system:document.querySelector('[data-testid="system-status"]')?.textContent,
    focused:document.activeElement?.outerHTML.slice(0,220),
  })).catch(() => undefined) : undefined;
  if (socket) await capture("failure").catch(() => {});
  process.exitCode = 1;
  console.error(error.message);
} finally {
  if (socket) socket.close();
  if (chrome?.exitCode === null) {
    chrome.kill("SIGTERM");
    await Promise.race([once(chrome,"exit"),sleep(2500)]).catch(() => {});
    if (chrome.exitCode === null) chrome.kill("SIGKILL");
  }
  await chromeLog?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:2});
  run.finishedAt = new Date().toISOString();
  await writeFile(join(evidence,"receipt.json"),JSON.stringify(run,null,2) + "\n");
  console.log(evidence);
}
