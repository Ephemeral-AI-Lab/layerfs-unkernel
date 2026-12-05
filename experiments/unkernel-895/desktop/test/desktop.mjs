import assert from "node:assert/strict";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {createHash, randomBytes} from "node:crypto";
import {execFileSync} from "node:child_process";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const base = dirname(dirname(fileURLToPath(import.meta.url)));
const playwright = process.env.PLAYWRIGHT_MODULE ?? "/usr/local/lib/node_modules/playwright/index.mjs";
const {chromium} = await import(playwright);
const site = new URL(process.env.DESKTOP_URL ?? "http://127.0.0.1:47672/");
const scope = process.env.DESKTOP_SCOPE ?? "shell";
const evidence = join(base, "evidence", "desktop-" + scope + "-" + new Date().toISOString().replace(/[:.]/g, "-"));
const photos = [];
const run = {scope, url: site.href, startedAt: new Date().toISOString(), checks: [], errors: [], photos, status: "FAIL"};
const testId = id => '[data-testid="' + id + '"]';
await mkdir(evidence, {recursive: true});

const chrome = await chromium.launch({channel: "chrome", timeout: 12_000});
const context = await chrome.newContext({viewport: {width: 1280, height: 900}, acceptDownloads: true});
const page = await context.newPage();
run.chrome = chrome.version();
page.on("pageerror", error => run.errors.push(error.message));

async function proof(name, check) {
  const start = Date.now();
  try {
    const result = await check();
    run.checks.push({name, status: "PASS", elapsedMs: Date.now() - start, result});
    console.log("PASS", name);
  } catch (error) {
    run.checks.push({name, status: "FAIL", elapsedMs: Date.now() - start, message: error.message});
    throw error;
  }
}

async function image(name, target = page) {
  await target.screenshot({path: join(evidence, name + ".png"), timeout: 8_000});
  photos.push(name + ".png");
}

async function selectApp(id) {
  const shortcut = page.locator(".desktop-shortcut[data-open-app=" + id + "]");
  if (await shortcut.isVisible() && await page.evaluate(id => {
    const node = document.querySelector(".desktop-shortcut[data-open-app=" + id + "]");
    const rect = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }, id)) {
    await shortcut.click();
  } else {
    await page.locator("#start-button").click();
    await page.locator("#desktop-launcher [data-open-app=" + id + "]").click();
  }
  await page.locator("#" + id + "-window").waitFor({state: "visible"});
}

async function state(target = page, value = "ready") {
  await target.locator('body[data-state="' + value + '"]').waitFor({timeout: 55_000});
}

const terminalPane = '[data-testid="terminal-pane"]:not([hidden])';
async function terminal(command, expected) {
  if (!await page.locator("#terminal-window").isVisible()) await selectApp("terminal");
  await page.locator(terminalPane + " .xterm").click({position: {x: 10, y: 20}});
  const start = performance.now();
  await page.keyboard.insertText(command);
  await page.keyboard.press("Enter");
  if (expected) await page.waitForFunction(({pane, expected}) => [...document.querySelectorAll(pane + " .xterm-rows > div")]
    .some(node => node.textContent.trim() === expected), {pane: terminalPane, expected}, {timeout: 12_000});
  return Math.round(performance.now() - start);
}

async function openShell(workspace, branch = "desktop-qualification") {
  if ((await page.locator("#terminal-window").getAttribute("data-active")) !== "true") {
    await page.locator("[data-app-task=terminal]").click();
  }
  await page.locator(testId("new-terminal")).click();
  await page.locator("#new-project").selectOption("terminal-notes");
  await page.locator("#new-branch").selectOption(branch);
  await page.locator("#new-workspace").fill(workspace);
  await page.locator(testId("open-terminal")).click();
  await page.waitForFunction(workspace => {
    const ready = document.querySelector('[data-testid=terminal-tab][aria-selected=true]');
    return ready?.textContent === workspace && ready.closest(".tab-shell").dataset.status === "ready";
  }, workspace, {timeout: 14_000});
}

async function collectSystem() {
  const output = await page.locator(".system-metrics dt").allTextContents();
  const read = await page.locator(".system-metrics dd").allTextContents();
  return Object.fromEntries(output.map((label, index) => [label, read[index]]));
}

async function renderers() {
  const session = await chrome.newBrowserCDPSession();
  try {
    const {processInfo} = await session.send("SystemInfo.getProcessInfo");
    return processInfo.filter(process => process.type === "renderer").map(process => ({
      pid: process.id, rssKiB: Number(execFileSync("/bin/ps", ["-p", String(process.id), "-o", "rss="], {encoding: "utf8"}).trim()),
    }));
  } finally { await session.detach(); }
}

