import { Terminal } from "/vendor/xterm/xterm.mjs";
import { FitAddon } from "/vendor/xterm/addon-fit.mjs";

let sequence = 0;

export function createExtraPty(client, host, options, theme) {
  const id = "app-pty-" + ++sequence;
  const terminal = new Terminal({
    cursorBlink: true, fontSize: 13, lineHeight: 1.15, scrollback: 3000,
    fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace', theme,
  });
  const addon = new FitAddon();
  terminal.loadAddon(addon);
  terminal.open(host);
  let running = false;
  let disposed = false;

  const dimensions = () => ({cols: terminal.cols, rows: terminal.rows});
  const fit = () => {
    if (!disposed && host.clientWidth && host.clientHeight) addon.fit();
  };
  const write = data => { if (running) client.input(id, data); };
  const output = ({detail}) => {
    if (!disposed && detail.id === id) terminal.write(detail.data, detail.defer());
  };
  const exited = ({detail}) => { if (detail.id === id) running = false; };
  client.addEventListener("output", output);
  client.addEventListener("exit", exited);
  terminal.onData(write);
  terminal.onBinary(data => write(Uint8Array.from(data, char => char.charCodeAt(0))));
  terminal.onResize(size => { if (running) client.resize(id, size); });
  fit();
  const ready = client.open({...options, id, ...dimensions()}).then(reply => {
    if (!disposed) {
      running = true;
      client.resize(id, dimensions());
    }
    return reply;
  });
  ready.catch(() => {});

  return {
    id, terminal, ready, fit,
    focus: () => { if (!disposed) terminal.focus(); },
    async close() {
      if (disposed) return;
      disposed = true;
      running = false;
      client.removeEventListener("output", output);
      client.removeEventListener("exit", exited);
      terminal.dispose();
      await client.close(id);
    },
  };
}
