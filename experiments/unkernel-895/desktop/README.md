# LayerFS Desktop

Open [LayerFS Desktop](http://127.0.0.1:47672/) in Google Chrome. The desktop boots a Debian ARM64 guest in the browser and opens Bash on a real LayerFS Workspace. The original [Workspace Terminal](http://127.0.0.1:47670/) uses its existing service and browser storage.

## Desktop

- **Terminal** starts an interactive shell in the mounted sample Workspace. New Terminal selects a Project, Branch, and Workspace. Reusing a Workspace name on the same Branch opens another PTY on the same mount. Commands shows live Bash command duration and exit status.
- **Pi** launches pinned Pi 0.74.0 on Linux ARM64 Node 22.22.3. It suggests a separate Workspace with a `-pi` suffix. The default Linux terminal mode uses a real PTY. The desktop panel uses Pi's JSONL RPC protocol. The offline fixture model exercises Pi's read, edit, Bash, and interruption paths with a narrow deterministic prompt. Turn output stays in the browser session. Workspace changes remain drafts until you explicitly Commit in Files or Terminal.
- **Files** navigates the active Workspace and transfers real file bytes through bounded guest streams. Changes shows Workspace status, a comparison against the mounted base, Branch history, and conflicts returned by LayerFS. Commit asks for a message and writes to the selected Branch. Update changes the Workspace base through the Store.
- **Browser** opens Preview for a server already listening on guest loopback, or Serve Workspace starts a guest static HTTP server. Preview frames run on the separate localhost origin. Guest Apps loads graphical components on demand and uses the pinned unkernel devices and wland relay for supported guest apps. Open a file from the active Workspace in Mousepad by supplying its relative path. The Browser hosts one launched guest app at a time. The package bridge is scoped to the official Debian indexes and package archive.
- **System** shows measured Linux CPU and memory, LayerFS linear memory, Workspace OPFS usage, guest storage, transport counters, and file transfers. Settings apply on reboot. Layout comes back independently of running processes. With a persistent guest disk, Pause holds the same running guest in the current tab. Fresh Demo opens an isolated browser-side disk and Workspace namespace for the sample Branch.
- **Storage** uses a clean bundled guest disk, saved to OPFS by default. Export Guest Data saves a compressed archive of `/data`. Export Guest Disk saves its sparse virtual disk image. Reset Guest Disk clears that OPFS disk. LayerFS Workspace drafts are kept separately. Reopen a draft using the same Project, Branch, and Workspace name in the same browser profile and origin.

Open Start with **Alt+Space**. Use arrows to move between apps and Escape to close Start. Focus a window's title then use arrows to move it, Shift+arrows to resize, or Alt+arrows to snap or restore. Alt+F6 switches between visible windows. Narrow viewports use full-width windows. Taskbar buttons restore or minimize windows, and Show Desktop reveals the shortcuts.

## Local lab deployment

The local service uses Node 24, the pinned M5 WASM reactor and Linux ARM64 Lima gateway, the installed `unkernel` SDK `0.3.0-261202-b033dc7`, and the Debian distro image from that release. The gateway reads the PostgreSQL connection via stdin. Chrome receives a same-origin Store RPC endpoint.

From this directory, set the lab root to the folder that contains `lab/`
and `unk-lab/`. The pinned lab assets must be available at that root.

```sh
export TERMINAL_LAB_ROOT=/path/to/Ephemeral-AI-Lab
npm ci
npm run prepare:lab
./scripts/pi-prepare.sh
node scripts/browser-prepare.mjs
npm start
```

The lab copy can reuse the existing Terminal's prepared runtime and npm dependencies. Chrome needs cross-origin isolation and WebAssembly JSPI. The service binds to IPv4 loopback. Use the stable `127.0.0.1` desktop URL so the same profile can reopen its Workspace drafts. `localhost` is reserved for Preview content.

`TERMINAL_PORT` defaults to 47672. `TERMINAL_GATEWAY_PORT` defaults to 47673. The service discovers configured projects and writable Branches before boot. `TERMINAL_PROJECTS` defaults to `terminal-demo,terminal-notes` and `TERMINAL_STORE` to `unk-m5-pg`. Local source and fixture qualification use `unk/layerfs m5-pg` at `123659192a85a0d7b7ade4b82ea601d7152cd1cb44b0d7f49859f08e1e441e9993`.

## Chrome qualification

The covering tests below use separate Chrome contexts or profiles. The reload and lifecycle checks deliberately keep a profile. Set the publication Branch only to a dedicated writable fixture Branch.

```sh
TERMINAL_URL=http://127.0.0.1:47672/ TERMINAL_PUBLISH_BRANCH=desktop-qualification npm test
TERMINAL_URL=http://127.0.0.1:47672/ TERMINAL_TEST_SCOPE=reload npm test
node test/desktop.mjs
DESKTOP_SCOPE=lifecycle node test/desktop.mjs
npm run test:system
DESKTOP_SCOPE=pause node test/desktop.mjs
DESKTOP_SCOPE=failure node test/desktop.mjs
DESKTOP_SCOPE=integration node test/desktop.mjs
node test/pi-browser.mjs
PI_TEST_MODE=native node test/pi-browser.mjs
FILES_PUBLISH_BRANCH=desktop-qualification node test/files-browser.mjs
node test/preview-chrome.mjs
BROWSER_GRAPHICS_APP=firefox node test/graphics.mjs
BROWSER_GRAPHICS_APP=editor node test/graphics.mjs
BROWSER_GRAPHICS_APP=glimmer node test/graphics.mjs
```

The desktop test and System metrics check use the lab Playwright module. Set `PLAYWRIGHT_MODULE` to its ESM entry when it is installed at a different path.

See the [Chrome qualification report](evidence/QUALIFICATION.md) and the upstream notices for [unkernel](public/licenses/unkernel-THIRD-PARTY.txt) and [wland](public/guest-browser/NOTICE.txt).
