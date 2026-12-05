import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";

const prefix = "/guest-browser/debian/";
const debianPath = /^(?:debian|debian-security)\/(?:dists|pool)\/[A-Za-z0-9_+./~:@-]+$/;
const allowedResponseHeaders = new Set(["content-type", "content-length", "content-range", "etag", "last-modified"]);
const packageCache = new URL("../../unk-lab/state/desktop-browser-bin/debian-cache/", import.meta.url);
const MAX_DOWNLOADS = 8;
const MAX_PENDING = 32;
let active = 0;
const queue = [];

export function serveDebianPackages(incoming, outgoing, headers) {
  if (!incoming.url?.startsWith(prefix)) return false;
  const resource = incoming.url.slice(prefix.length);
  let decoded;
  try { decoded = decodeURIComponent(resource); } catch { decoded = ""; }
  if (!["HEAD", "GET"].includes(incoming.method) || !debianPath.test(decoded) ||
      decoded.split("/").some(segment => !segment || segment === "." || segment === "..")) {
    outgoing.writeHead(400, headers).end();
    return true;
  }
  if (resource.endsWith(".deb") && serveCached(incoming, outgoing, headers, resource)) return true;
  if (active < MAX_DOWNLOADS) startDownload(incoming, outgoing, headers, resource);
  else if (queue.length < MAX_PENDING) queue.push([incoming, outgoing, headers, resource]);
  else outgoing.writeHead(503, headers).end();
  return true;
}

function serveCached(incoming, outgoing, headers, resource) {
  const hash = createHash("sha256").update("/" + resource).digest("hex");
  const file = new URL(hash, packageCache);
  const info = statSync(file, {throwIfNoEntry: false});
  if (!info?.isFile() || !info.size) return false;
  const range = /^bytes=(\d+)-(\d*)$/.exec(incoming.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    outgoing.writeHead(416, {...headers, "Content-Range": `bytes */${info.size}`}).end();
    return true;
  }
  const fields = {...headers, "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1};
  if (range) fields["Content-Range"] = `bytes ${start}-${end}/${info.size}`;
  outgoing.writeHead(range ? 206 : 200, fields);
  if (incoming.method === "HEAD") outgoing.end();
  else {
    const stream = createReadStream(file, {start, end});
    stream.once("error", error => outgoing.destroy(error));
    outgoing.once("close", () => stream.destroy());
    stream.pipe(outgoing);
  }
  return true;
}

function startDownload(incoming, outgoing, headers, resource) {
  active++;
  const args = ["--silent", "--show-error", "--include", "--suppress-connect-headers",
    "--max-time", "60", "--connect-timeout", "10", "--proto", "=https",
    "--header", "Accept-Encoding: identity"];
  if (incoming.method === "HEAD") args.push("--head");
  if (/^bytes=[0-9]+-[0-9]*$/.test(incoming.headers.range ?? "")) {
    args.push("--header", "Range: " + incoming.headers.range);
  }
  const curl = spawn("/usr/bin/curl", [...args, `https://deb.debian.org/${resource}`], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  outgoing.once("close", () => curl.kill());
  curl.once("close", () => {
    active--;
    if (!outgoing.headersSent && !outgoing.destroyed) outgoing.writeHead(502, headers).end();
    while (queue.length) {
      const pending = queue.shift();
      if (pending[1].destroyed) continue;
      startDownload(...pending);
      break;
    }
  });
  curl.once("error", () => {
    if (!outgoing.headersSent && !outgoing.destroyed) outgoing.writeHead(502, headers).end();
  });

  let pending = Buffer.alloc(0);
  function readHeader(chunk) {
    pending = Buffer.concat([pending, chunk]);
    const end = pending.indexOf("\r\n\r\n");
    if (end < 0 && pending.length <= 32_768) return;
    if (end < 0) {
      curl.kill();
      outgoing.writeHead(502, headers).end();
      return;
    }
    const [status, ...fields] = pending.subarray(0, end).toString("latin1").split("\r\n");
    const statusCode = Number(/^HTTP\/\S+ (\d{3})(?: |$)/.exec(status)?.[1]);
    if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
      curl.kill();
      outgoing.writeHead(502, headers).end();
      return;
    }
    const forwarded = {};
    for (const field of fields) {
      const colon = field.indexOf(":");
      if (colon < 0) continue;
      const key = field.slice(0, colon).toLowerCase();
      if (allowedResponseHeaders.has(key)) forwarded[key] = field.slice(colon + 1).trim();
    }
    if (outgoing.destroyed) return;
    outgoing.writeHead(statusCode, {...headers, ...forwarded});
    curl.stdout.removeListener("data", readHeader);
    const rest = pending.subarray(end + 4);
    pending = Buffer.alloc(0);
    if (incoming.method === "HEAD") {
      outgoing.end();
      return;
    }
    if (rest.length && !outgoing.write(rest)) {
      curl.stdout.pause();
      outgoing.once("drain", () => curl.stdout.resume());
    }
    curl.stdout.pipe(outgoing);
  }
  curl.stdout.on("data", readHeader);
}
