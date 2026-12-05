# Workspace Terminal

> **Status:** Research prototype for the local M5 PostgreSQL lab.

A retro, terminal-only browser desktop. Each terminal is a real Linux Bash
PTY inside one unkernel guest. Choose a LayerFS Project, Branch, and Workspace
to open a shell at that mount. A second terminal can share the same Workspace,
or it can mount a different Workspace with private changes.

## Run in this lab

Use Node 24 and the local LayerFS/unkernel lab. The M5 Branch, browser
reactor, Linux ARM64 gateway, guest image, and PostgreSQL Store come from
the lab setup. This checkout supplies the terminal application and its tests. It starts the
gateway inside `unk-lima`, forwards it over an SSH loopback connection, and
serves the browser app on the Mac. The gateway connects to the lab's Docker
PostgreSQL Store and receives its connection credentials through stdin. The
page only receives the same-origin Store endpoint.

```sh
export TERMINAL_LAB_ROOT=/absolute/path/to/Ephemeral-AI-Lab
npm ci
npm run prepare:lab
npm start
```

Open [Workspace Terminal](http://127.0.0.1:47670/) in Chrome on the Mac.
`prepare:lab` exports the pinned browser runtime through a read-only host
mount and ensures the `terminal-demo` and `terminal-notes` fixture projects
and their `work` Branches exist in `unk-m5-pg`. Existing fixture histories
are preserved. Runtime exports, scratch fixture files, and npm dependencies
live in ignored local directories. The browser requires cross-origin
isolation and WebAssembly JSPI.

`TERMINAL_PORT` is the browser port, `TERMINAL_GATEWAY_PORT` selects the
paired Lima/SSH port, and `TERMINAL_LAB_ROOT` is the parent lab directory.
Set `TERMINAL_PROJECTS` to a comma-separated list of projects to show in the
picker. The app discovers those projects’ writable Branches at startup.
Defaults are `terminal-demo,terminal-notes` in `unk-m5-pg`. For a different
local PostgreSQL Store, set `TERMINAL_STORE` and, if needed,
`TERMINAL_PG_PASSWORD_FILE` to that Store’s credential file.

Use one running app page per Chrome profile. Terminal tabs within the
page share its guest and Store connection. The browser scopes OPFS to the
origin, so keep the port stable to recover local Workspace drafts after
reload.

## Terminal behavior

- **New Terminal** selects the Project, Branch, and Workspace. The shell
  starts at the Workspace mount. Its PTY receives ordinary input, resize,
  and Ctrl+C. Full-screen Linux programs use the terminal's alternate screen.
- **Commands** shows the observed Bash command line, wall time, and exit
  status. Streaming PTY output stays in the main terminal. Bash startup hooks
  supply command metadata when active. Interactive program output remains a
  terminal byte stream.
- **Commit** and **Update** apply to the selected Workspace. Closing a
  terminal ends its PTY and keeps its local Workspace. **Unmount** is a
  separate action.

## Verify in Chrome

With the app running, run `npm test` in a second shell. The Chrome checks use
fresh browser profiles and exercise the Linux guest and LayerFS Store.
For the publication test, create a dedicated writable Branch on
`terminal-notes`, restart the app so the picker loads that Branch, and
run `TERMINAL_PUBLISH_BRANCH=<branch> npm test`. To check same-profile
draft recovery on its own, run `TERMINAL_TEST_SCOPE=reload npm test`.

Open `evidence/` for screenshots and test receipts.
