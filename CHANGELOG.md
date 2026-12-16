# Changelog

All notable changes to Arbiter are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## 0.2.0 — 2026-12-16

### Added

- **Command rules and protected paths.** Save allow and deny rules (`git status*`, `git push*`) and mark folders as always-ask. A deny rule beats every mode; an allow rule only matches one plain command and never overrides Read-only, critical or protected. Protected folders (`~/.ssh`, `~/.aws`, ...) need approval even in Full access. Managed in Settings, covered by tests, documented in `docs/ACCESS-MODES.md`.
- **Linux is first-class.** `bash` is the default runtime on Linux (`powershell` on Windows), announced by the service as `defaultRuntime` and used by the extension, control panel and MCP server. The extension's agent prompt is rendered per platform with the right paths, shell and examples.
- **One-line Linux install** (`install.sh` at the repo root: `curl -fsSL …/install.sh | bash`), `arbiter doctor` (checks Node, shell, config, service and extension and says what to fix), and `arbiter update` / `arbiter uninstall` in the installed launcher. The README install procedure now covers Linux, Windows, Firefox and Chromium step by step.
- `scripts/install.sh` and `scripts/uninstall.sh`: a per-user Linux installer (no root) with systemd `--user` or XDG autostart, a launcher on `PATH`, `--dry-run`, and an uninstaller that keeps `~/.arbiter` unless `--purge` is given.
- Cross-platform extension build (`scripts/build-extension.js`): `npm run build:extension`, `build:xpi` and `build:chromium` now work on Linux and macOS without PowerShell and produce deterministic archives.
- AI file actions: `fs.read` (line ranges), `fs.write` and `fs.patch`, so the AI can edit files directly instead of shelling out. Writes follow the access mode.
- `defaultAccess` setting (`ask` by default, also in the control panel) for MCP clients and scripts that send no access mode; an explicit mode always wins and an invalid one is always Ask.
- `docs/ACCESS-MODES.md`, `npm run check` (syntax check for every JavaScript file) and a CI pipeline that also lints the shell scripts with ShellCheck and builds the extension package.

### Changed

- **Critical commands now ask instead of being blocked.** Full access runs everything without a card except critical-risk actions, which stop, are flagged on the card, send a "CRITICAL" desktop notification and wait for your approval. Session approvals, allow rules and read-only auto-approval never apply to them. The old hard block is now opt-in with `"blockCritical": true`.
- **New look across the control panel, in-page HUD, popup and settings page.** One graphite-and-signal-amber palette with mint for success, flat surfaces instead of glass and glow, solid buttons, monospace path-style headings, and purposeful motion (staggered page entrances, spring-in approval cards and toasts, a sweep bar and live caret on running commands). All motion respects `prefers-reduced-motion`.
- Control panel: collapsible sidebar (icon rail, remembered), copy button on every command block, and empty "Reason" rows are hidden.
- HUD activity list: collapsible command cards that auto-collapse after a clean exit with a one-line summary (exit code, time, line count), live elapsed time while running, search and Running/Failed filters, "Clear finished", Copy/Expand output buttons, and a pulsing pill while commands run.
- Extension popup and settings text is platform-neutral (desktop notification, `~/.arbiter/config.json` on Linux).

### Fixed

- The Settings "Advanced" section no longer collapses every time you change a setting inside it.
- **Access modes now apply to everything.** Full access and Read-only previously affected only commands, so file changes and system actions still showed approval cards in Full access. The service now applies the mode to commands, terminals, file operations and system actions; unknown or missing modes fall back to Ask.
- Test helpers no longer assume PowerShell when running `bash`, and the privilege test accounts for running as root.

### Security

- Read-only mode could be bypassed with command or process substitution (`$(…)`, backticks, `<(…)`) and a few write-capable flags (`uniq IN OUT`, `git --ext-diff`, `file -C`). These are now treated as not read-only.
- Much stronger POSIX risk detection: `rm -rf /` variants, `mkfs`/`wipefs`/`dd of=/dev/…`, fork bombs, `curl | sh`, shutdown/reboot, firewall flushes and writes to `/etc/passwd`/`sudoers` are critical; service, user, package, cron, mount and credential-path operations are high risk.

### Improved

- Risk scoring now catches short PowerShell encoded-command attempts, common nested-shell wrappers, and `cmd` deletes aimed at Windows system directories.
- First-run guidance no longer describes the service as ready while the connection is unavailable.
- Fresh installs start with no allowed folders; choose a project explicitly before Arbiter can browse files or run commands. Existing configured roots are preserved.
- Removing the final allowed root now cleanly disables workspace access, and the dashboard explains what to do next.
- Package metadata now describes Arbiter as a local execution bridge rather than Windows-only.

### Upgrade notes

