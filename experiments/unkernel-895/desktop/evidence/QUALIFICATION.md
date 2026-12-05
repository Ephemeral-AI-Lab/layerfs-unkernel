# LayerFS Desktop Chrome qualification

**Live desktop** [127.0.0.1:47672](http://127.0.0.1:47672/)
**Preserved Terminal** [127.0.0.1:47670](http://127.0.0.1:47670/)
**Run date** 5 December 2026, Singapore time. Receipt directory names use UTC.

## Source, build, and machine

- The original Terminal source and browser test match [upstream commit fcd1da4fe014527117d025fc7aa1dd2452097c50](https://github.com/Ephemeral-AI-Lab/layerfs-unkernel/tree/fcd1da4fe014527117d025fc7aa1dd2452097c50/experiments/unkernel-895/terminal). The live copy had local README and ignore-file differences. The desktop is in a sibling directory so the original service and Chrome storage remain available. [Original baseline](terminal-browser-2026-12-05T11-16-31-154Z/result.json)
- The browser reactor and Lima gateway came from `unk/layerfs m5-pg` at `123659192a85a0d7b7ade4b82ea601d7152cd1cb44b0d7f49859f08e1e441e9993`. Reactor SHA-256 `de7392032ee8c9b7b7efb3273592a28c115c1260bd28b71c9c53be396fae2327`. Gateway SHA-256 `9b2055f5501ff67245b32d411ad88aff95611afb8b8fa98be1cdbd14c070af20`. PostgreSQL Store `unk-m5-pg`, through the existing four-CPU Lima lane.
- The Chrome runs use Google Chrome 158.0.8127.108 on Mac15,10 with macOS 26.4.1 (25E253), 14 logical CPUs, and 36 GiB physical RAM. The default browser guest uses Debian 13 ARM64, 2 vCPUs, 1,024 MiB configured and allocated memory, and a 4 GiB logical sparse guest disk in OPFS. The LayerFS linear-memory limit is 512 MiB.
- Preview's static ARM64 HTTP server was cross-checked with two reproducible Linux builds in Lima using GCC 12.2.0. Its SHA-256 is `14dcb58b6cddebf9df5be4ce5e7ab241e1bf07c9dd6125018db85b401b124e96`. The two temporary build Workspaces were unmounted. The app uses [unkernel](https://github.com/pithings/unkernel) `0.3.0-261202-b033dc7` and [wland](https://github.com/pithings/wland) `0.1.0-261125-0023837`. The [upstream Chrome walkthrough](upstream-reference/walkthrough.json) captures its boot, launcher, resource controls and real Debian prompt. [SDK notices](../public/licenses/unkernel-THIRD-PARTY.txt) · [wland notice](../public/guest-browser/NOTICE.txt)
- Test publication used only the local `unk-m5-pg/terminal-notes desktop-qualification` fixture Branch. The Store records the end-to-end fixture at `123eb521dfa9990551d173a30542e4f9df83333dbeb10e1f9707dbe18e37095205`. [Store receipt](store-publication.json) · [Source checksums](source-sha256.txt) · [Runtime checksums](runtime-sha256.txt)
  The manifest covers 55 source and test files. Its SHA-256 is `62d421ad0a3984d2c9cbbee12f9c8b544b1ea602be0e8d618539db048d0fbdb8`.

## Browser checks

| Check | Verdict | Evidence |
| --- | --- | --- |
| Fresh boot and Workspace selection | PASS | Actual Debian ARM64 and mounted FUSE Bash were ready in 1.861 s in the end-to-end run. Two independent PTYs read the same bytes. [End-to-end run](desktop-integration-2026-12-05T11-44-38-926Z/result.json) |
| Desktop window manager and keyboard | PASS | Start keyboard navigation, focus switching, drag, resize, snap, maximize, minimize, taskbar and Show Desktop. Layout tested at 320, 375, 414, and 768 CSS px, with a 390 px desktop and Terminal capture. [Shell run](desktop-shell-2026-12-05T11-46-07-442Z/result.json) · [Independent run](system-export-native-2026-12-05T11-43-11-172Z/receipt.json) |
| Original Terminal contract | PASS | Streaming, elapsed time, exit status, Bash editing, Ctrl+C, alternate screen, Workspace and PTY isolation, sharing, Commit and Update, narrow layout and console checks. [Terminal acceptance](terminal-browser-2026-12-05T12-00-28-301Z/result.json) |
| Pi CLI and native RPC panel | PASS | Pi 0.74.0, ARM64 Node 22.22.3, independent default Workspace and explicit selection. The real Pi processes executed read, edit, and Bash against a deterministic local model, with exact changes verified from an independent Bash. Native RPC interrupted a running guest tool in 168 ms. [Pi PTY](pi-browser-2026-12-05T11-39-33-422Z/report.json) · [Native RPC](pi-browser-2026-12-05T11-38-57-468Z/report.json) |
| Hosted Pi model response | BLOCKED | Requires an authorized provider account and a credentials-safe POST route. The pinned unkernel fetch transport accepts GET and HEAD. The offline fixture verdict is independent. |
| Browser Preview | PASS | Revisions and linked script bytes from actual guest HTTP, manual attachment to a Bash-started server, separate preview origin, refused port recovery, and server close verified. Active managed Preview holds its Workspace mount. [Preview receipt](preview-browser-2026-12-05T11-55-32-770Z/result.json) |
| Firefox ESR | PASS | On-demand pinned package install, first Wayland pixels, actual guest HTTP document shown within Linux Firefox, process presence and close, and concurrent Bash. At 390 px, the in-app pan controls exposed both sides of the 500 px native Firefox window. [Cold install](firefox-browser-2026-12-05T11-42-07-334Z/result.json) · [Closed/open comparison](firefox-browser-2026-12-05T11-52-34-565Z/result.json) |
| Mousepad | PASS | Cold Debian install and a real GTK/Wayland window. The Browser opened a selected Workspace file, native keyboard input changed it, Ctrl+S saved it, and an independent Bash read the exact 12 bytes. The warm run also covered panning and process close. [Cold launch](editor-browser-2026-12-05T11-45-11-596Z/result.json) · [Save receipt](editor-browser-2026-12-05T11-59-57-085Z/result.json) |
| Glimmer | PASS | Real Linux framebuffer pixels, guest keyboard input, guest PCM scheduled via Web Audio, Terminal responsiveness, narrow surface, and close. [Glimmer receipt](glimmer-browser-2026-12-05T11-54-43-269Z/result.json) |
| Files and Transfers | PASS | Chrome uploaded and downloaded 131,319 bytes with identical SHA-256. Cancellation, duplicate-file protection, paths into Terminal and Pi, and narrow layout passed. [Files receipt](files-chrome-2026-12-05T11-43-11-148Z/receipt.json) |
| Changes and Store operations | PASS | Exact base comparison, history, explicit fixture Commit, Update to the exact commit from a second Workspace, and a real conflicting path. The end-to-end run published a 197,761-byte exact round trip along with the Pi-edited fixture and read the result from a fresh Workspace. [Files receipt](files-chrome-2026-12-05T11-43-11-148Z/receipt.json) · [End-to-end publication](desktop-integration-2026-12-05T11-44-38-926Z/result.json) |
| System, reboot and disk reset | PASS | Real CPU and memory counters, LayerFS linear memory, OPFS, network, and transfer status. Reboot applied changed CPU and RAM, retained layout, disk bytes and draft. Fresh Demo used a separate Workspace and disk namespace. Reset cleared the guest disk and retained the Workspace draft. [Lifecycle receipt](desktop-lifecycle-2026-12-05T11-44-39-395Z/result.json) |
| Same-profile page reload | PASS | Original Terminal acceptance recovered the exact uncommitted Workspace bytes through a document reload. [Reload receipt](terminal-browser-2026-12-05T12-00-40-487Z/result.json) |
| Boot error and retry | PASS | A 503 configuration response surfaced in the boot console. Restoring the endpoint and clicking Try Again recovered the real Bash prompt. [Recovery receipt](desktop-failure-2026-12-05T11-44-54-717Z/result.json) |
| Guest data archive and sparse disk image | PASS | Both System controls created real exports using Chrome's OPFS file handle during headless test. The gzip preserved the fixture bytes. The sparse image booted under the pinned SDK in a second ARM64 guest and yielded the same fixture. [Export and replay receipt](system-export-opfs-2026-12-05T11-43-34-268Z/receipt.json) |
| Native macOS file chooser | BLOCKED | Chrome invoked both real dialogs. Headless macOS returned AbortError before a destination handle. The independent byte proof substituted only the chooser result with a genuine OPFS file handle. [Native chooser receipt](system-export-native-2026-12-05T11-43-11-172Z/receipt.json) |
| Same-tab pause and resume | PASS | The SDK held the running guest at its snapshot point and resumed that guest. The live Bash could read its retained file through the same FUSE mount. [Pause receipt](desktop-pause-2026-12-05T11-44-50-235Z/result.json) |
| Restoring a live FUSE connection from a saved machine across tabs | BLOCKED | The pinned unkernel SDK resets ordinary guest vsock connections on restore. LayerFS uses a relay over vsock. Same-tab pause and reopening an OPFS draft through a new mount each have their own passing verdict. [SDK source and API](https://github.com/pithings/unkernel) |
| Serial hardware | BLOCKED | Chrome exposes Web Serial. The profile has zero granted ports and physical guest forwarding was outside the exercised configuration. [Capability receipt](desktop-hardware-2026-12-05T11-44-57-846Z/result.json) |
| USB hardware | BLOCKED | Chrome exposes WebUSB. The profile has zero granted devices and physical guest forwarding was outside the exercised configuration. [Capability receipt](desktop-hardware-2026-12-05T11-44-57-846Z/result.json) |
| Bluetooth hardware | BLOCKED | Chrome reports API and adapter availability. An authorized peripheral and end-to-end guest attachment were unavailable for the run. [Capability receipt](desktop-hardware-2026-12-05T11-44-57-846Z/result.json) |
| Camera hardware | BLOCKED | Chrome exposes the capture API. Camera permission remained `prompt` and guest capture was outside the exercised configuration. [Capability receipt](desktop-hardware-2026-12-05T11-44-57-846Z/result.json) |
| Microphone hardware | BLOCKED | Chrome exposes the capture API. Microphone permission remained `prompt` and guest capture was outside the exercised configuration. [Capability receipt](desktop-hardware-2026-12-05T11-44-57-846Z/result.json) |

## Firefox and Terminal measurements

Same Chrome browser instance and 1 GiB, two-CPU guest. The measurement used the separate local test service on port 47674 with the same source and runtime. Terminal timings are medians of three command-input-to-visible-output observations, including up to about 80 ms of polling. Renderer RSS is the sum of Chrome's renderer processes for that test instance. Host load is the one-minute average. This sample establishes concurrent responsiveness and memory behavior at the measured settings. [Measurements](firefox-browser-2026-12-05T11-52-34-565Z/result.json)

| Measure | Before Firefox | While Firefox was open |
| --- | ---: | ---: |
| Terminal input to visible output | 85 ms | 84 ms |
| Linux memory in use | 30.3 MiB | 194.5 MiB |
| Linux-reported usable total | 986.0 MiB | 986.0 MiB |
| LayerFS allocated linear memory | 29.6 MiB | 29.6 MiB |
| Chrome renderer RSS | 1,264,784 KiB | 1,892,240 KiB |
| Host one-minute load | 6.94 | 6.33 |

Fresh boot to Bash was 1.670 s. First Firefox pixels appeared after 22.787 s in the prepared same-profile launch. Cold pinned Debian package setup took 68.358 s in its dedicated install run.

## Screenshots

| Surface | Desktop | Narrow |
| --- | --- | --- |
| Boot console | [1280 px](desktop-shell-2026-12-05T11-46-07-442Z/boot.png) | [390 px](desktop-shell-2026-12-05T11-46-07-442Z/boot-narrow.png) |
| Desktop | [1280 px](desktop-shell-2026-12-05T11-46-07-442Z/desktop.png) | [390 px](desktop-shell-2026-12-05T11-46-07-442Z/desktop-narrow.png) |
| Terminal | [1280 px](desktop-shell-2026-12-05T11-46-07-442Z/terminal.png) | [390 px](desktop-shell-2026-12-05T11-46-07-442Z/terminal-narrow.png) |
| Pi PTY | [1360 px](pi-browser-2026-12-05T11-39-33-422Z/pi-desktop.png) | [390 px](pi-browser-2026-12-05T11-39-33-422Z/pi-narrow.png) |
| Browser Preview | [1440 px](preview-browser-2026-12-05T11-55-32-770Z/desktop.png) | [390 px](preview-browser-2026-12-05T11-55-32-770Z/narrow.png) |
| Firefox | [1440 px](firefox-browser-2026-12-05T11-52-34-565Z/firefox-desktop.png) | [390 px left](firefox-browser-2026-12-05T11-52-34-565Z/firefox-narrow.png) · [390 px right](firefox-browser-2026-12-05T11-52-34-565Z/firefox-narrow-right.png) |
| Files | [1420 px](files-chrome-2026-12-05T11-43-11-148Z/files-desktop.png) | [390 px](files-chrome-2026-12-05T11-43-11-148Z/files-narrow.png) |
| Mousepad | [1440 px editor save](editor-browser-2026-12-05T11-59-57-085Z/mousepad-edit.png) | [390 px](editor-browser-2026-12-05T11-59-57-085Z/editor-narrow.png) |
| Glimmer | [1440 px](glimmer-browser-2026-12-05T11-54-43-269Z/glimmer-desktop.png) | [390 px](glimmer-browser-2026-12-05T11-54-43-269Z/glimmer-narrow.png) |
| System | [1280 px](desktop-shell-2026-12-05T11-46-07-442Z/system.png) | [320 px](desktop-shell-2026-12-05T11-46-07-442Z/system-320.png) |

At handoff headroom was 282.8 GB on the Mac and 131.6 GiB in Docker. [Loopback service and origin check](service-boundary.json)


## Follow-up System check

The System metrics Chrome check sampled actual guest CPU and memory before, during,
and after a short guest workload. CPU rose from 0.2% to 47.4% and settled at
0.6%. Linux memory in use rose from 31.2 MiB to 166.6 MiB and settled at
42.5 MiB. [System metrics receipt](system-metrics-2026-12-05T12-10-26-197Z/result.json)

The [published source checksums](published-source-sha256.txt) cover the
repository copy, including the follow-up System metrics test and setup for
running from a nested checkout. The original manifest identifies the
initial qualification run.

At publication, the repository copy passed ten fresh Chrome Terminal checks
against the live M5 lab service. Store publication and same-profile recovery
are covered by the dedicated qualification runs above.
[Publication smoke receipt](main-push-terminal.json)
