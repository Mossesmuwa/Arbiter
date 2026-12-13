# Changelog

All notable changes to Arbiter are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.0 — 2026-12-13

Initial public release. **Windows 10/11 is the reference platform.** A Linux
adapter ships as experimental (CI-tested, not yet validated on real desktops).

Arbiter connects AI chat to a local Node.js service so an AI can propose PowerShell/`pwsh`/`cmd`/Node/Python commands, a human can approve them, and the real output can flow back into the conversation.

### Added

**Execution**

- Local service on `127.0.0.1:17373` with a loopback-only HTTP and WebSocket server.
- Real `powershell`, `pwsh`, `cmd`, `node`, and `python` execution with streamed stdout/stderr, exit codes, durations, and truncation flags.
- Per-command timeouts (1 second to 30 minutes; default 2 minutes) and process-tree cancellation.
- Global emergency stop that kills all runs and terminals, denies queued approvals, and blocks new work until reset.
- Session approvals that remember an exact command or file action for the originating chat conversation, including its working directory, for up to 12 hours.
- Notification toasts for new approvals and long-running command completion (best effort).

**Safety**

- Approval-gated execution by default; the first decision wins, and timeouts deny.
- Optional read-only auto-approval for low-risk commands classified as read-only; off by default, never applied to `cmd`, Node, or Python.
- Critical-risk command block by default, covering disk, boot, shadow-copy/backup, credential, firewall, encoded (`-EncodedCommand`/base64) and inline-code (`node -e`, `python -c`, `powershell -Command`) execution, and mass-delete patterns.
- Path sandbox for file tools and command working directories using canonical paths, symlink resolution, allowed roots, and projects.
- Refusal to delete an allowed root, even with approval.
- Secret redaction in persisted audit entries; the pairing token is never written to the service log.
- Token pairing with constant-time comparison, authentication timeout, and per-IP failure rate limiting.
- Origin and `Sec-Fetch-Site` checks on the control-panel bootstrap endpoint, with `no-store` responses.
- Extension ports are restricted to this extension's own pages and content scripts; a chat-page port must register a supported adapter before it can submit actions.
- No elevation and no cloud dependency.

**Interfaces**

- Firefox MV3 extension with content-script HUD, agent mode, tagged `arbiter` block detection, sequential queueing (maximum 5 commands per reply), result cards, and optional result follow-ups into chat.
- Chromium (MV3) build for Brave, Chrome, and Edge from the same source, with a service-worker shim and the same HUD/approval flow.
- Site hints for Abliterator.ai, ChatGPT, Claude, Grok, Perplexity, Copilot, DeepSeek, Mistral Le Chat, and Venice AI; generic DOM heuristics for other chat UIs.
- Local control panel at `http://127.0.0.1:17373/` with Overview, Approvals, Runs, Terminals, Files, History, and Settings.
- Keyboard and screen-reader support across the control panel, popup, options, and HUD: skip links, landmarks, focus trapping and restore, `aria-live` regions without double announcements, focusable command/output blocks, and muted-text contrast at or above 4.5:1.
- Control-panel pairing via a localhost `postMessage` bridge; the token is never placed in a URL.
- stdio MCP server (`node src/mcp/mcp-server.js`) exposing execution, workspace, terminal, and machine tools to MCP clients. The bridge never executes directly, so approvals and emergency stop still apply.
- Machine tools: process list/kill, listening ports, Git status/diff/log, screenshots (PNG image content over MCP), clipboard read/write, open URL/path, and system info.
- Workspace tools: list, read, stat, tree, search (literal/regex with globs and context), write, exact-match patch, copy, mkdir, move, delete, project roots, and reveal in Explorer.

**Terminals**

- Persistent terminal sessions (up to 6) for dev servers, REPLs, and watchers, with output streaming, stdin writes, stop/restart, a 24-hour lifetime cap, and optional idle timeout.
- Approval required to start a persistent session; emergency stop terminates all sessions.