- **Behaviour change:** critical commands no longer fail with `blocked-critical` by default. They now stop and wait for your approval, even in Full access. If you relied on the hard block, set `"blockCritical": true` in `config.json` (or turn on "Refuse critical commands outright" in Settings).
- **New default:** `~/.ssh`, `~/.aws` and similar folders are protected, so commands or file actions that touch them now ask even in Full access. Edit the list in Settings, or set `"protectedPaths": []` to turn it off.
- The Firefox `.xpi` and Chromium build are **unsigned**. See the README for how to load them.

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
- HUD access modes per browser tab: **Ask each** (default, every command needs a card), **Read-only** (only low-risk read-only commands run; anything that can change the PC is denied without a card), and **Full access** (no card, but critical commands stay blocked and every run is audited). The mode resets to Ask each on reload.
- `http.fetch` tagged-block tool: GET/POST URL fetches from the local service with approval in Ask mode, only GET/POST, request bodies on POST only, a 512 KB response cap, 20-second timeout, at most 3 redirects, and http/https only.
- `shell.background` tagged-block tool: starts a persistent terminal (same as `session.start`) and returns a `sessionId` for read, write, and stop; it appears in the HUD Terminals list.
- Notification toasts for new approvals and long-running command completion (best effort).

**Safety**

- Approval-gated execution by default; the first decision wins, and timeouts deny.
- Optional read-only auto-approval for low-risk commands classified as read-only; off by default, never applied to `cmd`, Node, or Python.
- Reload-safe execution: tagged blocks that already produced a run are persisted in extension storage and never replayed when a chat is reloaded or reopened, even if Agent mode is re-enabled.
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

**Harness runner**

- Additive op-based runner protocol at `ws://127.0.0.1:17373/runner` (same pairing token), with ULID request correlation, a `hello` capability handshake, and a stable error taxonomy. The extension protocol on `/ws` is unchanged.
- First-class sessions with lifecycle (`ready`/`busy`/`detached`/`resumed`/`closed`), persisted cwd/env, snapshot/restore, reset, graceful kill, per-session temp dirs, stdin channel, and signal escalation (TERM, grace, KILL). PTY support is reported honestly and is unavailable without the optional native module.
- `exec` in `sync`, `async`, or `script` mode with streamed `stdout`/`stderr` frames (`seq`/`offset`/`credit`), timeouts, cancellation, idempotency keys, dry-run, and an explicit termination reason (`exited`, `signaled`, `timeout`, `spawn_failed`, `denied`, `canceled`).
- Structured output fidelity: UTF-8 pinned, byte-accurate truncation with spill files, ranged `read`, and binary base64 encoding.
- Resumable `put`/`get` transfers with chunked frames, SHA-256 verification, atomic rename, and directory manifests with include/exclude filters.
- Append-only, hash-chained runner audit log with replay and tamper verification; bounded per-op latency/error metrics and a health probe.
- Runner observability: a bounded in-process trace ring buffer with oldest-first replay (`trace.list`/`trace.clear`), a ULID `trace_id` on every reply, and idempotent spans; `health.get` probes disk free space, process count, uptime, and RSS, reporting stable `low-disk`/`too-many-processes`/`high-memory` reasons, and treats an unanswerable process probe as unavailable rather than unhealthy.
- Linux: runner shells are discovered through `PATH` (`bash` preferred, then `sh`, with `zsh` also detected) instead of fixed prefixes, `sh` is spawned without `-l` so `dash`/`busybox` work, and `access:"read"` applies a POSIX read-only allowlist that fails closed on write-capable flags such as `find -delete`/`-exec`, `sort`/`tree -o`, `date -s`, `hostname -F`, `git branch`/`remote` mutations, and `--output`.
- Policy profiles (allow/deny, regex or substring), read-only exec access, critical-command blocking, secret redaction, provenance marking, and per-exec dry-run reports.
- Host registry with `local` and `ssh` adapters, tag/name selectors, bounded fan-out, and per-host success or failure. `winrm`/`serial` require a `proxyCommand`.
- Truthful privilege reporting (Windows integrity/user SID, Linux root/sudo) and honest sandbox capability reporting; no claim of enforcement that is not present.
- `npm run runner` CLI for `hello`, `exec`, sessions, reads, transfers, audit replay, metrics, and host listing. Wire schema: [docs/RUNNER-PROTOCOL.md](docs/RUNNER-PROTOCOL.md).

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

### Security

- `http.fetch` rejects private, loopback, link-local, CGNAT, and cloud-metadata addresses before connecting; an optional `network.allowHosts` allowlist restricts requests to explicit hosts. Responses are capped at 512 KB, with a 20-second timeout and at most 3 redirects.
- Full access mode never bypasses the critical-risk block (`blockCritical`) or emergency stop, and denied `http.fetch` requests never open a connection.
- The runner endpoint authenticates with the same pairing token before any op, applies policy profiles and critical blocking, records every execution in a hash-chained audit log, and never claims sandbox enforcement it cannot provide.

### Fixed

- Tagged-block detection now finds language labels that renderers place outside `<pre>` (Venice AI) and falls back to the document when an adapter's message container is stale, so a chat reply can no longer be silently ignored.
- Agent mode now follows the browser tab instead of the exact conversation URL. Sites that mint a conversation id only after the first message (Venice AI, ChatGPT) no longer switch it off silently mid-conversation.
- Tagged-block collection always scans the document and uses the adapter container only to resolve messages, so an empty duplicate scroller can no longer hide every reply.
- Detection latency: tagged fences are processed within about a second instead of waiting on multi-second scan and streaming gates; temporarily incomplete blocks are retried rather than blacklisted.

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
