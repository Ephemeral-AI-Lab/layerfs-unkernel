import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromeCheck } from "./preview-chrome.mjs";

const browser = '#desktop-shortcuts [data-open-app="browser"]';
const terminalTask = "#terminal-task";
const browserTask = '[data-app-task="browser"]';
const test = id => `[data-testid="browser-preview-${id}"]`;
const token = randomBytes(8).toString("hex");

await chromeCheck("preview", async ({run, evaluate, click, command, termText, waitFor, setWidth, screenshot, check}) => {
  await check("Browser opens with no graphical runtime request", async () => {
    await click(browser);
    await waitFor("Preview form", () => evaluate(selector => Boolean(document.querySelector(selector)), test("start")));
    assert.equal(run.requests.some(url => url.includes("/wland/")), false);
    return screenshot("window.png");
  });
  await check("unserved guest port shows its failure and allows recovery", async () => {
    await evaluate(selector => { document.querySelector(selector).value = "http://localhost:32198/"; }, test("address"));
    await click(test("go"));
    const status = await waitFor("loopback connection error", () => evaluate(selector => {
      const element = document.querySelector(selector);
      return element.dataset.error === "true" && element.textContent;
    }, test("status")));
    assert.match(status, /guest loopback/);
    return status;
  });
  await check("managed HTTP server serves Bash edits from LayerFS, on the isolated preview origin", async () => {
    await click(terminalTask);
    await evaluate(() => {
      window.previewMessages = [];
      window.addEventListener("message", event => {
        if (event.origin === `http://localhost:${location.port}` && typeof event.data === "string") {
          window.previewMessages.push({value: event.data, origin: event.origin});
        }
      });
    });
    const write = (revision) => command(`printf '%s' '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>LayerFS fixture</title><style>body{padding:1.2rem;background:#f5f2e8;color:#173444;font:1rem system-ui}h1{color:#226756}</style><h1>LayerFS Workspace site</h1><p>Guest HTTP revision ${revision}</p><script>top.postMessage("${token}-${revision}", "*")</script><script type="module" src="/probe.mjs"></script>' > index.html; printf '%s' 'top.postMessage("${token}-linked", "*")' > probe.mjs; printf 'preview:%s\\n' written`);
    await write(1);
    await waitFor("fixture write", async () => (await termText()).includes("preview:written"));
    await click(browserTask);
    await click(test("start"));
    const revision = wanted => waitFor("guest document revision " + wanted, () =>
      evaluate(value => window.previewMessages.find(message => message.value === value), token + "-" + wanted), 15_000);
    const first = await revision(1);
    assert.equal(new URL(first.origin).hostname, "localhost");
    await waitFor("linked Workspace JavaScript module", () => evaluate(value =>
      window.previewMessages.find(message => message.value === value), token + "-linked"), 8500);
    await click(terminalTask);
    await write(2);
    await waitFor("second fixture write", async () => (await termText()).split("preview:written").length >= 3);
    await click(browserTask);
    await click(test("reload"));
    const actual = await revision(2);
    assert.equal(actual.origin, first.origin);
    const address = await evaluate(selector => document.querySelector(selector).value, test("address"));
    const desktop = await screenshot("desktop.png");
    await setWidth(390, 844);
    const narrow = await screenshot("narrow.png");
    assert.equal(await evaluate(() => document.documentElement.scrollWidth), 390);
    return {address, origin: actual.origin, revision: 2, desktop, narrow};
  });
  await check("managed Preview keeps Workspace mounted while serving", async () => {
    await setWidth(1440, 900);
    await click(terminalTask);
    await click('[data-testid="unmount-workspace"]');
    const status = await waitFor("retained Workspace lease", () => evaluate(() => {
      const element = document.querySelector("#status-message");
      return element.dataset.error === "true" && /before unmounting/.test(element.textContent) && element.textContent;
    }));
    await click(browserTask);
    return status;
  });
  await check("stopping closes the process and clears the preview", async () => {
    await click(test("stop"));
    await waitFor("server stop", () => evaluate(selector => document.querySelector(selector).textContent.includes("stopped"), test("status")));
    assert.equal(await evaluate(selector => document.querySelector(selector).hidden, test("frame")), true);
    await click(test("go"));
    await waitFor("guest server port closes", () => evaluate(selector =>
      document.querySelector(selector).textContent.includes("ECONNREFUSED"), test("status")));
  });
  await check("manual guest port attaches to a server launched from Bash", async () => {
    await setWidth(1440, 900);
    await click(terminalTask);
    await command("/run/layerfs-terminal/preview-server > /tmp/layerfs-dev.log & server=$!; for i in {1..40}; do read -r ready port < /tmp/layerfs-dev.log && break; sleep .05; done; printf 'dev-port:%s\\n' \"$port\"");
    const port = await waitFor("the Bash server's actual guest port", async () =>
      /dev-port:(\d{1,5})/.exec(await termText())?.[1]);
    await click(browserTask);
    await evaluate((selector, port) => { document.querySelector(selector).value = `http://localhost:${port}/`; }, test("address"), port);
    await click(test("go"));
    await waitFor("guest manual port response", () => evaluate((selector, port) =>
      document.querySelector(selector).textContent.includes(`Guest port ${port} · HTTP 200`), test("status"), port));
    await click(terminalTask);
    await command("kill \"$server\"; wait \"$server\" 2>/dev/null; printf 'preview:%s\\n' released");
    await waitFor("Bash server cleanup", async () => (await termText()).includes("preview:released"));
    return {port};
  });
});
