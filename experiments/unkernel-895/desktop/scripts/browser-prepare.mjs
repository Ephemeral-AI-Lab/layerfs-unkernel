import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const lab = resolve(process.env.TERMINAL_LAB_ROOT ?? join(app, ".."));
const cli = join(lab, "lab/bin/layerfs");
const env = {...process.env, LAYERFS_ROOT: join(lab, "lab/home")};
const assets = join(app, ".local/browser-upstream");
const binaryDir = join(lab, "unk-lab/state/desktop-browser-bin");
const packageName = "wland-0.1.0-261125-0023837.tgz";
const wlandSha512 = "3186712f483c65892b69158d09b6631c1edc34bb42809e8412a42c554b97f12a752b6937ca69a0ba077f266179821bfa6e02c610d5d419d6e1125438501736b2";
const m5 = "123659192a85a0d7b7ade4b82ea601d7152cd1cb44b0d7f49859f08e1e441e9993";

mkdirSync(assets, {recursive: true});
mkdirSync(binaryDir, {recursive: true});
const archive = join(assets, packageName);
if (!existsSync(archive)) {
  const bytes = execFileSync("/usr/bin/curl", ["-fSsL", "--max-time", "30", `https://registry.npmjs.org/wland/-/${packageName}`],
    {maxBuffer: 2 * 1024 * 1024});
  writeFileSync(archive, bytes);
}
if (createHash("sha512").update(readFileSync(archive)).digest("hex") !== wlandSha512) {
  throw new Error("Wland's downloaded archive does not match the upstream pin.");
}
execFileSync("/usr/bin/tar", ["-xf", archive, "-C", assets]);

const name = "desktop-browser-build-" + randomBytes(4).toString("hex");
const context = {cwd: lab, env, timeout: 60_000};
const mounted = JSON.parse(execFileSync(cli, ["workspace", "mount", "unk/layerfs", "m5-pg",
  "--sandbox", "unk-l", "--name", name, "--detail"], context));
try {
  if (mounted.commit !== m5) throw new Error("The Lima source Workspace no longer matches the pinned M5 Branch.");
  const command = [
    "set -e",
    'temp=$(mktemp -d /tmp/layerfs-desktop-browser.XXXXXX)',
    'trap \'rm -rf "$temp"\' EXIT',
    'cc -x c -static -Os -s -Wall -Wextra -Werror -Wl,--build-id=none -o "$temp/preview-server-arm64" -',
    'sha256sum "$temp/preview-server-arm64" >&2',
    'base64 -w0 "$temp/preview-server-arm64"',
  ].join("\n");
  const encoded = execFileSync(cli, ["workspace", "exec", `unk-l:${name}`, command, "--stdin", "--stream"],
    {...context, input: readFileSync(join(app, "scripts/browser-preview.c")), maxBuffer: 2 * 1024 * 1024});
  const binary = Buffer.from(encoded.toString(), "base64");
  if (binary.readUInt32BE(0) !== 0x7f454c46 || binary.readUInt16LE(18) !== 183) {
    throw new Error("Lima did not return an AArch64 ELF preview server.");
  }
  const hash = createHash("sha256").update(binary).digest("hex");
  const next = join(binaryDir, `preview-server-arm64.${name}`);
  writeFileSync(next, binary, {mode: 0o755});
  renameSync(next, join(binaryDir, "preview-server-arm64"));
  writeFileSync(join(binaryDir, "compile-receipt.json"), JSON.stringify({
    workspace: mounted.workspace, source: m5, target: "Linux ARM64", command, sha256: hash,
  }, null, 2) + "\n");
  console.log(`Prepared Linux ARM64 preview server (${hash}) and pinned Wland client.`);
} finally {
  execFileSync(cli, ["workspace", "unmount", `unk-l:${name}`], context);
}
