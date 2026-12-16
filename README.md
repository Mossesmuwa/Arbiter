# Arbiter

**Human-approved execution for AI.**

[![CI](https://github.com/Mossesmuwa/Arbiter/actions/workflows/ci.yml/badge.svg)](https://github.com/Mossesmuwa/Arbiter/actions/workflows/ci.yml)

Arbiter connects the AI chat you already use to a real terminal on your own machine — without handing the model the keys. The AI proposes commands in a tagged `arbiter` code block. You see the exact command, working directory, risk level, and reason, then approve or deny it. Arbiter runs it locally and streams the real output back into the conversation.

> **Release status: v0.2.0.** Windows 10/11 is the reference platform for desktop integration. **Linux is supported** for the service, MCP server, browser extension and control panel (`bash` is the default runtime, with a per-user installer); desktop helpers such as clipboard and screenshots are best-effort and have not been validated on every desktop — see [docs/LINUX.md](docs/LINUX.md). CI runs the full suite on Ubuntu and Windows (Node 20/22). The Firefox extension, Chromium build (Brave/Chrome/Edge), local Node.js service, MCP server, control panel, and per-user installer are included. The Tauri desktop shell in `desktop/` is a scaffold that has **not** been compiled or shipped. See [Roadmap](#roadmap).

[Quick start](#5-minute-quickstart) · [Install guide](docs/INSTALL.md) · [Linux](docs/LINUX.md) · [Brave/Chrome](docs/BROWSERS.md) · [Architecture](#architecture) · [Security](docs/SECURITY.md) · [Acceptance tests](docs/ACCEPTANCE.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

---

## Why approval-first?

AI chat is good at writing commands and bad at knowing what is safe on *your* machine. A helpful-looking `Remove-Item` or an `Invoke-WebRequest | iex` can delete work, leak data, or install something you never asked for.

Arbiter is built around one rule: **an AI reply is a proposal, not an instruction.** Nothing runs until a human approves it. Read-only auto-approval is opt-in, narrowly classified, and off by default. Critical-risk commands are blocked even if the model asks politely.

That makes Arbiter useful for real work — inspecting a repo, running a build, starting a dev server, querying Git — without pretending the model is trustworthy.

## What it does

- Connects AI chat pages (Abliterator.ai, ChatGPT, Claude, Gemini, Grok, Perplexity, Copilot, DeepSeek, Mistral/Le Chat, Venice AI, Poe, and other chat UIs through generic heuristics) to a local service on `127.0.0.1:17373`.
- Detects only fenced blocks tagged `arbiter`, parses one JSON command per block, and executes at most **5 commands per AI reply**.
- Runs real `powershell`, `pwsh`, `cmd`, `node`, or `python` processes on Windows, and `bash`, `node`, `python3`, or `pwsh` on Linux, with streamed stdout/stderr, exit codes, timeouts, and process-tree cancellation.
- Gates every command and every mutating file operation behind an approval queue. Optional read-only auto-approval applies only to low-risk commands the risk engine can prove are read-only.
- Keeps persistent terminal sessions for dev servers, REPLs, and watchers — stream output, write stdin, stop or restart.
- Provides code-workspace tools: list, read, write, mkdir, move, copy, delete, exact-match patching, regex/literal search with globs and context, tree/stat, project roots, and reveal in the file manager.
- Provides machine tools: process list/kill, listening ports, Git status/diff/log, screenshots, clipboard read/write, open URL/path, and system info.
- Exposes the same capabilities over a stdio **MCP server** for MCP clients and IDE agents. The MCP server never executes directly: approvals and emergency stop still apply.
- Ships a local **control panel** with Overview, Approvals, Runs, Terminals, Files, History, and Settings, plus a global emergency stop.
- Keeps data local in `%USERPROFILE%\.arbiter` on Windows (`~/.arbiter` on Linux): audit log, config, token, logs. No cloud dependency.

## Example

This is an illustrative Abliterator.ai exchange. The commands and output are representative; your paths and results will differ.

**You**

> Look at my `arbiter` project. What files are here, and is the working tree clean?

**AI**

> I'll inspect the folder and the Git state.

````text
```arbiter
{"command":"Get-ChildItem | Select-Object Name,Length,LastWriteTime","runtime":"powershell","cwd":"C:\\Users\\me\\projects\\arbiter","reason":"List project files"}
```
````

Arbiter shows an approval card:

| Field | Value |
| --- | --- |
| Action | Run PowerShell command |
| Command | `Get-ChildItem \| Select-Object Name,Length,LastWriteTime` |
| Working directory | `C:\Users\me\projects\arbiter` |
| Risk | Low · read-only |
| Reason | List project files |
| Source | `abliterator.ai` |

**You** click **Approve**.

````text
Directory: C:\Users\me\projects\arbiter

Name              Length LastWriteTime
----              ------ -------------
extension              12/13/2026 9:41:08 AM
public                 12/12/2026 7:18:33 PM
src                    12/13/2026 9:41:08 AM
tests                  12/11/2026 4:02:10 PM
package.json        866 12/13/2026 9:39:54 AM
README.md          1204 12/13/2026 9:41:08 AM
````

**AI**

> I can see the source, extension, public panel, and tests. Let me check Git for pending changes.

````text
```arbiter
{"command":"git status --short --branch","runtime":"powershell","cwd":"C:\\Users\\me\\projects\\arbiter","reason":"Show working tree status"}
```
````

**You** approve again.

````text
## main...origin/main
 M src/index.js
?? docs/ARCHITECTURE.md
````

**AI**

> The working tree is not clean: `src/index.js` is modified and `docs/ARCHITECTURE.md` is untracked. I have not changed anything.

The extension renders each run as a result card in the conversation and, when configured, sends a follow-up message containing the real output so the AI can continue from facts rather than guesses.

## Features

| Area | What you get |
| --- | --- |
| **Connection** | Firefox extension and Chromium build (Brave/Chrome/Edge), loopback WebSocket (`ws://127.0.0.1:17373/ws`), token pairing, reconnect logic, origin checks |
| **Execution** | Windows: PowerShell 5.1/7, `cmd`, Node.js, Python. Linux: `bash` (default), Node.js, `python3`, `pwsh`. Streamed stdout/stderr; exit codes; timeouts (1 s–30 min, default 2 min); process-tree cancel |
| **Approvals** | Per-command approval, approve once or for the exact command this session, deny, 5-minute timeout, native toast notifications, first decision wins |
| **Rules and protected paths** | Save allow and deny rules for commands and mark folders like `~/.ssh` as always-ask, from Settings. See [docs/ACCESS-MODES.md](docs/ACCESS-MODES.md#command-rules-and-protected-paths) |
| **Access modes** | **Ask** (approval card for everything), **Read-only** (only provably read-only actions run), **Full access** (no cards; only really critical actions still stop and ask you). Enforced by the service for commands, terminals, file changes and system actions — see [docs/ACCESS-MODES.md](docs/ACCESS-MODES.md) |
| **Safety** | Critical commands always need your explicit approval (optional hard block), POSIX- and Windows-aware risk scoring, read-only auto-approval, global emergency stop, path sandbox for file tools, secret redaction in persisted logs |
| **Terminals** | Persistent sessions (up to 6) for dev servers, REPLs, watchers; stdin write, output replay, stop/restart; 24 h maximum lifetime |
| **AI file tools** | The AI can read line ranges (`fs.read`), create or overwrite files (`fs.write`) and make exact-match edits (`fs.patch`) directly, so it does not have to shell out to `cat`/`sed`; writes follow the access mode |
| **Workspace** | Read/list/write/mkdir/move/copy/delete, exact-match patch, regex/literal search, tree, stat, project roots, reveal in the file manager; mutations gated and path-guarded |
| **Machine** | Process list/kill, listening ports, Git status/diff/log, screenshot (PNG image content over MCP), clipboard read/write, open URL/path, system info; sensitive actions gated |
| **MCP** | stdio JSON-RPC server (`node src/mcp/mcp-server.js`) exposing execution, files, terminals, and machine tools to MCP clients |
| **Control panel** | Local web UI at `http://127.0.0.1:17373/` with approvals, live runs, terminals, files, history, settings, and pairing |
| **Install** | Windows: per-user Inno Setup installer. Linux: `scripts/install.sh` (no root, systemd `--user` or XDG autostart) and `scripts/uninstall.sh`. Cross-platform Firefox XPI and Chromium build via `npm run build:xpi` / `build:chromium` |
| **Privacy** | Loopback-only service, local data directory, no cloud service, no account |

## 5-minute quickstart

### 1. Install the service (1 min)

**Linux** — one command, no root needed (requires Node.js 20.11+; the installer tells you how to get it if it's missing):

```bash
curl -fsSL https://raw.githubusercontent.com/Mossesmuwa/arbiter/main/install.sh | bash -s -- --startup
```

`--startup` makes Arbiter start at login (a systemd `--user` service, or an XDG autostart entry on systems without systemd). Leave it off if you would rather start Arbiter yourself. When it finishes, it prints the three next steps and the location of the browser extension.

<details>
<summary>Prefer to read the script first, or install from a checkout?</summary>

```bash
git clone https://github.com/Mossesmuwa/arbiter.git
cd arbiter
./scripts/install.sh --startup      # same installer, run locally
```

Useful flags: `--dry-run` (show what would happen), `--no-start`, `--prefix DIR`, `--bin-dir DIR`. Nothing is written outside `~/.local/share/arbiter`, `~/.local/bin/arbiter`, your systemd/autostart folder and `~/.arbiter` (your data).

Prerequisites by distribution: `sudo apt install nodejs npm` (Debian, Ubuntu), `sudo dnf install nodejs npm` (Fedora), `sudo pacman -S nodejs npm` (Arch). If your distribution ships an older Node, use [nvm](https://github.com/nvm-sh/nvm): `nvm install --lts`.
</details>

After installing, the `arbiter` command is available (add `~/.local/bin` to your `PATH` if the installer says it isn't there):

| Command | What it does |
| --- | --- |
| `arbiter` | Start the service in the foreground (`--background` to detach) |
| `arbiter doctor` | Check Node, your shell, config, the service and the extension, and say what to fix |
| `arbiter --print-token` | Show the pairing token |
| `arbiter update` | Install the latest version (keeps your settings) |
| `arbiter uninstall` | Remove Arbiter (`--purge` also deletes `~/.arbiter`) |

**Windows** — run the per-user installer. It needs no administrator rights and offers optional run-at-login:

```powershell
.\dist\ArbiterSetup-0.2.0.exe
```

It installs to `%LOCALAPPDATA%\Programs\Arbiter`. From a checkout you can also run `npm install` then `npm run install:user`, and start the service with `node src/index.js` (or the Start Menu shortcut).

**Any OS, from a checkout** — `npm install && node src/index.js` runs Arbiter without installing it.

### 2. Open the control panel (30 s)

Open <http://127.0.0.1:17373/>. You should see the Overview page and a green connection pill. Not sure it's running? Run `arbiter doctor`, or check `curl http://127.0.0.1:17373/health` (Linux) / `Invoke-RestMethod http://127.0.0.1:17373/health` (Windows).

Fresh installs start with **no allowed folders**. In **Settings → Allowed roots**, add only the project folder Arbiter should work inside before running commands or using file tools. Existing saved roots are preserved on upgrade.

### 3. Install the browser extension (1 min)

The installer builds both versions of the extension. Their locations are printed at the end of the install (and by `arbiter doctor`); on Linux they are in `~/.local/share/arbiter/dist/`.

**Firefox**

1. Open `about:addons`.
2. Click the gear icon → **Install Add-on From File…**.
3. Choose `arbiter-extension.xpi`.

Firefox does not allow a release build to silently install an unsigned XPI, so this step is always manual. See [Troubleshooting](#firefox-will-not-install-the-unsigned-xpi).

**Chrome, Edge, Brave, Chromium**

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the `chromium` folder.

Need to rebuild the extension from a checkout? `npm run build:extension` (Linux, macOS and Windows).

### 4. Pair the extension (30 s)

In the control panel, open **Settings → Pairing** and click **Pair browser extension**. The panel hands the token to the extension over a `postMessage` bridge that only works from `localhost`/`127.0.0.1`; the token is never placed in a URL.

If automatic pairing is unavailable, print the token and paste it into the extension's settings page:

```bash
arbiter --print-token          # installed;  from a checkout: node src/index.js --print-token
```

### 5. Enable Agent mode and ask (1 min)

1. Open the Arbiter toolbar popup and turn on the **Arbiter** switch. It is off by default, so the HUD won’t appear on pages unless you enable it.
2. Open or reload your AI chat (for example Abliterator.ai).
3. Click the Arbiter HUD and enable **Agent mode** for this conversation.
4. Pick an **Access** mode in the HUD: **Ask** (approve every command), **Read** (read-only commands only), or **Full** (no cards; only critical commands still ask you). One click, or **Alt+Shift+A** to cycle.
5. Send a request for work inside the project folder you allowed: *“Use Arbiter to list the files in `~/projects/arbiter` and show the Git status.”* (on Windows, use a path like `C:\Users\me\projects\arbiter`)
6. The AI replies with an `arbiter` block. In Ask mode, review the approval card.
7. Click **Approve**. Watch stdout/stderr stream into the card.

Turn the toolbar switch off when you’re done. Activation changes apply to pages opened or reloaded after switching.
8. The real output is sent back to the chat with status, exit code, duration, byte counts, and truncation markers, and the AI continues. Denials are reported back too, so the AI stops instead of retrying.

That's the loop: **propose → approve → execute → observe**.

## Screenshots

Captured from the local control panel (`127.0.0.1:17373`) at 1440×900 against a real service and real PowerShell. No mock data.

| Overview | Approvals |
| --- | --- |
| ![Overview: service status, pending approvals, recent activity](docs/images/overview.png) | ![Approvals: command, working directory, requester, risk, expiry](docs/images/approvals.png) |

| Terminals | History |
| --- | --- |
| ![A live persistent PowerShell terminal with streamed output and stdin](docs/images/terminals.png) | ![History: every approval and run with filters](docs/images/history.png) |

The browser extension, shown here in Brave with the Chromium build:

| Popup | Settings |
| --- | --- |
| ![Popup: pairing token, port, connection state](docs/images/popup.png) | ![Settings: service pairing, result posting, HUD position](docs/images/options.png) |

The in-chat card is not shown because it requires a signed-in AI chat page; see [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) for the manual steps that produce it.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser + chat page"]
    Chat["AI chat page<br/>Abliterator.ai, ChatGPT, Claude, ..."]
    Content["Content script + HUD<br/>tagged arbiter blocks"]
    Background["Extension background<br/>single WebSocket"]
    Panel["Control panel<br/>127.0.0.1:17373"]
  end

  subgraph Local["Local service (loopback only)"]
    HTTP["HTTP server<br/>static panel, /health, /api/bootstrap"]
    WS["WebSocket /ws<br/>token handshake"]
    Engine["Execution engine"]
    Approvals["Approval queue + risk engine"]
    Sessions["Persistent terminals"]
    Files["Workspace service<br/>path guard"]
    System["Machine service"]
    Audit[("audit.jsonl")]
    Adapter["Platform adapter<br/>Windows / Linux"]
  end

  MCP["MCP client / IDE agent"] -->|stdio JSON-RPC| MCPBridge["MCP bridge<br/>src/mcp/mcp-server.js"]

  Chat --> Content
  Content <--> Background
  Background <--> WS
  Panel <--> HTTP
  Panel <--> WS
  MCPBridge <--> WS
  HTTP --> Panel
  WS --> Engine
  WS --> Sessions
  WS --> Files
  WS --> System
  Engine --> Approvals
  Approvals --> Audit
  Engine --> Audit
  Sessions --> Audit
  Engine --> Adapter
  Sessions --> Adapter
  Files --> Adapter
  System --> Adapter
  Adapter --> OS["PowerShell / pwsh / cmd / bash / Node / Python<br/>Explorer / file manager"]
```

The service owns one HTTP server and one WebSocket server. The extension background page opens exactly one authenticated socket and fans events out to chat-page HUDs and the popup. The control panel opens its own authenticated socket. The MCP bridge is an ordinary WebSocket client with role `cli`; it never spawns commands itself.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for components, message flow, approval lifecycle, and design details. Protocol frames are defined in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## MCP setup

The MCP server speaks MCP over stdio (newline-delimited JSON-RPC 2.0) and connects to the running Arbiter service. It auto-starts the service in the background by default, unless `ARBITER_MCP_AUTOSTART=0`.

Add this to your MCP client configuration (Claude Desktop, an IDE agent, or another MCP client):

```json
{
  "mcpServers": {
    "arbiter": {
      "command": "node",
      "args": [
        "C:\\Users\\me\\AppData\\Local\\Programs\\Arbiter\\src\\mcp\\mcp-server.js"
      ],
      "env": {
        "ARBITER_PORT": "17373"
      }
    }
  }
}
```

For a checkout, point `args` at your local path:

```json
{
  "mcpServers": {
    "arbiter": {
      "command": "node",
      "args": ["C:\\Users\\me\\projects\\arbiter\\src\\mcp\\mcp-server.js"]
    }
  }
}
```

Tool calls that need approval appear in the control panel and extension HUD. If no UI is connected, the bridge waits up to 120 seconds by default and then returns `approval_required` with the approval id. Override the wait with `ARBITER_MCP_APPROVAL_WAIT_MS`.

## Security model

Arbiter is a local execution broker, not a sandbox or a security boundary against a compromised user account. The core controls are:

- **Loopback only.** The HTTP and WebSocket servers bind to `127.0.0.1`; there is no LAN listener.
- **Token handshake.** Every WebSocket client must send `hello` with the pairing token within 10 seconds. Tokens are compared in constant time; repeated failures are rate-limited.
- **Origin checks.** WebSocket upgrades accept extension origins, loopback HTTP origins, and the Tauri origin. The control panel is served with a strict CSP and `X-Frame-Options: DENY`.
- **Approval by default.** Commands and file mutations wait for an explicit human decision; the first decision wins. Timeouts deny.
- **Critical commands always ask.** Known disk, boot, credential, firewall, and remote-code patterns are flagged critical, send a notification, and need your explicit approval in every mode that can run commands, including Full access. Set `blockCritical: true` to refuse them outright instead.
- **Path guard.** File tools canonicalize paths (including symlinks) and reject anything outside configured allowed roots and projects.
- **No elevation.** Arbiter runs as the logged-in user and does not request administrator rights.
- **Audit log and redaction.** Persisted audit entries are append-only JSONL at `%USERPROFILE%\.arbiter\audit.jsonl`, with secret patterns redacted by default.
- **Emergency stop.** One global action kills all runs and terminals, denies pending approvals, and blocks new work until reset.

These controls reduce risk; they do not make arbitrary AI-generated code safe. Approved commands run with your full user privileges. Read [docs/SECURITY.md](docs/SECURITY.md) for the threat model, prompt-injection risks, and what Arbiter explicitly does **not** protect against.

## CLI reference

Run from a checkout with Node.js 20.11 or newer:

```powershell
node src/index.js [options]
```

| Option | Description |
| --- | --- |
| `-p, --port <n>` | Port for the local service (default `17373`) |
| `--data-dir <path>` | Override the data directory (default `%USERPROFILE%\.arbiter`) |
| `-b, --background` | Run without a console UI |
| `--no-notify` | Disable native Windows notifications |
| `--open` | Open the control panel in the default browser |
| `--print-token` | Print the pairing token and exit |
| `-v, --version` | Print the version and exit |
| `-h, --help` | Show help |

Environment variables:

| Variable | Purpose |
| --- | --- |
| `ARBITER_HOME` | Override the data directory (tests and portable installs) |
| `ARBITER_LOG_LEVEL` | `debug`, `info`, `warn`, `error` |
| `ARBITER_PORT` | Port used by the MCP bridge (and installer scripts) |
| `ARBITER_MCP_AUTOSTART` | Set to `0` to stop the MCP bridge auto-starting the service |
| `ARBITER_MCP_APPROVAL_WAIT_MS` | How long an MCP call waits for approval (default 120000 ms) |

## Project layout

```text
arbiter/
  src/
    index.js                 CLI entry point and service lifecycle
    config.js                config, token, paths, limits
    logger.js                console/file logger with token redaction
    server/
      http.js                static control panel, /health, /api/bootstrap
      ws.js                  authenticated WebSocket protocol
    engine/
      engine.js              execution, approvals, emergency stop, history
      sessions.js            persistent terminal sessions
      files.js               workspace tools and path-guarded mutations
      system.js              processes, ports, Git, screenshot, clipboard, open
      risk.js                command risk classification
      approvals.js           in-memory approval queue and timeouts
      audit.js               append-only JSONL audit log with rotation
    platform/
      adapter.js             platform contract
      windows.js             Windows implementation
      factory.js             adapter selection
      linux.js               placeholder, not shipped
    mcp/
      mcp-server.js          stdio MCP bridge
    util/                    paths, redaction, ids
  public/                    control panel (HTML/CSS/JS, no build step)
  extension/
    manifest.json            Firefox MV3 add-on
    background.js            single WebSocket, state fan-out
    content/
      adapters.js            site detection and DOM heuristics
      content.js             tagged-block detection, queue, result cards
      hud.js                 in-page HUD
      pair.js                localhost postMessage pairing bridge
    popup/                   toolbar popup
    options/                 extension settings
  desktop/                   Tauri v2 shell scaffold (not built)
  installer/                 Inno Setup script and installer assets
  scripts/                   build, install, uninstall, acceptance helpers
  tests/                     unit, integration, acceptance harness
  docs/                      protocol, architecture, security, acceptance, quickstart
  dist/                      built installer and XPI (ignored by Git)
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Start the service in the foreground |
| `npm run start:bg` | Start the service in the background |
| `npm run dev` | Start with `node --watch` |
| `npm run mcp` | Run the stdio MCP server |
| `npm run check` | Syntax-check every JavaScript file (`node --check`) |
| `npm test` | Unit tests plus the end-to-end integration tests |
| `npm run test:acceptance` | Standalone acceptance runner with PASS/FAIL output |
| `npm run build:extension` | Build the Firefox XPI and Chromium package (any OS, no PowerShell) |
| `npm run build:xpi` | Build `dist/arbiter-extension.xpi` (Firefox) |
| `npm run build:chromium` | Stage `dist/chromium/` + `dist/arbiter-chromium.zip` (Brave/Chrome/Edge) |
| `npm run build:installer` | Build the installer (`scripts/build-installer.ps1`) |
| `npm run build` | Build the Firefox XPI and the installer (run `build:chromium` separately) |
| `npm run install:user` | Per-user install from the checkout |
| `npm run uninstall:user` | Per-user uninstall from the checkout |

The installer build (`scripts/build-installer.ps1`) produces `dist/ArbiterSetup-0.2.0.exe` with Inno Setup 6 or an IExpress fallback. If neither tool is available, it produces a ZIP fallback and does not claim an EXE that was not built.

## Testing

Windows: Node.js 20.11+, PowerShell 5.1 (`pwsh`, Python, and Git optional). Linux: Node.js 20.11+ and `bash`; tests that need Windows PowerShell are skipped. Tests skip or adapt when a runtime is missing.

```powershell
npm install
npm test
```

`npm test` runs:

- **Unit tests** for risk classification, path containment, approval timeouts, config persistence, file mutations, and redaction.
- **Integration acceptance** that starts a real service with a temporary data directory and free port, then exercises the same WebSocket protocol the extension uses against real PowerShell, Node, Python, and file writes.
- **Linux adapter tests** (skipped on non-Linux hosts) and the same suite on `ubuntu-latest` in GitHub Actions.

For a step-by-step PASS/FAIL report:

```powershell
npm run test:acceptance
```

Expected shape:

```text
PASS  WebSocket handshake and capability discovery (…ms)
PASS  Real PowerShell command requires approval and streams real output (…ms)
PASS  Deny prevents execution and produces no output (…ms)
PASS  Cancel stops a running process tree (…ms)
PASS  Global emergency stop kills work, blocks new work, and resets (…ms)
PASS  Execution recovers after emergency reset (…ms)
PASS  Node.js runtime executes real code (…ms)
PASS  File write approval, real write, read-back, and path guard (…ms)
PASS  MCP tool call goes through the same approval and execution path (…ms)
...

Acceptance complete: N checks passed.
```

The full manual release checklist, including the browser round-trip, restart/autostart, and uninstall, is in [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

## Troubleshooting

### The service is not running

Check health:

```powershell
Invoke-RestMethod http://127.0.0.1:17373/health
```

If it fails, start the service (`npm start`, the Start Menu shortcut, or `node src/index.js --background`) and check `%USERPROFILE%\.arbiter\logs\arbiter.log`. The extension HUD shows **Disconnected** with a retry action.

### Invalid token / pairing fails

The token is stored in `%USERPROFILE%\.arbiter\config.json` and can be printed with `node src/index.js --print-token`. Re-pair from **Settings → Pairing** in the control panel, or paste the token into the extension options. Tokens are not accepted in a URL, so do not try `?token=...`. If you changed `ARBITER_HOME` or the data directory, the token lives in that directory instead.

### Port 17373 is already in use

Check the listener:

```powershell
Get-NetTCPConnection -LocalPort 17373 -State Listen |
  Select-Object LocalAddress,LocalPort,OwningProcess
```

Use a different port:

```powershell
node src/index.js --port 18000
```

Then set the same port in the extension options and open `http://127.0.0.1:18000/`. If the existing listener is another Arbiter instance, the new process detects `/health` and exits cleanly instead of starting a duplicate.

### `command not found` or a runtime is missing

Arbiter advertises installed runtimes in the WebSocket `hello.ok` capabilities. Check what is available:

```powershell
where.exe powershell.exe
where.exe pwsh.exe
where.exe node.exe
where.exe python.exe
```

`pwsh` requires PowerShell 7; Python falls back to the `py -3` launcher. Run the command in a normal terminal first to confirm the executable is on `PATH` for your user.

### "Path is outside the allowed roots"

File tools and command working directories are restricted to the roots configured in **Settings** plus any added projects. Add the parent folder as an allowed root or add the project, then retry. Relative paths resolve against the first allowed root. Symlinks are resolved to their real target before the check.

This guard applies to Arbiter's file APIs and `cwd` validation. It does **not** sandbox an approved PowerShell process; approved commands can read anything your user account can read. Approve accordingly.

### The extension is installed but nothing executes

Check these in order:

1. The HUD is **Connected** and the same conversation shows **Agent mode on**.
2. The AI reply contains a fenced block tagged `arbiter`, not a plain PowerShell fence. Only tagged blocks are executed.
3. The block is valid JSON with one command and an allowed runtime. Up to 5 blocks per reply are queued; later blocks are ignored.
4. Agent mode was enabled before the reply arrived. Enabling it performs a baseline scan so old commands in conversation history are not replayed.
5. The site's DOM still matches the adapter. If the composer or send button moved, try the generic path or reload the page. Chat sites change markup often.

### Firefox will not install the unsigned XPI

This is expected. Firefox release builds do not auto-install unsigned add-ons. Use `about:addons` → gear → **Install Add-on From File…** and select `dist\arbiter-extension.xpi`. For managed distribution, sign the XPI through Mozilla Add-ons or deploy it with an enterprise policy; Arbiter 0.1 does not include a signing step.

### A critical command is waiting for approval

Critical-risk commands (disk, boot, credential, firewall and remote-code patterns) always stop and wait for you, even in Full access. Read the card, then approve or deny. "Approve for this session" is ignored for them, so each one needs a fresh yes. If you would rather refuse them without a card, set `"blockCritical": true` in `config.json`; they then fail with `blocked-critical`.

### PowerShell output looks garbled

Arbiter writes PowerShell scripts with a UTF-8 BOM and sets console/output encoding to UTF-8 for Windows PowerShell 5.1. If a specific native tool emits legacy code-page output, run it through a UTF-8-aware wrapper or use `pwsh` (PowerShell 7), which defaults to UTF-8.

## Roadmap

No dates or commitments; these are directions, not shipped features.

- **Linux:** the service, installer and extension are in place; validate clipboard, screenshot and notification helpers on more GNOME, KDE, and Wayland desktops, and add distro packages. macOS is still unstarted.
- **Desktop shell:** finish and build the Tauri app, with signed NSIS/MSI bundles and tray-first UX.
- **Terminal depth:** richer control-panel terminal UX and, eventually, a ConPTY-backed session implementation.
- **Chat coverage:** more first-class site adapters and more resilient generic detection; Abliterator.ai remains the primary target.
- **Policy controls:** per-project profiles, command allowlists, and clearer risk explanations.
- **Distribution:** signed XPI and signed installers for managed environments.
- **Audit tooling:** export and filtering for the JSONL audit log.

## License

MIT — see [LICENSE](LICENSE). Copyright 2026 Arbiter contributors.

Arbiter is an independent local tool. It is not affiliated with Abliterator.ai, OpenAI, Anthropic, Google, xAI, Perplexity, Microsoft, DeepSeek, Mistral, Venice AI, or Poe.
