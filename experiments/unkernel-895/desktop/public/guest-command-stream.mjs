const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ESC = 27;
const BEL = 7;
const MAX_MARKER = 32 * 1024;

function join(left, right) {
  const data = new Uint8Array(left.length + right.length);
  data.set(left);
  data.set(right, left.length);
  return data;
}

function prefixLength(data, start, prefix) {
  const length = Math.min(prefix.length, data.length - start);
  for (let offset = 0; offset < length; offset++) {
    if (data[start + offset] !== prefix[offset]) return -1;
  }
  return length;
}

// OSC command markers can split across PTY frames. Everything else passes
// through without decoding, including arbitrary UTF-8 and TUI escape bytes.
export class CommandStream {
  #prefix;
  #pending = new Uint8Array();
  #commands = 0;
  #active;
  #start;
  #ready;
  #end;

  constructor(nonce, {start, end, ready}) {
    this.#prefix = encoder.encode(`\x1b]6973;${nonce};`);
    this.#start = start;
    this.#ready = ready;
    this.#end = end;
  }

  #marker(bytes) {
    const marker = decoder.decode(bytes);
    const delimiter = marker.indexOf(";");
    const kind = marker.slice(0, delimiter);
    const value = marker.slice(delimiter + 1);
    if (kind === "ready") {
      this.#ready?.({});
    } else if (kind === "start") {
      const command = value.replace(/%([\da-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      if (!command) return;
      this.#active = {commandId: ++this.#commands, time: performance.now()};
      this.#start({commandId: this.#active.commandId, command, startedAt: Date.now()});
    } else if (kind === "end" && this.#active && /^\d{1,3}$/.test(value)) {
      this.finish(Number(value));
    }
  }

  // Yield the display bytes in order so output credit can flow back out of
  // xterm before the next PTY frame is read.
  *push(chunk) {
    const data = this.#pending.length ? join(this.#pending, chunk) : chunk;
    this.#pending = new Uint8Array();
    let plain = 0;
    let scan = 0;
    while (scan < data.length) {
      const start = data.indexOf(ESC, scan);
      if (start < 0) break;
      const matched = prefixLength(data, start, this.#prefix);
      if (matched < 0) {
        scan = start + 1;
        continue;
      }
      const body = start + this.#prefix.length;
      const end = data.indexOf(BEL, body);
      if (matched < this.#prefix.length || (end < 0 && data.length - body <= MAX_MARKER)) {
        if (plain < start) yield data.subarray(plain, start);
        this.#pending = data.slice(start);
        return;
      }
      if (end < 0 || end - body > MAX_MARKER) {
        scan = start + 1;
        continue;
      }
      if (plain < start) yield data.subarray(plain, start);
      this.#marker(data.subarray(body, end));
      scan = end + 1;
      plain = scan;
    }
    if (plain < data.length) yield data.subarray(plain);
  }

  finish(exitCode) {
    if (!this.#active) return;
    const {commandId, time} = this.#active;
    this.#active = undefined;
    this.#end({commandId, exitCode, durationMs: performance.now() - time});
  }

  flush() {
    const data = this.#pending;
    this.#pending = new Uint8Array();
    return data;
  }
}
