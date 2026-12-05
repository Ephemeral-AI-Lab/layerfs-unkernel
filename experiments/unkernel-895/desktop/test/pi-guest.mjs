import assert from "node:assert/strict";
import { openAsBlob } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel } from "../../unk-lab/mnt/node_modules/unkernel/dist/node.mjs";

const app = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(app, "evidence", "pi-guest-" + new Date().toISOString().replace(/[:.]/g, "-"));
const identity = "v0.3.0-261202-b033dc7";
const vm = await createKernel({
  distro: join(homedir(), ".cache/unkernel", identity, "debian.erofs"),
  memoryMiB: 1024, cpus: 2, jit: true, log: () => {},
});
vm.onOutput(() => {});

const test = {sdk: identity, layerfs: false, engine: "unkernel Node SDK", verdict: "FAIL", results: {}};
const {results} = test;

async function exec(name, file, args, options = {}) {
  const start = performance.now();
  const answer = await vm.exec(file, args, {user: "root", timeout: 50_000, ...options});
  results[name] = {...answer, elapsedMs: Math.round(performance.now() - start)};
  console.log(name, results[name].exitCode, results[name].elapsedMs);
  assert.equal(answer.exitCode, 0, answer.stderr);
  return answer.stdout;
}

try {
  const root = "/opt/pi";
  const cwd = "/tmp/pi-fixture";
  await exec("mkdir", "mkdir", ["-p", root, cwd, "/run/pi-profile"]);
  const started = performance.now();
  const tar = await vm.spawn("tar", ["-xf", "-", "-C", root], {user: "root", pty: false});
  tar.stdout.cancel();
  const err = new Response(tar.stderr).text();
  const input = await openAsBlob(join(app, ".local/pi-runtime/node-pi.tar.gz"));
  await input.stream().pipeThrough(new DecompressionStream("gzip")).pipeTo(tar.stdin);
  const ended = await tar.ended;
  results.extract = {ended, stderr: (await err).slice(-1000), elapsedMs: Math.round(performance.now() - started)};
  console.log("extract", results.extract);
  assert.equal(ended.code, 0);
  const node = root + "/bin/node";
  const cli = root + "/node_modules/@earendil-works/pi-coding-agent/dist/cli.js";
  const ext = root + "/fixture-provider.mjs";
  const machine = await exec("node", node, ["-p", "process.platform + ' ' + process.arch + ' ' + process.version"]);
  assert.equal(machine.trim(), "linux arm64 v22.22.3");
  await exec("seed", "bash", ["-ec",
    "printf '<h1>LayerFS fixture: waiting</h1>\n' > pi-fixture.html; printf \"grep -q 'LayerFS fixture: Pi passed' pi-fixture.html && echo PI_FIXTURE_TEST_OK\n\" > pi-fixture-test.sh",
  ], {cwd});
  await exec("provider", "sh", ["-c", 'cat > "$1"', "sh", ext], {
    input: await readFile(join(app, "public/pi/fixture-provider.mjs"), "utf8"),
  });
  const env = {PI_CODING_AGENT_DIR: "/run/pi-profile", PI_OFFLINE: "1"};
  const args = [cli, "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
    "--extension", ext, "--provider", "layerfs-fixture", "--model", "fixture", "--mode", "json",
    "Update the LayerFS desktop fixture and run its test."];
  if (process.env.PI_TEST_JITLESS === "1") args.unshift("--jitless");
  const output = await exec("deterministicProvider", node, args, {cwd, env});
  for (const value of ["Fixture verified", "PI_FIXTURE_TEST_OK", '"toolName":"edit"']) assert.ok(output.includes(value), value);
  const verification = await exec("testFromSecondProcess", "bash", ["pi-fixture-test.sh"], {cwd});
  assert.equal(verification.trim(), "PI_FIXTURE_TEST_OK");
  test.verdict = "PASS";
} catch (error) {
  test.error = error.message;
  process.exitCode = 1;
} finally {
  vm.stop();
  await mkdir(out, {recursive: true});
  await writeFile(join(out, "report.json"), JSON.stringify(test, null, 2));
  console.log(out);
}
