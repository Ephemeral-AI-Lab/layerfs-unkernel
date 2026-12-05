import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const url = new URL(process.env.TERMINAL_URL ?? 'http://127.0.0.1:47670/');
const chromeBin = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const stamp = new Date().toISOString().replace(/[^\dTZ]/g, '-');
const evidence = join(root, 'evidence', `terminal-browser-${stamp}`);
const profile = await mkdtemp(join(tmpdir(), 'layerfs-terminal-browser-'));
const fixture = `acceptance-${Date.now().toString(36)}`;
const draft = `.${fixture}-draft`;
const publishBranch = process.env.TERMINAL_PUBLISH_BRANCH;
const publishProject = process.env.TERMINAL_PUBLISH_PROJECT ?? 'terminal-notes';
const scope = process.env.TERMINAL_TEST_SCOPE ?? 'acceptance';
assert.ok(['acceptance', 'reload'].includes(scope), 'TERMINAL_TEST_SCOPE must be acceptance or reload');
const run = {
  url: url.href,
  browser: null,
  scope,
  publishFixture: publishBranch ? { project: publishProject, branch: publishBranch } : null,
  startedAt: new Date().toISOString(),
  checks: [],
  console: [],
  failedRequests: [],
  failedResponses: [],
};
const deadline = performance.now() + 116_000;
let chrome;
let chromeLog;
let transport;
let page;
let phase = 'browser startup';

const activePane = '[data-testid="terminal-pane"]:not([hidden])';
const textInput = `${activePane} .xterm-helper-textarea`;
const activeTab = '[data-testid="terminal-tab"][aria-selected="true"]';
const historyPanel = '[data-testid="command-history"]';
const newTerminal = '[data-testid="new-terminal"]';

async function until(label, predicate, limit = 8000) {
  const expires = Math.min(deadline, performance.now() + limit);
  while (performance.now() < expires) {
    const result = await predicate();
    if (result) return result;
    await sleep(65);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function deferredTimeout(ms, message, resolve, reject) {
  const timer = setTimeout(() => reject(new Error(message)), ms);
  return {
    resolve: value => { clearTimeout(timer); resolve(value); },
    reject: error => { clearTimeout(timer); reject(error); }
  };
}

async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  const opened = new Promise((resolve, reject) => {
    const waiter = deferredTimeout(5000, 'Chrome CDP WebSocket did not open', resolve, reject);
    socket.addEventListener('open', waiter.resolve, { once: true });
    socket.addEventListener('error', () => waiter.reject(new Error('Chrome CDP WebSocket could not connect')), { once: true });
  });
  await opened;
  const pending = new Map();
  const events = new Set();
  let next = 0;
  socket.addEventListener('message', ({data}) => {
    const message = JSON.parse(data);
    if (typeof message.id === 'number') {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    for (const receive of events) receive(message);
  });
  socket.addEventListener('close', () => {
    for (const waiter of pending.values()) waiter.reject(new Error('Chrome CDP WebSocket closed'));
  });
  return {
    events,
    close: () => socket.close(),
    async call(method, params = {}, sessionId) {
      const id = ++next;
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, {
            method,
            ...deferredTimeout(9500, `CDP call timed out: ${method}`, resolve, reject),
          });
          socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
      } finally {
        pending.delete(id);
      }
    },
  };
}

const cdp = (method, params) => transport.call(method, params, page);

