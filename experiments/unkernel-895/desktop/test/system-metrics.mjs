import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "/usr/local/lib/node_modules/playwright/index.mjs");
const url = new URL(process.env.DESKTOP_URL ?? "http://127.0.0.1:47672/");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const evidence = join(dirname(dirname(fileURLToPath(import.meta.url))), "evidence", "system-metrics-" + stamp);
await mkdir(evidence, { recursive: true });

const terminal = '[data-testid="terminal-pane"]:not([hidden])';
const run = { url: url.href, chrome: null, status: "FAIL", samples: {}, errors: [] };
const chrome = await chromium.launch({ channel: "chrome" });
const context = await chrome.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
run.chrome = chrome.version();
page.on("pageerror", error => run.errors.push(error.message));

function toMiB(amount, unit) {
  const multiplier = { KiB: 1 / 1024, MiB: 1, GiB: 1024 };
  return Number(amount) * multiplier[unit];
}

async function measurement() {
  const display = await page.evaluate(() => {
    const value = key => document.querySelector('[data-testid="system-metric-' + key + '"]')?.textContent;
    return { cpu: value("cpu"), memory: value("memory"), allocation: value("allocated") };
  });
  const cpu = /^(\d+(?:\.\d+)?)% · (\d+) active \/ (\d+) configured$/.exec(display.cpu);
  const memory = /^(\d+(?:\.\d+)?) (KiB|MiB|GiB) \/ (\d+(?:\.\d+)?) (KiB|MiB|GiB)$/.exec(display.memory);
  const allocation = /^(\d+) MiB allocated \/ (\d+) MiB configured$/.exec(display.allocation);
  if (!cpu || !memory || !allocation) return null;
  const readings = {
    cpuPercent: Number(cpu[1]),
    activeCpus: Number(cpu[2]),
    configuredCpus: Number(cpu[3]),
    usedMiB: toMiB(memory[1], memory[2]),
    usableMiB: toMiB(memory[3], memory[4]),
    allocatedMiB: Number(allocation[1]),
    configuredMiB: Number(allocation[2]),
  };
  assert.ok(readings.cpuPercent >= 0 && readings.cpuPercent <= 100, display.cpu);
  assert.ok(readings.activeCpus > 0 && readings.activeCpus <= readings.configuredCpus, display.cpu);
  assert.ok(readings.usedMiB > 0 && readings.usedMiB <= readings.usableMiB, display.memory);
  assert.ok(readings.usableMiB <= readings.allocatedMiB + 1, JSON.stringify(display));
  assert.ok(readings.allocatedMiB <= readings.configuredMiB, display.allocation);
  return readings;
}

async function waitForMeasurement(label, accept, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    const current = await measurement();
    if (current) {
      last = current;
      if (accept(current)) return current;
    }
    await page.waitForTimeout(250);
  }
  throw new Error("Timed out waiting for " + label + ". Last reading " + JSON.stringify(last));
}

async function waitForGuestOutput(line) {
  await page.waitForFunction(({ terminal, line }) => Array.from(document.querySelectorAll(terminal + " .xterm-rows > div"))
    .some(row => row.textContent.trim() === line), { terminal, line }, { timeout: 15_000 });
}

try {
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  await page.locator('body[data-state="ready"]').waitFor({ timeout: 55_000 });
  await page.locator("#desktop-runtime").click();
  await page.getByTestId("system-app").waitFor();
  const idle = await waitForMeasurement("valid idle CPU and memory", reading => reading.cpuPercent < 25);
  run.samples.idle = idle;

  await page.locator('[data-app-task="terminal"]').click();
  await page.locator(terminal + " .xterm").click({ position: { x: 10, y: 20 } });
  // Write to each page by constructing 64 MiB of text, then keep the same process
  // CPU-bound for eight seconds inside the disposable browser guest.
  const workload = "perl -e '$held = \"x\" x (64 * 1024 * 1024); $| = 1; print \"system-probe:allocated\\n\"; $until = time + 8; 1 while time < $until; print \"system-probe:released\\n\"'";
  await page.keyboard.insertText(workload);
  await page.keyboard.press("Enter");
  await waitForGuestOutput("system-probe:allocated");
  await page.locator("#desktop-runtime").click();

  // Allow headroom for ordinary fluctuations in both browser and guest sampling.
  const loaded = await waitForMeasurement("a visible CPU and memory increase during guest load", current =>
    current.cpuPercent >= idle.cpuPercent + 10 && current.usedMiB >= idle.usedMiB + 32);
  run.samples.loaded = loaded;
  await page.screenshot({ path: join(evidence, "system-loaded.png") });

  await waitForGuestOutput("system-probe:released");
  run.samples.recovered = await waitForMeasurement("CPU and memory settling after the guest process exits", current =>
    current.cpuPercent <= idle.cpuPercent + 5 && current.usedMiB <= idle.usedMiB + 24);
  assert.deepEqual(run.errors, []);
  run.status = "PASS";
  console.table(run.samples);
} catch (error) {
  run.failure = error.stack;
  await page.screenshot({ path: join(evidence, "failure.png"), timeout: 3_000 }).catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await writeFile(join(evidence, "result.json"), JSON.stringify(run, null, 2) + "\n");
  await context.close();
  await chrome.close();
  console.log("Evidence:", evidence);
}