const deadline = setTimeout(async () => {
  await writeFile(join(evidence, "result.json"), JSON.stringify({...run,status:"FAIL",failure: "Desktop test exceeded 118 seconds"}, null, 2));
  process.exit(1);
}, 118_000);
try {
  if (scope === "failure") await page.route("**/terminal-config.json", route => route.fulfill({status: 503}));
  await page.goto(site.href, {waitUntil: "domcontentloaded"});
  if (scope === "failure") {
    await proof("Boot failure appears on the real boot console and retry recovers", async () => {
      await state(page, "error");
      assert.match(await page.locator("#boot-log").innerText(), /503/);
      await image("boot-error");
      await page.unroute("**/terminal-config.json");
      await page.locator("#boot-retry").click();
      await state();
    });
  } else {
    await page.locator("#boot-log").getByText("Booting the Linux ARM64 guest", {exact: true}).waitFor({timeout: 6_000});
    await image("boot");
    await state();
  }
  await proof("Fresh Chrome navigation reaches a real mounted Bash prompt", async () => {
    const promptMs = Number(await page.locator("body").getAttribute("data-boot-to-prompt-ms"));
    assert.ok(promptMs > 0);
    const inputRoundTripMs = await terminal('printf "desktop-kernel:%%s\\n" ignored >/dev/null; printf "desktop-kernel:%s\\n" "$(uname -m)"', "desktop-kernel:aarch64");
    assert.equal(await page.locator("#identity-workspace").textContent(), "terminal-main");
    await image("terminal");
    return {promptMs, inputRoundTripMs, renderers: await renderers(), load: execFileSync("/usr/bin/uptime", {encoding:"utf8"}).trim()};
  });

  if (scope === "shell") {
    await proof("Desktop shortcuts, keyboard Start, and accessible focus", async () => {
      await page.locator("#show-desktop").click();
      await image("desktop");
      await page.keyboard.press("Alt+Space");
      await page.locator("#desktop-launcher").waitFor();
      assert.match(await page.locator(":focus").innerText(), /Terminal/);
      await page.keyboard.press("End");
      assert.match(await page.locator(":focus").innerText(), /System/);
      await page.keyboard.press("Enter");
      await page.locator(testId("system-app")).waitFor();
      assert.equal(await page.locator('#system-window').getAttribute("data-active"), "true");
      await page.locator('[data-app-task="terminal"]').click();
      assert.equal(await page.locator('#terminal-window').getAttribute("data-active"), "true");
    });

    await proof("Drag, resize, snap, maximize, minimize and Show Desktop", async () => {
      const win = page.locator("#terminal-window");
      const title = win.locator(".titlebar");
      const first = await win.boundingBox();
      const titleRect = await title.boundingBox();
      await page.mouse.move(titleRect.x + 160, titleRect.y + 12);
      await page.mouse.down();
      await page.mouse.move(titleRect.x + 91, titleRect.y + 43, {steps: 9});
      await page.mouse.up();
      const moved = await win.boundingBox();
      assert.ok(moved.x < first.x && moved.y > first.y);
      await title.focus();
      await page.keyboard.press("Shift+ArrowLeft");
      assert.ok((await win.boundingBox()).width < moved.width);
      const grip = await win.locator(".resize-grip").boundingBox();
      await page.mouse.move(grip.x + grip.width - 2, grip.y + grip.height - 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width + 17, grip.y + grip.height + 19, {steps: 8});
      await page.mouse.up();
      assert.ok((await win.boundingBox()).width > moved.width - 18);
      await title.focus();
      await page.keyboard.press("Alt+ArrowLeft");
      assert.equal((await win.boundingBox()).width, 640);
      await title.focus();
      await page.keyboard.press("Alt+ArrowUp");
      assert.equal((await win.boundingBox()).width, 1280);
      await win.getByRole("button", {name:"Restore window"}).click();
      await win.getByRole("button", {name:"Minimize window"}).click();
      assert.equal(await win.isVisible(), false);
      await page.locator('[data-app-task="terminal"]').click();
      assert.equal(await win.isVisible(), true);
      await page.locator("#show-desktop").click();
      assert.equal(await win.isVisible(), false);
      await page.locator("#show-desktop").click();
      assert.equal(await win.isVisible(), true);
    });
  }

  if (!["failure", "hardware"].includes(scope)) {
    await proof("System shows live kernel, LayerFS, storage, and network measurements", async () => {
      await selectApp("system");
      await page.locator(testId("system-app")).waitFor();
      await page.waitForFunction(() => /MiB/.test(document.querySelector('[data-testid=system-metric-layerfs]')?.textContent));
      await page.locator(testId("system-measure-opfs")).click();
      await page.waitForFunction(() => / files/.test(document.querySelector('[data-testid=system-metric-opfs]')?.textContent));
      await page.waitForFunction(() => /MiB/.test(document.querySelector("#tray-metrics")?.textContent));
      const metrics = await collectSystem();
      assert.match(metrics["LayerFS linear memory"], /cap/);
      assert.match(metrics["Guest allocation"], /1024 MiB allocated/);
      await image("system");
      return metrics;
    });
  }

  if (scope === "shell") {
    await proof("System, Start and Terminal fit at 320, 375, 414 and 768 px", async () => {
      const widths = [320, 375, 414, 768];
      for (const width of widths) {
        await page.setViewportSize({width, height: 760});
        await page.waitForFunction(width => {
          const rect = document.getElementById("system-window").getBoundingClientRect();
          return document.documentElement.clientWidth === width && rect.width > 0 && rect.left >= 0 && rect.right <= width;
        }, width);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        const system = await page.locator("#system-window").boundingBox();
        assert.ok(system.width <= width && system.x >= 0);
        await image("system-" + width);
      }
      await page.setViewportSize({width:390,height:812});
      await page.locator("#show-desktop").click();
      await image("desktop-narrow");
      await page.locator("#show-desktop").click();
      await page.locator("#start-button").click();
      await image("start-narrow");
      await page.locator("#desktop-launcher [data-open-app=terminal]").click();
      await terminal('printf "narrow-session:%s\\n" ready', "narrow-session:ready");
      await image("terminal-narrow");
      const narrowContext = await chrome.newContext({viewport: {width:390,height:812}});
      try {
        const narrow = await narrowContext.newPage();
        await narrow.goto(site.href, {waitUntil: "domcontentloaded"});
        await narrow.locator("#boot-log").getByText("Booting the Linux ARM64 guest", {exact: true}).waitFor({timeout: 8_000});
        await image("boot-narrow", narrow);
        await state(narrow);
      } finally {
        await narrowContext.close();
      }
    });
  }

  if (scope === "integration") {
    const workspace = "desktop-integration-" + Date.now().toString(36);
    const branch = process.env.DESKTOP_FIXTURE_BRANCH ?? "desktop-qualification";
    const transferName = workspace + ".bin";
    const identifier = workspace.split("-").at(-1);
    const bytes = randomBytes(197761);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const preview = page.frameLocator(testId("browser-preview-frame")).frameLocator("iframe");

    await proof("Two independent Bash PTYs see the same new LayerFS Workspace file", async () => {
      await openShell(workspace, branch);
      await terminal("mkdir -p " + workspace + "; cd " + workspace + "; printf '<h1>LayerFS fixture: waiting</h1>\\n' > pi-fixture.html; printf \"grep -q 'LayerFS fixture: Pi passed' pi-fixture.html && echo PI_FIXTURE_TEST_OK\\n\" > pi-fixture-test.sh; case $(stat -f -c %T .) in fuse*) printf 'mount:%s\\n' FUSE;; esac", "mount:FUSE");
      const before = await page.locator(testId("terminal-tab")).count();
      await openShell(workspace, branch);
      assert.equal(await page.locator(testId("terminal-tab")).count(), before + 1);
      await terminal("cd " + workspace + " && grep -q 'LayerFS fixture: waiting' pi-fixture.html && printf 'second-pty:%s\\n' " + identifier, "second-pty:" + identifier);
    });

    await proof("Real guest Preview shows the original fixture before Pi edits", async () => {
      await selectApp("browser");
      await page.locator(testId("browser-preview-start")).click();
      const address = page.locator(testId("browser-preview-address"));
      await page.waitForFunction(() => /^http:\/\/localhost:\d+\//.test(document.querySelector('[data-testid=browser-preview-address]').value));
      const url = new URL(await address.inputValue());
      url.pathname = "/" + workspace + "/pi-fixture.html";
      await address.fill(url.href);
      await page.locator(testId("browser-preview-go")).click();
      await preview.getByRole("heading", {name:"LayerFS fixture: waiting"}).waitFor({timeout: 10_000});
      return {port: url.port};
    });

    await proof("Pi modifies the same mount and runs the fixture test in Linux", async () => {
      await selectApp("files");
      await page.getByRole("button", {name: "Open folder " + workspace}).click();
      await page.locator(testId("files-rows")).getByRole("button", {name:"pi-fixture.html"}).waitFor();
      await page.locator(testId("files-open-pi")).click();
      await page.locator(".pi-form [name=workspace]").waitFor();
      assert.equal(await page.locator(".pi-form [name=workspace]").inputValue(), workspace);
      await page.locator(".pi-form [name=model]").selectOption("fixture");
      await page.locator(".pi-form [name=interface]").selectOption("native");
      await page.locator(testId("pi-start")).click();
      const prompt = page.locator("#desktop-pi-prompt");
      await prompt.fill("Update the LayerFS desktop fixture and run its test.", {timeout: 32_000});
      await page.locator(testId("pi-send")).click();
      await page.locator(testId("pi-native")).getByText(/PI_FIXTURE_TEST_OK/).first().waitFor({timeout: 24_000});
      await image("pi");
      await page.locator('[data-app-task=terminal]').click();
      return {roundTripMs: await terminal("bash pi-fixture-test.sh", "PI_FIXTURE_TEST_OK")};
    });

    await proof("Preview serves the actual edit while Pi and Terminal stay live", async () => {
      await selectApp("browser");
      await page.locator(testId("browser-preview-reload")).click();
      await preview.getByRole("heading", {name:"LayerFS fixture: Pi passed"}).waitFor({timeout: 12_000});
      await image("browser");
      await page.locator('[data-app-task=terminal]').click();
      const terminalMs = await terminal("printf 'parallel-terminal:%s\\n' ready", "parallel-terminal:ready");
      return {terminalMs};
    });

    await proof("Files transfers real bytes and publishes reviewed changes to the fixture Branch", async () => {
      await selectApp("files");
      const input = page.locator(testId("files-upload-input"));
      await input.setInputFiles({name: transferName, mimeType: "application/octet-stream", buffer:bytes});
      const button = page.locator(testId("files-rows") + " tr").filter({hasText:transferName}).getByRole("button");
      await button.click({timeout: 10_000});
      const download = page.waitForEvent("download");
      await page.locator(testId("files-download")).click();
      const exported = await (await download).path();
      assert.equal(createHash("sha256").update(await readFile(exported)).digest("hex"), digest);
      await image("files");
      await page.locator("#files-changes-tab").click();
      await page.locator("#files-diff-path").fill(workspace + "/pi-fixture.html");
      await page.locator(testId("files-diff")).click();
      const diff = page.locator(testId("files-difference"));
      await diff.getByText(/LayerFS fixture: Pi passed/).first().waitFor();
      await image("changes");
      await page.locator(testId("files-review-commit")).click();
      const message = "Chrome integration fixture " + identifier;
      await page.locator("#files-commit-message").fill(message);
      await page.locator(testId("files-confirm-commit")).click();
      await page.waitForFunction(() => /Committed/i.test(document.querySelector('[data-testid=files-status]')?.textContent), undefined, {timeout: 15_000});
      await openShell(workspace + "-reader", branch);
      await terminal(`test "$(sha256sum ${workspace}/${transferName} | cut -d ' ' -f 1)" = ${digest} && cd ${workspace} && bash pi-fixture-test.sh && printf 'store-read:%s\\n' ${identifier}`, "store-read:" + identifier);
      return {workspace, branch, transferName, bytes: bytes.length, sha256: digest, commitMessage: message};
    });
  }

  if (scope === "lifecycle") {
    await proof("Same profile retains layout, disk bytes, and Workspace drafts through a configured reboot", async () => {
      await page.locator('[data-app-task=terminal]').click();
      await terminal('test "$(stat -c %d /data)" != "$(stat -c %d /)" && printf "desktop-guest-disk\\n" >/data/desktop-qualification && printf "desktop-draft\\n" >.desktop-lifecycle && cat /data/desktop-qualification', "desktop-guest-disk");
      await selectApp("system");
      const before = await page.locator("#system-window").boundingBox();
      run.diskBefore = await page.locator(testId("system-metric-disk")).textContent();
      await page.locator("#system-cpus").selectOption("1");
      await page.locator("#system-memory").selectOption("768");
      await page.locator(testId("system-save")).click();
      assert.match(await page.locator(testId("system-status")).textContent(), /saved/);
      page.once("dialog", dialog => dialog.accept());
      const reload = page.waitForEvent("domcontentloaded");
      await page.locator(testId("system-reboot")).click();
      await reload;
      await state();
      await page.locator("#system-window").waitFor();
      assert.deepEqual(await page.locator("#system-window").boundingBox(), before);
      await page.waitForFunction(() => /768 MiB allocated/.test(document.querySelector('[data-testid=system-metric-allocated]')?.textContent));
      await page.locator('[data-app-task=terminal]').click();
      await terminal("findmnt -n -o SOURCE,FSTYPE,OPTIONS /data; ls -la /data; test -e .desktop-lifecycle && printf 'draft:%s\\n' present", "draft:present");
      run.diskAfter = await page.locator(terminalPane + " .xterm-rows").textContent();
      await terminal('test "$(cat /data/desktop-qualification)" = desktop-guest-disk && test "$(cat .desktop-lifecycle)" = desktop-draft && printf "retention:%s\\n" passed', "retention:passed");
      return {layout: before, metrics: await collectSystem()};
    });

    await proof("Fresh Demo has an isolated Workspace and can power off", async () => {
      await selectApp("system");
      const opened = context.waitForEvent("page");
      await page.locator(testId("system-fresh-demo")).click();
      const demo = await opened;
      await state(demo);
      assert.notEqual(await demo.locator("#identity-workspace").textContent(), "terminal-main");
      const demoSystem = demo.locator("#desktop-runtime");
      await demoSystem.click();
      demo.once("dialog", dialog => dialog.accept());
      await demo.locator(testId("system-power-off")).click();
      await state(demo, "off");
      await image("power-off", demo);
      await demo.locator("#boot-retry").click();
      await state(demo);
      assert.match(await demo.locator("#identity-workspace").textContent(), /^demo-/);
      await demo.close();
    });

    await proof("Reset erases saved guest disk bytes and retains the Workspace draft", async () => {
      page.once("dialog", dialog => dialog.accept());
      const reloaded = page.waitForEvent("domcontentloaded");
      await page.locator(testId("system-reset-disk")).click();
      await reloaded;
      await state();
      await page.locator('[data-app-task=terminal]').click();
      await terminal('test ! -e /data/desktop-qualification && test "$(cat .desktop-lifecycle)" = desktop-draft && rm .desktop-lifecycle && printf "disk-reset:%s\\n" passed', "disk-reset:passed");
    });
  }

  if (scope === "hardware") {
    const hardware = await page.evaluate(async () => {
      const reports = await Promise.all([
        navigator.serial?.getPorts().then(result => result.length).catch(error => error.name),
        navigator.usb?.getDevices().then(result => result.length).catch(error => error.name),
        navigator.bluetooth?.getAvailability().catch(error => error.name),
        navigator.permissions.query({name:"camera"}).then(result => result.state).catch(error => error.name),
        navigator.permissions.query({name:"microphone"}).then(result => result.state).catch(error => error.name),
      ]);
      return {secureContext: isSecureContext, serial: {api: !!navigator.serial, previouslyGrantedPorts: reports[0]},
        usb: {api: !!navigator.usb, previouslyGrantedDevices: reports[1]},
        bluetooth: {api: !!navigator.bluetooth, availability: reports[2]},
        camera: {api: !!navigator.mediaDevices, permission: reports[3]},
        microphone: {api: !!navigator.mediaDevices, permission: reports[4]}};
    });
    run.hardware = hardware;
  }

  if (scope === "pause") {
    await proof("Same-tab pause resumes mounted FUSE and a retained Workspace draft", async () => {
      await page.locator('[data-app-task=terminal]').click();
      await terminal('printf "pause-fuse\\n" >.desktop-pause; cat .desktop-pause', "pause-fuse");
      await selectApp("system");
      await page.locator(testId("system-pause")).click();
      await state(page, "paused");
      await image("paused");
      await page.locator(testId("system-pause")).click();
      await state();
      await page.locator('[data-app-task=terminal]').click();
      await terminal('test "$(cat .desktop-pause)" = pause-fuse && rm .desktop-pause && printf "resumed:%s\\n" verified', "resumed:verified");
    });
  }
  assert.deepEqual(run.errors, []);
  run.status = "PASS";
} catch (error) {
  run.failure = error.stack;
  run.dom = (await page.locator("body").innerText({timeout: 3000}).catch(() => "")).slice(-9000);
  console.error(error.message);
  await image("failure").catch(() => {});
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  run.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, "result.json"), JSON.stringify(run, null, 2) + "\n");
  await chrome.close();
}
console.log("Evidence:", evidence);
