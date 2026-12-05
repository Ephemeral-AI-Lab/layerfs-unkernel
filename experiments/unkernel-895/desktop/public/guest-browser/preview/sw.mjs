// The guest fetch protocol follows the pinned unkernel preview design:
// https://github.com/pithings/unkernel/blob/b033dc7/web/src/preview.ts.
// The host exposes only this bridge on localhost; the desktop runs at 127.0.0.1.
const origin = self.location.origin;
const prefix = "/guest-browser/preview/";
const assets = new Set(["sw.mjs", "bridge.html", "bridge.mjs"].map(asset => prefix + asset));
const viewPrefix = prefix + "view/";
const viewRoute = /^([0-9a-f]{32})\/(\d{1,5})(\/.*)$/;
const relayName = "layerfs-guest-preview";
const responseHeaders = new Set([
  "content-type", "content-range", "accept-ranges", "content-language",
  "content-length", "last-modified", "etag",
]);

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(clients.claim()));

function message(text, status) {
  return new Response(text, {status, headers: {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Content-Security-Policy": "default-src 'none'",
  }});
}

function responseSecurity(headers) {
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", [
    "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'", "media-src 'self' blob:",
    "worker-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'",
  ].join("; "));
}

async function relay(request, url, key, port, pathname) {
  if (!["GET", "HEAD"].includes(request.method)) return message("Guest Preview supports GET and HEAD.", 405);
  const bridges = (await clients.matchAll({type: "window", includeUncontrolled: true}))
    .filter(client => {
      const address = new URL(client.url);
      return address.pathname === prefix + "bridge.html" && address.searchParams.get("key") === key &&
        Number(address.searchParams.get("port")) === port;
    });
  if (!bridges.length) return message("Open Browser on the LayerFS desktop to connect this Preview.", 503);

  const channel = new MessageChannel();
  const id = crypto.randomUUID();
  let timer;
  const abort = () => channel.port1.postMessage({type: "cancel"});
  try {
    const data = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The LayerFS desktop did not answer the Preview request.")), 3500);
      channel.port1.onmessage = ({data}) => {
        if (data?.type === "accept") {
          clearTimeout(timer);
          timer = setTimeout(() => reject(new Error("The guest did not answer on that port.")), 16_000);
          request.signal.addEventListener("abort", abort, {once: true});
        } else if (data?.type === "response" || data?.type === "error") resolve(data);
      };
      bridges[0].postMessage({
        type: relayName, key, id, port, path: pathname + url.search, method: request.method,
      }, [channel.port2]);
    });
    if (data.type === "error") return message(data.message, 502);
    const {status, body} = data;
    if (status < 200 || status > 599) {
      await body?.cancel();
      return message("The guest returned an unsupported HTTP status.", 502);
    }
    const upstream = new Headers(data.headers);
    const headers = new Headers([...upstream].filter(([key]) => responseHeaders.has(key)));
    responseSecurity(headers);
    if ([301, 302, 303, 307, 308].includes(status) && upstream.has("location")) {
      await body?.cancel();
      const guest = new URL(`http://127.0.0.1:${port}${pathname}${url.search}`);
      const target = new URL(upstream.get("location"), guest);
      if (target.port !== guest.port || target.protocol !== "http:" ||
          !["localhost", "127.0.0.1"].includes(target.hostname)) {
        return message("The guest redirected outside its preview port.", 502);
      }
      headers.delete("content-length");
      headers.set("Location", origin + viewPrefix + key + "/" + port + target.pathname + target.search + target.hash);
      return new Response(null, {status, headers});
    }
    const withoutBody = request.method === "HEAD" || [204, 205, 304].includes(status);
    if (withoutBody) await body?.cancel();
    return new Response(withoutBody ? null : body, {status, headers});
  } catch (error) {
    abort();
    return message(error.message, 502);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
    channel.port1.close();
  }
}

function parseView(pathname) {
  return pathname.startsWith(viewPrefix) ? viewRoute.exec(pathname.slice(viewPrefix.length)) : null;
}

async function route(event, url) {
  const view = parseView(url.pathname);
  if (view) return relay(event.request, url, view[1], Number(view[2]), view[3]);
  const clientId = event.clientId || event.replacesClientId;
  const client = clientId && await clients.get(clientId);
  const source = client && parseView(new URL(client.url).pathname);
  if (source) return relay(event.request, url, source[1], Number(source[2]), url.pathname);
  return fetch(event.request);
}

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== origin || assets.has(url.pathname)) return;
  event.respondWith(route(event, url));
});
