import { createReadStream } from "node:fs";
import { join } from "node:path";

const assets = new Map([
  ["/guest-browser/preview/bridge.html", ["bridge.html", "text/html; charset=utf-8"]],
  ["/guest-browser/preview/bridge.mjs", ["bridge.mjs", "text/javascript; charset=utf-8"]],
  ["/guest-browser/preview/sw.mjs", ["sw.mjs", "text/javascript; charset=utf-8"]],
]);

export function serveGuestPreviewHost(incoming, outgoing, {publicDir, hostHeader, headers}) {
  const match = /^127\.0\.0\.1:(\d+)$/.exec(hostHeader);
  if (!match || incoming.headers.host !== `localhost:${match[1]}`) return false;
  const path = new URL(incoming.url, "http://localhost").pathname;
  const resource = assets.get(path);
  const fields = {
    ...headers,
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Content-Security-Policy": [
      "default-src 'none'", "script-src 'self'", "style-src 'unsafe-inline'", "worker-src 'self'",
      "frame-src 'self'", "connect-src 'self'", `frame-ancestors http://${hostHeader}`,
    ].join("; "),
  };
  if (path === "/guest-browser/preview/sw.mjs") fields["Service-Worker-Allowed"] = "/";
  if (!resource || !["GET", "HEAD"].includes(incoming.method)) {
    outgoing.writeHead(404, fields).end();
    return true;
  }
  const [name, contentType] = resource;
  fields["Content-Type"] = contentType;
  if (incoming.method === "HEAD") {
    outgoing.writeHead(200, fields).end();
    return true;
  }
  const asset = createReadStream(join(publicDir, "guest-browser/preview", name));
  asset.once("open", () => {
    outgoing.writeHead(200, fields);
    asset.pipe(outgoing);
  });
  asset.once("error", error => {
    if (outgoing.headersSent) outgoing.destroy(error);
    else outgoing.writeHead(404, fields).end();
  });
  outgoing.once("close", () => asset.destroy());
  return true;
}