async function evaluate(fn, ...args) {
  const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function check(name, fn) {
  phase = name;
  const started = performance.now();
  try {
    const details = await fn();
    run.checks.push({ name, ok: true, wallMs: Math.round(performance.now() - started), details });
    console.log(`PASS ${name}`);
  } catch (error) {
    run.checks.push({ name, ok: false, wallMs: Math.round(performance.now() - started), detail: error.message });
    throw error;
  }
}

function onBrowserEvent(event) {
  if (event.sessionId !== page) return;
  const {method, params} = event;
  if (method === 'Runtime.consoleAPICalled' && ['warning', 'error', 'assert'].includes(params.type)) {
    run.console.push({ type: params.type, text: params.args.map(arg => arg.value ?? arg.description).join(' ') });
  }
  if (method === 'Runtime.exceptionThrown') {
    run.console.push({
      type: 'exception',
      text: params.exceptionDetails.exception?.description ?? params.exceptionDetails.text,
    });
  }
  if (method === 'Network.loadingFailed' && !params.canceled) {
    run.failedRequests.push({ error: params.errorText, type: params.type, blockedReason: params.blockedReason });
  }
  if (method === 'Network.responseReceived' && params.response.status >= 400) {
    run.failedResponses.push({ url: params.response.url, status: params.response.status });
  }
}

async function click(selector, contains = '') {
  const point = await until(`click target ${selector} ${contains}`, () => evaluate((sel, text) => {
    const node = [...document.querySelectorAll(sel)].find(item => {
      const bounds = item.getBoundingClientRect();
      return bounds.width && bounds.height && !item.disabled && (item.textContent || '').includes(text);
    });
    if (!node) return null;
    node.scrollIntoView({block: 'nearest', inline: 'nearest'});
    const bounds = node.getBoundingClientRect();
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  }, selector, contains));
  await cdp('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
}

async function key(name, code, keyCode, modifiers = 0, content) {
  const common = { key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
  await cdp('Input.dispatchKeyEvent', {
    ...common, type: 'keyDown', ...(content ? {text: content, unmodifiedText: content} : {}),
  });
  await cdp('Input.dispatchKeyEvent', { ...common, type: 'keyUp' });
}

const enter = () => key('Enter', 'Enter', 13, 0, '\r');
const type = text => cdp('Input.insertText', {text});

function focusedTerminal() {
  return evaluate(selector => document.querySelector(selector) === document.activeElement, textInput);
}

async function terminalInput(command) {
  await until('keyboard focus in the active PTY', focusedTerminal);
  await type(command);
  await enter();
}

function terminalText() {
  return evaluate(selector => {
    const pane = [...document.querySelectorAll(selector)].find(node => node.getBoundingClientRect().width);
    if (!pane) return '';
    const rows = pane.querySelector('.xterm-rows');
    return (rows ?? pane).innerText ?? '';
  }, activePane);
}

function waitOutput(line, limit = 8000) {
  return until(`Linux output ${line}`, async () => (await terminalText()).includes(line), limit);
}

function currentTab() {
  return evaluate(selector => document.querySelector(selector)?.textContent?.trim() ?? '', activeTab);
}

function terminalTabReady(workspace) {
  return evaluate((selector, name) => {
    const tab = document.querySelector(selector);
    return tab?.textContent.includes(name) && tab.closest('.tab-shell')?.dataset.status === 'ready';
  }, activeTab, workspace);
}

function locateHistory(line) {
  return evaluate(command => {
    const row = [...document.querySelectorAll('[data-testid="command-row"]')].find(item =>
      item.querySelector('[data-testid="command-text"]')?.textContent.trim() === command
    );
    if (!row) return null;
    const status = row.querySelector('[data-testid="command-result"]');
    const timer = row.querySelector('[data-testid="command-duration"]');
    return {
      result: status?.textContent.trim() ?? '',
      displayDuration: timer?.textContent.trim() ?? '',
      durationMs: row.getAttribute('data-duration-ms') ?? timer?.getAttribute('data-duration-ms'),
      exitCode: row.getAttribute('data-exit-code') ?? status?.getAttribute('data-exit-code'),
    };
  }, line);
}

function waitHistory(command, code) {
  return until(`history for ${command} reports exit ${code}`, async () => {
    const meta = await locateHistory(command);
    if (!meta) return false;
    if (meta.exitCode !== null && meta.exitCode !== undefined) {
      return Number(meta.exitCode) === code ? meta : false;
    }
    return new RegExp(`\\bexit(?:\\s+code)?[\\s:]+${code}\\b`, 'i').test(meta.result) ? meta : false;
  });
}

function duration(meta) {
  if (meta.durationMs !== null && meta.durationMs !== undefined) return Number(meta.durationMs);
  if (meta.displayDuration.includes(':')) {
    return meta.displayDuration.split(':').reduce((a, b) => 60 * a + Number(b), 0) * 1000;
  }
  const [value, unit] = meta.displayDuration.trim().split(/\s+/);
  if (unit === 'ms') return Number(value);
  if (unit === 's' || unit === 'sec') return Number(value) * 1000;
  return NaN;
}

async function screenshot(name) {
  const result = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
  const dest = join(evidence, name);
  await writeFile(dest, Buffer.from(result.data, 'base64'));
  return dest;
}

function pick(selector, value) {
  return until(`option ${value} in ${selector}`, () => evaluate((sel, choice) => {
    const control = document.querySelector(sel);
    if (!control || ![...control.options].some(option => option.value === choice)) return false;
    control.value = choice;
    control.dispatchEvent(new Event('change', {bubbles: true}));
    return true;
  }, selector, value));
}

async function createTerminal(workspace, expectedCount, selection = {}) {
  await click(newTerminal);
  if (selection.project) await pick('#new-project', selection.project);
  if (selection.branch) await pick('#new-branch', selection.branch);
  const field = '#new-terminal-dialog #new-workspace';
  await until('New Terminal Workspace input', () => evaluate(selector => {
    const input = document.querySelector(selector);
    if (!input || !input.getBoundingClientRect().width) return false;
    input.focus();
    input.select();
    return true;
  }, field));
  await type(workspace);
  const actual = await evaluate(selector => document.querySelector(selector).value, field);
  assert.equal(actual, workspace);
  await click('[data-testid="open-terminal"]');
  await until(`${expectedCount} terminal tabs`, () => evaluate(count =>
    document.querySelectorAll('[data-testid="terminal-tab"]').length === count, expectedCount));
  await until(`terminal ${workspace} ready`, async () => await terminalTabReady(workspace) && await focusedTerminal(), 12_000);
}

function waitTabCount(count) {
  return until(`${count} terminal tabs`, () => evaluate(expected =>
    document.querySelectorAll('[data-testid="terminal-tab"]').length === expected, count));
}

async function selectTab(label) {
  await click('[data-testid="terminal-tab"]', label);
  await until(`terminal ${label} selected and focused`, async () =>
    (await currentTab()) === label && await focusedTerminal());
}

async function waitStatus(pattern, limit = 8000) {
  return until(`status ${pattern}`, async () => {
    const status = await evaluate(() => {
      const node = document.querySelector('#status-message');
      return { text: node?.textContent ?? '', error: node?.dataset.error === 'true' };
    });
    if (status.error) throw new Error(status.text);
    return pattern.test(status.text) ? status.text : false;
  }, limit);
}

async function publish(message) {
  await click('[data-testid="commit-workspace"]');
  await until('Commit message input focused', () => evaluate(() => document.activeElement?.id === 'commit-message'));
  await type(message);
  await click('[data-testid="confirm-commit"]');
  return waitStatus(/^Commit .* Committed(?:\s|$)/i, 18_000);
}

async function assertReady() {
  await until('app ready', async () => {
    const state = await evaluate(() => {
      const message = document.querySelector('#status-message');
      return {
        ready: document.body?.dataset.state === 'ready',
        error: message?.dataset.error === 'true' ? message.textContent : null,
      };
    });
    if (state.error) throw new Error(state.error);
    return state.ready;
  }, 52_000);
  await until('keyboard focus in the default PTY', focusedTerminal, 7000);
}

async function recoverAfterReload() {
  const firstTab = await currentTab();
  const before = `printf 'terminal-reload:%s\\n' retained > ${draft}; cat ${draft}`;
  await terminalInput(before);
  await waitOutput('terminal-reload:retained');
  await waitHistory(before, 0);
  const previousDocument = await evaluate(() => {
    const identity = String(performance.timeOrigin);
    document.documentElement.dataset.reloadProbe = identity;
    return identity;
  });
  await cdp('Page.reload', {ignoreCache: true});
  const newDocument = await until('a new document in the same Chrome profile and origin', () => evaluate((before, origin) => {
    if (location.origin !== origin || document.documentElement?.dataset.reloadProbe === before) return false;
    const after = String(performance.timeOrigin);
    return after !== before ? after : false;
  }, previousDocument, url.origin), 12_000);
  await assertReady();
  assert.equal(await currentTab(), firstTab);
  const reopened = await waitStatus(/ reopened$/i);
  const verify = `cmp -s ${draft} <(printf 'terminal-reload:%s\\n' retained) && printf 'terminal-reload:%s\\n' verified`;
  await terminalInput(verify);
  await waitOutput('terminal-reload:verified');
  await waitHistory(verify, 0);
  const capture = await screenshot('reload-recovered.png');
  const cleanup = `rm -f -- ${draft}`;
  await terminalInput(cleanup);
  await waitHistory(cleanup, 0);
  return { tab: firstTab, previousDocument, newDocument, reopened, capture };
}

try {
  await mkdir(evidence, { recursive: true });
  chromeLog = await open(join(evidence, 'chrome.stderr.log'), 'w');
  chrome = spawn(chromeBin, [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    'about:blank',
  ], { stdio: ['ignore', chromeLog.fd, chromeLog.fd] });
  chrome.on('error', error => { run.chromeStartError = error.message; });
  const endpoint = await until('Chrome DevTools URL', async () => {
    if (run.chromeStartError) throw new Error(run.chromeStartError);
    if (chrome.exitCode !== null) throw new Error(`Chrome exited ${chrome.exitCode}`);
    const activePort = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    const [port, path] = activePort.trim().split('\n');
    return port && path ? `ws://127.0.0.1:${port}${path}` : '';
  }, 12_000);
  transport = await connect(endpoint);
  run.browser = (await transport.call('Browser.getVersion')).product;
  const targets = await transport.call('Target.getTargets');
  const target = targets.targetInfos.find(item => item.type === 'page' && item.url === 'about:blank');
  assert.ok(target, 'no Chrome page target');
  ({sessionId: page} = await transport.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
  transport.events.add(onBrowserEvent);
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const opened = await cdp('Page.navigate', {url: url.href});
  assert.ok(!opened.errorText, opened.errorText);

  let firstLabel;
  await check('Chrome boots a real Linux Workspace terminal', async () => {
    await assertReady();
    assert.equal(await evaluate(() => self.crossOriginIsolated), true, 'guest page lacks cross-origin isolation');
    firstLabel = await currentTab();
    assert.ok(firstLabel.length > 0, 'first terminal has no Workspace tab label');
    await terminalInput("test \"$(uname -s)\" = Linux && printf 'guest-kernel:%s\\n' Linux");
    await waitOutput('guest-kernel:Linux');
    await terminalInput("case $(stat -f -c %T .) in fuse*) printf 'guest-mounted:%s\\n' FUSE;; esac");
    await waitOutput('guest-mounted:FUSE');
    return { initialWorkspaceTab: firstLabel, kernel: 'Linux', workingDirectoryFilesystem: 'FUSE' };
  });

  if (scope === 'reload') {
    await check('same-profile page reload restores exact uncommitted Workspace bytes', recoverAfterReload);
  } else {
    await check('streaming displays a live command and elapsed time', async () => {
      const command = "printf 'terminal-stream:%s\\n' begin; sleep 2; printf 'terminal-stream:%s\\n' end";
      await terminalInput(command);
      const started = await until('first output before completion', async () => {
        const output = await terminalText();
        const meta = await locateHistory(command);
        assert.ok(!output.includes('terminal-stream:end'), 'last line appeared before a running sample');
        return output.includes('terminal-stream:begin') && /running/i.test(meta?.result ?? '') ? meta : null;
      }, 7000);
      const ticked = await until('live elapsed display advances', async () => {
        const meta = await locateHistory(command);
        return meta && /running/i.test(meta.result) && duration(meta) >= 250 ? meta : false;
      }, 1600);
      const screenshotPath = await screenshot('desktop-streaming.png');
      await waitOutput('terminal-stream:end');
      const meta = await waitHistory(command, 0);
      const ms = duration(meta);
      assert.ok(Number.isFinite(ms) && ms >= 1850, `expected elapsed time of at least 1850 ms, received ${JSON.stringify(meta)}`);
      return { streaming: started, elapsedUpdate: ticked, completed: meta, elapsedMs: ms, screenshot: screenshotPath };
    });

    await check('Bash line editing and exit codes use real PTY input', async () => {
      await type("printf 'terminal-edit:%s\\n' LinuxX");
      await key('Backspace', 'Backspace', 8);
      await enter();
      await waitOutput('terminal-edit:Linux');
      assert.ok(!(await terminalText()).split('\n').includes('terminal-edit:LinuxX'), 'Backspace did not edit the command');
      const failed = "sh -c 'exit 7'";
      await terminalInput(failed);
      return waitHistory(failed, 7);
    });

    await check('Ctrl+C interrupts a foreground Linux process', async () => {
      const command = "printf 'terminal-int:%s\\n' waiting; sleep 12; printf 'terminal-int:%s\\n' unexpected";
      await terminalInput(command);
      await waitOutput('terminal-int:waiting');
      await key('c', 'KeyC', 67, 2);
      const meta = await waitHistory(command, 130);
      assert.ok(!(await terminalText()).includes('terminal-int:unexpected'), 'interrupted command continued running');
      const restored = "printf 'terminal-int:%s\\n' recovered";
      await terminalInput(restored);
      await waitOutput('terminal-int:recovered');
      return meta;
    });

    await check('alternate terminal screen restores the shell buffer', async () => {
      const command = "printf '\\033[?1049h\\033[Hterminal-alt:%s\\n' active; sleep 2; printf '\\033[?1049l'; printf 'terminal-alt:%s\\n' restored";
      await terminalInput(command);
      await waitOutput('terminal-alt:active');
      assert.ok(!(await terminalText()).includes('terminal-int:recovered'), 'alternate screen kept the normal buffer visible');
      await waitOutput('terminal-alt:restored');
      assert.ok(!(await terminalText()).includes('terminal-alt:active'), 'alternate buffer stayed visible');
      return waitHistory(command, 0);
    });

    await check('separate Workspaces isolate drafts and terminal tabs keep their buffers', async () => {
      await terminalInput(`printf 'terminal-draft:%s\\n' A > ${draft}; cat ${draft}`);
      await waitOutput('terminal-draft:A');
      await createTerminal(fixture, 2);
      await terminalInput(`test ! -e ${draft} && printf 'terminal-draft:%s\\n' absent`);
      await waitOutput('terminal-draft:absent');
      await terminalInput(`printf 'terminal-draft:%s\\n' B > ${draft}; cat ${draft}`);
      await waitOutput('terminal-draft:B');
      await click('[data-testid="terminal-tab"]', firstLabel);
      await until('first terminal selected', async () => (await currentTab()) === firstLabel);
      assert.equal(await focusedTerminal(), true, 'tab switch did not return focus to the Bash terminal');
      assert.ok((await terminalText()).includes('terminal-draft:A'), 'first terminal did not preserve its prior buffer');
      const verify = `test "$(cat ${draft})" = terminal-draft:A && printf 'terminal-draft:%s\\n' verified`;
      await terminalInput(verify);
      await waitOutput('terminal-draft:verified');
      return { firstTab: firstLabel, secondTab: fixture };
    });

    await check('a second Bash PTY can share a mounted Workspace', async () => {
      await createTerminal(fixture, 3);
      const verify = `test "$(cat ${draft})" = terminal-draft:B && printf 'terminal-shared:%s\\n' saw-sibling`;
      await terminalInput(verify);
      await waitOutput('terminal-shared:saw-sibling');
      assert.ok(!(await terminalText()).includes('terminal-draft:absent'), 'new PTY inherited sibling scrollback');
      await click('.tab-shell.active [data-testid="close-terminal"]');
      await waitTabCount(2);
      await until('sibling PTY remains active after close', async () => await terminalTabReady(fixture) && await focusedTerminal());
      await terminalInput(`test "$(cat ${draft})" = terminal-draft:B && printf 'terminal-shared:%s\\n' survived-close`);
      await waitOutput('terminal-shared:survived-close');
      await terminalInput(`rm -f -- ${draft}`);
      await click('[data-testid="terminal-tab"]', firstLabel);
      await until('first terminal selected after sharing', async () => (await currentTab()) === firstLabel);
      await terminalInput(`test -f ${draft} && printf 'terminal-shared:%s\\n' source-intact`);
      await waitOutput('terminal-shared:source-intact');
      return { sharedWorkspace: fixture, terminals: 3 };
    });

    if (publishBranch) {
      await check('Commit and Update share exact bytes while retaining a private draft', async () => {
        const author = `${fixture}-publish`;
        const reviewer = `${fixture}-review`;
        const publicFile = `${draft}-published`;
        const localFile = `${draft}-private`;
        const selection = { project: publishProject, branch: publishBranch };
        await createTerminal(author, 3, selection);
        await terminalInput(`printf 'terminal-publish:%s\\n' initial > ${publicFile}; printf 'terminal-publish:%s\\n' initial > ${localFile}; printf 'terminal-publish:%s\\n' seeded`);
        await waitOutput('terminal-publish:seeded');
        const seeded = await publish('Seed two distinct Chrome acceptance files');
        await createTerminal(reviewer, 4, selection);
        await terminalInput(`printf 'terminal-publish:%s\\n' local > ${localFile}; test "$(cat ${publicFile})" = terminal-publish:initial && printf 'terminal-publish:%s\\n' old-file`);
        await waitOutput('terminal-publish:old-file');

        await selectTab(author);
        await terminalInput(`printf 'terminal-publish:%s\\n' exact > ${publicFile}; cat ${publicFile}`);
        await waitOutput('terminal-publish:exact');
        const committed = await publish('Chrome terminal acceptance');
        assert.notEqual(committed, seeded, 'second Commit did not advance the Branch');

        await selectTab(reviewer);
        await terminalInput(`test "$(cat ${publicFile})" = terminal-publish:initial && printf 'terminal-publish:%s\\n' still-pinned`);
        await waitOutput('terminal-publish:still-pinned');
        await click('[data-testid="update-workspace"]');
        const updated = await waitStatus(/^Update .* Updated(?:\s|$)/i, 18_000);
        await terminalInput(`cmp -s ${publicFile} <(printf 'terminal-publish:%s\\n' exact) && cmp -s ${localFile} <(printf 'terminal-publish:%s\\n' local) && printf 'terminal-publish:%s\\n' both-preserved && cat ${publicFile} ${localFile}`);
        await waitOutput('terminal-publish:both-preserved');
        await waitOutput('terminal-publish:exact');
        await waitOutput('terminal-publish:local');
        const capture = await screenshot('desktop-update.png');

        await selectTab(author);
        await click('[data-testid="unmount-workspace"]');
        const unmounted = await waitStatus(/^Unmounted /i, 12_000);
        await waitTabCount(3);
        await selectTab(firstLabel);
        return { seeded, committed, updated, unmounted, selection, publicFile, localFile, capture };
      });
    }

    await check('command history can collapse for terminal-only mode', async () => {
      const visible = () => evaluate(selector => {
        const panel = document.querySelector(selector);
        return !!panel && panel.getClientRects().length > 0;
      }, historyPanel);
      assert.equal(await visible(), true, 'history panel not visible initially');
      await click('[data-testid="toggle-history"]');
      await until('history is collapsed', async () => !await visible());
      assert.ok((await terminalText()).includes('terminal-draft:verified'), 'terminal lost its contents');
      await click('[data-testid="toggle-history"]');
      await until('history is expanded', visible);
      return screenshot('desktop-terminal.png');
    });

    await check('narrow desktop preserves terminal and keyboard access', async () => {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 812, deviceScaleFactor: 1, mobile: true });
      await sleep(250);
      const layout = await evaluate((pane, button) => {
        const root = document.documentElement;
        const target = document.querySelector(pane)?.getBoundingClientRect();
        const action = document.querySelector(button)?.getBoundingClientRect();
        return {
          screen: root.clientWidth, documentWidth: root.scrollWidth,
          terminalWidth: target?.width ?? 0, terminalHeight: target?.height ?? 0,
          controlLeft: action?.left ?? -1, controlRight: action?.right ?? -1,
        };
      }, activePane, newTerminal);
      assert.ok(layout.documentWidth <= layout.screen + 1, `viewport overflow: ${JSON.stringify(layout)}`);
      assert.ok(layout.terminalWidth > 200 && layout.terminalHeight > 100, `terminal frame too small: ${JSON.stringify(layout)}`);
      assert.ok(layout.controlLeft >= 0 && layout.controlRight <= layout.screen + 1, `New Terminal inaccessible: ${JSON.stringify(layout)}`);
      await click(`${activePane} .xterm`);
      await until('terminal keyboard focus on narrow display', focusedTerminal);
      await terminalInput("printf 'terminal-narrow:%s\\n' OK");
      await waitOutput('terminal-narrow:OK');
      const capture = await screenshot('narrow-terminal.png');
      await terminalInput(`rm -f -- ${draft}`);
      return { layout, screenshot: capture };
    });
  }

  await check('browser console stays free of errors', async () => {
    const errors = run.console.filter(item => item.type !== 'warning');
    assert.deepEqual(errors, []);
    const failedAssets = run.failedResponses.filter(item => !item.url.endsWith('/favicon.ico'));
    assert.deepEqual(failedAssets, []);
    return { warnings: run.console.length, failedRequests: run.failedRequests, failedResponses: run.failedResponses };
  });
  run.ok = true;
} catch (error) {
  run.ok = false;
  run.failure = { phase, message: error.message, stack: error.stack };
  console.error(`FAIL ${phase}: ${error.message}`);
  if (page) {
    try {
      run.failure.screenshot = await screenshot('failure.png');
      run.failure.dom = await evaluate(() => document.body.innerText.slice(0, 6500));
    } catch (captureError) {
      run.failure.captureError = captureError.message;
    }
  }
} finally {
  run.finishedAt = new Date().toISOString();
  await writeFile(join(evidence, 'result.json'), JSON.stringify(run, null, 2) + '\n');
  if (chrome && chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    if (transport) await transport.call('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(1800)]);
    if (chrome.exitCode === null) {
      chrome.kill();
      await Promise.race([exited, sleep(1600)]);
    }
    if (chrome.exitCode === null) {
      chrome.kill('SIGKILL');
      await Promise.race([exited, sleep(1000)]);
    }
  }
  transport?.close();
  await chromeLog?.close();
  await rm(profile, { recursive: true, force: true });
}
console.log(`Evidence: ${evidence}`);
if (!run.ok) process.exitCode = 1;
