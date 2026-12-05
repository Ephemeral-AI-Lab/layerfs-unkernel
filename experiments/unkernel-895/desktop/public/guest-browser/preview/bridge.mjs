const status = document.querySelector("p");
const frame = document.querySelector("iframe");
const params = new URLSearchParams(location.search);
const key = params.get("key") ?? "";
const port = Number(params.get("port"));
const path = params.get("path") ?? "/";
const relayName = "layerfs-guest-preview";
const desktopOrigin = `http://127.0.0.1:${location.port}`;

async function start() {
  if (parent === window || !/^[0-9a-f]{32}$/.test(key) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Open this preview from the LayerFS Browser window.");
  }

  const registration = await navigator.serviceWorker.register("./sw.mjs", {
    scope: "/", type: "module", updateViaCache: "none",
  });
  if (!registration.active) {
    await navigator.serviceWorker.ready;
  }

  navigator.serviceWorker.addEventListener("message", event => {
    const {data, ports: [reply]} = event;
    if (data?.type === relayName && data.key === key && data.port === port && reply) {
      parent.postMessage(data, desktopOrigin, [reply]);
    }
  });
  navigator.serviceWorker.startMessages();
  frame.src = `./view/${key}/${port}${path}`;
  frame.hidden = false;
  status.hidden = true;
}
start().catch(error => {
  status.textContent = error.message;
});
