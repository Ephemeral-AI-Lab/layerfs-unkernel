export class GuestClient extends EventTarget {
  #worker;
  #requests = new Map();
  #sequence = 0;
  #failure;

  constructor() {
    super();
    this.#worker = new Worker(new URL("./guest-worker.mjs", import.meta.url), {
      type: "module",
      name: "LayerFS guest",
    });
    this.#worker.addEventListener("message", ({data}) => this.#receive(data));
    this.#worker.addEventListener("error", (event) => {
      this.#crash(new Error(event.message || "The guest worker stopped."));
    });
    this.#worker.addEventListener("messageerror", () => {
      this.#crash(new Error("The guest worker sent an unreadable message."));
    });
  }

  #crash(error) {
    this.#failure = error;
    for (const {reject} of this.#requests.values()) reject(error);
    this.#requests.clear();
    this.dispatchEvent(new CustomEvent("status", {
      detail: {message: error.message, error: true, stage: "halted"},
    }));
  }

  #receive(message) {
    if (message.event) {
      const {event, detail} = message;
      if (event === "output") {
        let deferred = false;
        let acknowledged = false;
        const ack = () => {
          if (acknowledged) return;
          acknowledged = true;
          this.#worker.postMessage({operation: "ack", id: detail.id, bytes: detail.data.byteLength});
        };
        detail.defer = () => {
          deferred = true;
          return ack;
        };
        this.dispatchEvent(new CustomEvent(event, {detail}));
        if (!deferred) ack();
      } else {
        this.dispatchEvent(new CustomEvent(event, {detail}));
      }
      return;
    }
    const request = this.#requests.get(message.request);
    if (!request) return;
    this.#requests.delete(message.request);
    if (message.error) {
      const {code, detail, message: text} = message.error;
      request.reject(Object.assign(new Error(text), {code, detail}));
    } else {
      request.resolve(message.value);
    }
  }

  #call(operation, ...args) {
    if (this.#failure) return Promise.reject(this.#failure);
    const request = ++this.#sequence;
    const {promise, resolve, reject} = Promise.withResolvers();
    this.#requests.set(request, {resolve, reject});
    this.#worker.postMessage({request, operation, args});
    return promise;
  }

  request(operation, ...args) { return this.#call(operation, ...args); }

  destroy() {
    this.#worker.terminate();
    this.#failure = new Error("The Linux guest is powered off.");
    for (const {reject} of this.#requests.values()) reject(this.#failure);
    this.#requests.clear();
  }

  boot(config) { return this.#call("boot", config); }
  open(options) { return this.#call("open", options); }
  commit(id, message) { return this.#call("commit", id, message); }
  update(id) { return this.#call("update", id); }
  close(id) { return this.#call("close", id); }
  unmount(id) { return this.#call("unmount", id); }
  status(id) { return this.#call("workspace-status", id); }

  input(id, data) {
    if (!this.#failure && data?.length) this.#worker.postMessage({operation: "input", id, data});
  }

  resize(id, {cols, rows}) {
    if (!this.#failure) this.#worker.postMessage({operation: "resize", id, cols, rows});
  }
}