**Packaging and operations**

- Per-user installer (`dist/ArbiterSetup-0.1.0.exe`) with no administrator requirement, install to `%LOCALAPPDATA%\Programs\Arbiter`, Start Menu shortcut, optional run-at-login, and uninstaller.
- Installer flags `-InstallDir`, `-DataDir`, and `-Port`, with a health check that verifies the responder identifies as `arbiter` before reporting success.
- Uninstaller keeps the data directory by default and deletes it only with `-RemoveData`, and only when the path matches the one recorded at install time.
- Build-time guard: reusing `installer\payload` with `-SkipPayload` now requires the full staged file set and warns when launcher scripts drift from `scripts\`, so a release cannot silently ship stale installer logic.
- Firefox add-on package (`dist/arbiter-extension.xpi`) for manual installation via `about:addons`.
- Chromium unpacked build (`dist/chromium/`) and `dist/arbiter-chromium.zip` for Brave/Chrome/Edge.
- Linux platform adapter (experimental): `bash`/Node/`python3`/`pwsh` execution in process groups, `/proc` inspection, XDG/systemd user startup, and structured failures for missing desktop tools. GitHub Actions runs the suite on `ubuntu-latest`; see [docs/LINUX.md](docs/LINUX.md).
- Data directory at `%USERPROFILE%\.arbiter` (config, token, audit log, logs, PID, temp) with `ARBITER_HOME` override.
- Audit log at `%USERPROFILE%\.arbiter\audit.jsonl`, append-only JSONL with rotation at 10 MB.
- CLI flags for port, data directory, background mode, notifications, opening the panel, printing the token, version, and help.
- Unit tests, a Windows end-to-end integration test using real PowerShell, and a standalone acceptance runner.

### Known limitations

- **Linux support is experimental.** The adapter is exercised on `ubuntu-latest` in CI, but desktop clipboard/screenshot/notifications/open and the UI runtime pickers have not been validated on real GNOME, KDE, or Wayland desktops. See [docs/LINUX.md](docs/LINUX.md).
- **The Tauri desktop shell is scaffolded but not built or shipped.** `desktop/` contains source and a splash/tray design, but no binary or icon set.
- **Firefox cannot auto-install an unsigned XPI.** Installation is manual; signing and managed distribution are not included.
- **Chat-site adapters are heuristic.** Some sites change their DOM often; generic detection may fail on a redesigned page.
- **The path guard does not sandbox approved commands.** An approved PowerShell/Node/Python process runs with the user's full privileges.
- **Read-only auto-approval is a trust decision.** It is off by default and intentionally conservative, but it can still permit data reads.
- **The risk engine is pattern-based.** It catches obvious critical commands; it is not a malware classifier.
- **Streamed output is not secret-scrubbed.** Persisted audit entries are redacted; result cards and chat follow-ups can contain secrets printed by a command.
- **PowerShell 5.1 encoding requires care.** Arbiter writes scripts with a UTF-8 BOM and sets UTF-8 output encoding; legacy native tools may still emit code-page text.
- **No multi-user or enterprise policy layer.** Arbiter is a per-user local tool.
- **No benchmark or performance claims.** None are made in this release.

### Security notes

- Treat the pairing token as a password. It grants control of the local service to any client that can reach loopback.
- Restrict allowed roots to the projects you actually use. Do not add entire drives.
- Keep `blockCritical` enabled. Do not enable `autoApproveReadOnly` unless you understand the command patterns in your workflow.
- Review the exact command and working directory before approving. The AI's reason is untrusted.
- See [docs/SECURITY.md](docs/SECURITY.md) for the full threat model, prompt-injection risks, and non-goals.

### Upgrade notes

This is the first release; there is no migration path from an earlier Arbiter version. If you used a pre-release build, remove `%USERPROFILE%\.arbiter` (or set `ARBITER_HOME` to a fresh directory) before testing so a stale token or config does not confuse pairing.
