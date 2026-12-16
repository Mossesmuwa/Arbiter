# Architecture

This document describes how Arbiter 0.2.0 is put together: the processes, the message flow, the execution engine, the approval model, and the seams that future work can extend.

- Product overview and quick start: [README](../README.md)
- Wire protocol: [PROTOCOL.md](PROTOCOL.md)
- Threat model: [SECURITY.md](SECURITY.md)
- Release checklist: [ACCEPTANCE.md](ACCEPTANCE.md)

## Design principles

1. **The AI proposes; the human decides.** No model output reaches a shell without an approval decision or an explicit, narrow policy that the user enabled.
2. **Local first.** The service binds to loopback, stores data under the user profile, and has no cloud component.
3. **One execution path.** The extension, control panel, MCP bridge, and desktop shell all use the same WebSocket protocol and the same engine. There is no side door for MCP.
4. **Plain ESM, no build step for the service or panel.** The service is Node.js ESM. The control panel is static HTML/CSS/JS. The Firefox add-on is plain MV3. `ws` is the only runtime dependency.
5. **Platform-specific behavior behind an adapter.** The engine never calls Windows APIs directly.
6. **Honest failure.** Timeouts deny, emergency stop blocks, output truncation is visible, and denied requests never touch disk or spawn a process.

## Component map

| Component | Location | Responsibility |
| --- | --- | --- |
| CLI / service host | `src/index.js` | Parse flags, load config, construct services, bind HTTP/WS, handle signals, write PID file |
| Config | `src/config.js` | Defaults, token generation, root/project normalization, limits, persistence, paths |
| Logger | `src/logger.js` | Console/file logging with token and bearer redaction |
| HTTP server | `src/server/http.js` | Static control panel, `/health`, `/api/bootstrap`, XPI download, security headers |
| WebSocket server | `src/server/ws.js` | Upgrade/origin checks, token handshake, message routing, broadcast, heartbeat |
| Execution engine | `src/engine/engine.js` | Validation, risk call, approval policy, spawn, output streaming, cancellation, history |
| Approval queue | `src/engine/approvals.js` | Pending promises, timeouts, first-decision-wins resolution |
| Risk engine | `src/engine/risk.js` | Pattern-based classification into low/medium/high/critical and read-only |
| Terminal sessions | `src/engine/sessions.js` | Long-lived processes, stdin, output buffers, stop/restart semantics |
| Workspace service | `src/engine/files.js` | Path-guarded reads, searches, trees, and approval-gated mutations |
| Machine service | `src/engine/system.js` | Processes, ports, Git, screenshot, clipboard, open target |
| Audit log | `src/engine/audit.js` | Append-only JSONL with rotation |
| Platform contract | `src/platform/adapter.js` | Interface implemented by each OS |
| Windows adapter | `src/platform/windows.js` | Tool discovery, spawn descriptors, process-tree kill, toasts, startup entry |
| Linux adapter | `src/platform/linux.js` | bash/node/python3/pwsh, process groups, `/proc` inspection, XDG/systemd startup |
| Platform factory | `src/platform/factory.js` | Selects the adapter for the current OS; unknown platforms fail closed |
| MCP bridge | `src/mcp/mcp-server.js` | stdio MCP server that acts as a WebSocket client of the local service |
| Control panel | `public/` | Browser UI for approvals, runs, terminals, files, history, settings |
| Browser add-on | `extension/` | Chat-page integration, HUD, pairing, tagged-block execution (Firefox + Chromium) |
| Desktop scaffold | `desktop/` | Tauri v2 shell, not compiled or shipped in 0.1 |
| Installer | `installer/`, `scripts/` | Per-user install, startup, shortcuts, uninstall, XPI build |

## Startup and shutdown

`src/index.js` is the only entry point for the service.

```text
parse args
  → Config.load()                    read/create config.json, token, root normalization
  → AuditLog                        open %USERPROFILE%\.arbiter\audit.jsonl
  → createPlatformAdapter()         WindowsAdapter.init() or LinuxAdapter.init(): detect runtimes
  → ExecutionEngine                 approvals, sessions, restored history tail
  → FileService / SystemService     share config, platform, engine, audit
  → HTTP listen on 127.0.0.1:port   static panel + health/bootstrap
  → WebSocket server attached       /ws on the same HTTP server
  → write arbiter.pid
```

The port defaults to `17373`. It can be overridden by `--port`, or by editing `config.json`. If binding fails with `EADDRINUSE`, the process probes `/health`; if the response identifies an Arbiter instance, the new process exits `0` to avoid a duplicate. Otherwise it exits `1` with a clear error.

Shutdown (`SIGINT`, `SIGTERM`, uncaught exception, or unhandled rejection) closes the WebSocket server, kills running process trees, stops terminal sessions, denies pending approvals, waits up to 2.5 seconds for runs to finish, removes the PID file, and exits.

## End-to-end message flow

### Command execution

```mermaid
sequenceDiagram
  participant AI as AI chat page
  participant CS as Content script
  participant BG as Extension background
  participant WS as WebSocket /ws
  participant EN as ExecutionEngine
  participant AP as ApprovalManager
  participant OS as PowerShell/Node/Python

  AI->>CS: reply with a tagged arbiter block
  CS->>CS: parse, validate, queue (max 5)
  CS->>BG: exec.request
  BG->>WS: exec.request
  WS->>EN: submitExec()
  EN->>EN: validate runtime, cwd, timeout, risk
  alt critical-risk and blockCritical
    EN-->>WS: exec.denied (blocked-critical)
  else needs approval (always, for critical)
    EN->>AP: create approval (5 min)
    EN-->>WS: approval.request
    WS-->>CS: approval.request
    CS->>CS: render approval card
    CS->>BG: approval.decision
    BG->>WS: approval.decision
    WS->>EN: decideApproval()
    EN->>AP: resolve (first decision wins)
    AP-->>EN: approve/deny/timeout
  end
  alt approved
    EN->>OS: spawn descriptor
    OS-->>EN: stdout/stderr chunks
    EN-->>WS: exec.started, exec.output*
    WS-->>CS: streamed output
    OS-->>EN: close(code, signal)
    EN-->>WS: exec.exit
    CS->>CS: render result card
    CS->>AI: optional follow-up with real output
  else denied
    EN-->>WS: exec.denied
  end
```

The key ordering details:

- `exec.queued` is sent before the `approval.request`, so the requesting client can associate the request with its approval.
- `approval.request` is broadcast to every authenticated client. Any client may decide; the first decision wins.
- A denied request produces `exec.denied` and **no** `exec.started` or output.
- A run that times out is killed and finishes with `exec.exit` where `timedOut: true`.
- A cancelled or emergency-stopped run finishes with `exec.exit` where `cancelled: true`.

### Approval decision

```mermaid
stateDiagram-v2
  [*] --> Pending: requestApproval()
  Pending --> Approved: approve (once/session)
  Pending --> Denied: deny
  Pending --> TimedOut: 5 min timeout
  Pending --> Denied: emergency stop
  Pending --> Denied: service shutdown
  Approved --> [*]: start run / mutation
  Denied --> [*]: record denied
  TimedOut --> [*]: record denied
```

`ApprovalManager` normalizes any decision other than `approve` or `timeout` to `deny`. The `scope` is `once` or `session`; `session` remembers a hash of the action for the lifetime of the service process.

## WebSocket protocol summary

All messages are JSON text frames on `ws://127.0.0.1:17373/ws`. Every frame has `type` and a server-added `ts`. Protocol version is `1`, carried in `hello`.

### Handshake

```json
{
  "type": "hello",
  "v": 1,
  "role": "extension",
  "clientId": "firefox-7f3a",
  "token": "<pairing token>",
  "client": { "name": "Arbiter Firefox", "version": "0.1.0" }
}
```

Roles: `extension`, `control`, `desktop`, `cli`. The server replies `hello.ok` with capabilities, emergency state, public config, pending approvals, active runs, terminals, recent history, and stats. Invalid token → `hello.error` with `code: "bad-token"` (or `rate-limited`) and a close. Clients have 10 seconds to authenticate.

Only `control`, `desktop`, and `cli` may change settings and startup; the extension cannot silently reconfigure the sandbox.

### Core message groups

| Group | Messages |
| --- | --- |
| Session/auth | `hello`, `hello.ok`, `hello.error`, `ping`, `pong` |
| Execution | `exec.request`, `exec.queued`, `exec.started`, `exec.output`, `exec.exit`, `exec.denied`, `exec.error`, `exec.cancelling`, `exec.cancel`, `exec.cancel.result` |
| Approvals | `approval.request`, `approval.decision`, `approval.decision.result`, `approval.resolved`, `approvals.list`, `approvals.list.result` |
| Terminals | `session.start`, `session.queued`, `session.started`, `session.output`, `session.input`, `session.stopping`, `session.write`, `session.write.result`, `session.stop`, `session.stop.result`, `session.list`, `session.list.result`, `session.output.result`, `session.denied`, `session.error`, `session.exit` |
| Files | `fs.list`, `fs.read`, `fs.stat`, `fs.tree`, `fs.search`, `fs.roots`, `fs.reveal`, `fs.write`, `fs.patch`, `fs.copy`, `fs.mkdir`, `fs.move`, `fs.delete`, and matching `.result` / `fs.error` |
| Projects | `project.list`, `project.add`, `project.remove`, and results |
| Machine | `system.info`, `system.git`, `system.processes`, `system.ports`, `system.screenshot`, `system.clipboard.read`, `system.clipboard.write`, `system.open`, `process.kill`, and results |
| State/settings | `runs.list`, `history.list`, `config.get`, `config.set`, `config.updated`, `config.result`, `startup.get`, `startup.set`, `startup.result` |
| Safety | `emergency.stop`, `emergency.state` |

`docs/PROTOCOL.md` is the primary protocol document for the v1 core. It also covers terminal sessions, workspace inspection (`fs.stat`/`fs.tree`/`fs.search`), `fs.patch`/`fs.copy`, and the `system.*` group; the table above is a quick index, not a substitute for it. If you are building a client, read both and verify exact field names against `src/server/ws.js`.

### Message validation

- Maximum frame: 512 KB. Binary frames are rejected.
- `exec` command length: 16,384 characters.
- Timeouts are clamped to `[1000, 1,800,000]` ms.
- Unsupported runtimes are rejected unless the platform advertised them in `hello.ok.capabilities`.
- `cwd` must exist, be a directory, and be inside an allowed root or project.
- File paths are canonicalized and checked before existence.
- Unknown message types return `{ "type": "error", "code": "unknown-type" }`.

## Execution engine

`ExecutionEngine.submitExec()` is the single command path.

```text
shutting down?          → deny("shutting-down")
emergency engaged?      → deny("emergency-stop")
duplicate request?      → deny("invalid")
concurrency exhausted?  → deny("busy")
runtime valid/available?→ deny("invalid")
command non-empty/len?  → deny("invalid")
cwd resolves inside?    → deny("invalid")
risk = analyzeCommand()
deny rule matches?      → deny("rule")
access "read" and not (risk low and readOnly)? → deny (no card)
critical and blockCritical? → deny("blocked-critical")
critical?               → ALWAYS an approval card (never auto-approved)
protected path touched? → ALWAYS an approval card (denied in read mode)
allow rule / session approval hash / read-only policy? → auto-approve
access "full"?          → run without a card (still audited)
autoApproveReadOnly and risk low+readOnly? → auto-approve (by: policy)
otherwise               → create approval, wait for human
approve                 → spawn, stream, finish
deny/timeout            → record denied, no spawn
```

### Spawn descriptors

The checked-in `runtime` is passed to the platform adapter, which builds the actual process:

| Runtime | Windows implementation |
| --- | --- |
| `powershell` | `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <tmp>\run.ps1`; user command is written to `command.ps1` with a UTF-8 BOM; wrapper sets UTF-8 output, continues on non-terminating errors, and propagates `$LASTEXITCODE` |
| `pwsh` | Same wrapper shape using `pwsh.exe` |
| `cmd` | Temporary `.cmd` file with `chcp 65001` and `@echo off`, run with `/d /s /c` |
| `node` | `node -e <command>` for short code, or a temporary `.cjs` file for long/NUL-containing code |
| `python` | `python -u -c <command>` or `python -u <tmp>.py`; falls back to `py -3` |

On Linux, the adapter maps `bash` to `bash -lc`, `node` to `node -e` (or a temp `.mjs`), `python3` to `python3 -u -c`, and `pwsh` to the same wrapper shape when installed. Each run is `detached: true` and gets its own process group; timeout/cancel sends `SIGTERM` to the group, then `SIGKILL` after a grace period.

Spawn options set `windowsHide` on Windows, remove `ARBITER_TOKEN` and `ARBITER_HOME` from the child environment, force Python UTF-8 and unbuffered output, and use `stdio: [ignore|pipe, pipe, pipe]`.

### Output and completion

- stdout and stderr are decoded as UTF-8, chunked, sequence-numbered, and emitted as `exec.output`.
- Up to 2 MB total output is streamed per run (`maxOutputBytes`). After the cap, a single notice is emitted, `truncated` becomes true, and later chunks are dropped while the process continues.
- Up to 512 KB per stream is retained for history/results.
- Completion emits `exec.exit` with `code`, `signal`, `timedOut`, `cancelled`, `durationMs`, `truncated`, and `pid`.
- History keeps the most recent 200 entries, seeded from the audit log on startup.

### Cancellation and timeouts

- `exec.cancel` looks up an active run and kills its process tree; the run finishes with `cancelled: true`.
- If the request is still waiting for approval, cancellation denies the approval instead.
- Timeouts are per run and start when the child emits `spawn`. The platform adapter kills the tree with `taskkill /PID <pid> /T /F`, with a `SIGKILL` fallback.
- Timeout and cancel are intentionally different: `timedOut` and `cancelled` are separate flags.

### Network access

Commands run with the signed-in user's OS permissions, including that account's network access. Arbiter does not sandbox the child process or proxy its network egress, so an approved command can reach any host the user can reach, and its output streams back like any other run. A model can therefore request a command that fetches a URL and read the response in the chat, either from the result card or from an auto-sent follow-up.

The normal controls still apply: the request requires approval unless it matches read-only auto-approval, the risk engine classifies it first, a denied request never spawns a process, and the run is audited. Emergency stop kills active runs, but it cannot recall data a command has already printed. Review network commands like any other outbound action; see [SECURITY.md](SECURITY.md).

The tagged-block tool `http.fetch` is the narrow, first-class alternative to a download command. It is executed by the local service, not a shell:

```json
{"tool":"http.fetch","url":"https://example.com/data.json","method":"GET","headers":{"Accept":"application/json"},"reason":"Fetch JSON"}
```

- `GET` and `POST` only; a `body` is allowed with `POST` only, and the URL must be `http` or `https`.
- Response capped at 512 KB, 20-second timeout, and at most 3 redirects.
- Requires approval in Ask mode. Denied requests never connect.
- Private, loopback, link-local, CGNAT, and cloud-metadata addresses are rejected before connecting. The optional `network.allowHosts` config allowlist restricts requests to explicit hosts.
- The result carries the HTTP status, selected headers, and body, and flows back into the chat like command output.

## Approval lifecycle

Approvals are in-memory. They do not survive a service restart.

1. `createApproval()` stores a pending promise, an expiry timestamp, and a hash of the action. It emits `approval.request` on a microtask so `exec.queued` can be sent first.
2. A native Windows toast is shown if notifications are enabled. Notifications are best-effort and never gate execution.
3. Any authenticated client can send `approval.decision`. The first valid decision resolves the promise and clears the timeout.
4. On approval with `scope: "session"`, the action hash is stored in `sessionAllows`; later identical actions skip the queue until the service restarts.
5. On `deny`, `timeout`, emergency stop, or shutdown, the action is recorded as denied and the caller receives the denial reason.
6. `approval.resolved` is broadcast to all clients and appended to the audit log.

Session approval hashing covers `kind`, `command`, `runtime`, `path`, and `targetPath`, so it is **exact-action** approval, not a wildcard. The default approval timeout is 300 seconds (`approvalTimeoutMs`).

File mutations reuse the same queue. `FileService.executeMutation()` calls `engine.requestApproval()`, waits for a decision, then performs the action. A denied or timed-out write never reaches the filesystem. `file_delete` refuses to delete an allowed root even if approved.

### Critical-risk policy

The engine calls `analyzeCommand()` before deciding anything. A `critical` result always forces an approval card (flagged critical, with a CRITICAL notification), even in Full access, and it skips session approvals, allow rules and read-only auto-approval. With `blockCritical: true` (default `false`) it instead records `exec.blocked` and returns `blocked-critical` with no card. `risk.js` is intentionally conservative: unknown commands are at least medium, `cmd` is never auto-approvable, and `node`/`python` are always high risk.

### Read-only auto-approval

The only automatic approval path the user can enable is `autoApproveReadOnly`. It applies when **all** of these are true:

- the setting is enabled;
- the risk level is `low`;
- `readOnly` is true;
- the command is not `cmd`, `node`, or `python`.

The risk engine classifies a command as read-only only when every pipeline/segment matches a known read-only pattern and there are no write/network/secret tags. When in doubt, it asks.

### Access modes

With Agent mode on, the HUD exposes an **Access** selector for the current browser tab. The mode is sent with each request as `access` and only affects how that tab's requests are approved; it does not change service config.

| Mode | Value | Behavior |
| --- | --- | --- |
| **Ask each** | `ask` (default) | Every command needs an approval card. |
| **Read-only** | `read` | Only commands the risk engine classifies as low-risk and read-only run. Anything that can change the PC is denied with a clear message and **no** card. |
| **Full access** | `full` | Commands run without an approval card, except critical-risk commands and anything touching a protected path, which still stop and wait for you (or are refused with `blockCritical`). Emergency stop still stops running work and denies new work. |

Read-only applies the same `low` + `readOnly` test as `autoApproveReadOnly`, but does not require that setting and does not extend to `cmd`, Node, Python, or file/system mutations. Full access is still risk-classified first, so a critical command never reaches the spawn path without an explicit approval, and audit logging still records every run (`exec.requested`, `exec.auto_approved`/`exec.finished`). The mode is per tab and resets to Ask each on reload; MCP and control-panel callers do not send an access mode and keep the normal approval policy.

## Emergency stop

Emergency stop is global and synchronous from the client's perspective:

```text
setEmergency(true)
  → mark state (engaged, since, reason, by)
  → broadcast emergency.state
  → kill every active run's process tree (cancelled: true)
  → stop every terminal session
  → deny every pending approval
  → append emergency.engaged to audit
  → reject all new exec/session/file requests
```

Reset (`engage: false`) broadcasts the cleared state and appends `emergency.reset`. It does not restart anything. File mutations also observe emergency since they go through `requestApproval()`.

The control panel binds `Ctrl+Shift+E` to engage emergency stop. The extension HUD and MCP expose the same operation.

## Persistent terminals

`SessionManager` is deliberately simpler than a full ConPTY: stdin, stdout, stderr, a process tree, and timers. That is enough for dev servers, REPLs, watchers, and multi-step flows while keeping Arbiter dependency-free.

- A session starts through `session.start` and **always** requires approval (`kind: "session"`), even if an identical one-shot command would be auto-approved. Starting a long-lived process is treated as a higher-risk action.
- `shell.background` is the tagged-block alias for `session.start`: `{"tool":"shell.background","command":"npm run dev","title":"Dev server"}` starts the terminal and returns a `sessionId` for `session.write`, `session.read`, and `session.stop`. It appears in the HUD/panel Terminals list like any other session.
- At most 6 live sessions (`maxSessions`); the default maximum lifetime is 24 hours (`maxSessionMs`), after which the service stops the session with reason `policy`.
- Optional idle timeout (`sessionIdleTimeoutMs`, default 0 = disabled).
- `session.write` sends stdin with an optional newline. Writes are capped at 64 KB. `echo: false` hides the input from the event stream (used for the prompt setup and sensitive input).
- Output is streamed as `session.output` and buffered up to at least 64 KB / at most 2 MB, depending on config. `truncated` is reported when the cap is hit.
- For PowerShell sessions, Arbiter injects a quiet prompt and UTF-8 output encoding so streamed text is easier for the model to read.
- `session.stop` kills the process tree; `emergency.stop` stops all sessions.
- Terminal IDs are returned to the control panel, extension tool actions, and MCP (`start_terminal`, `write_terminal`, `read_terminal`, `stop_terminal`, `list_terminals`).

## Workspace service

`FileService` is the path-guarded file API. Every public operation resolves the path first:

```text
expand ~, %ENV%, $env:NAME, quotes, relative-to-first-root
  → path.resolve
  → canonicalPath() walks to the nearest existing ancestor and resolves symlinks
  → assertInsideRoots(allowed roots + projects)
  → containment checked BEFORE existence (outside paths never leak existence)
```

Read operations (`list`, `read`, `stat`, `tree`, `search`, `roots`, `reveal`) are not approval-gated, but are path-guarded. Mutations (`write`, `patch`, `copy`, `mkdir`, `move`, `delete`) are path-guarded **and** approval-gated.

Limits and behavior:

| Operation | Limit / behavior |
| --- | --- |
| Read | 2 MB max, default 256 KB; binary files return metadata only; optional 1-based line range |
| List | 1,000 entries; directories first, then case-insensitive name sort |
| Tree | Depth 0–8, 2,000 entries max; skips `node_modules`, `.git`, `dist`, `build`, caches by default |
| Search | Literal or regex; optional comma-separated globs; 20,000 files scanned, 2,000 matches max, 5 context lines max; binary files skipped |
| Patch | Exact `find`/`replace`; up to 50 edits; refuses ambiguous matches unless `all: true`; rejects symlinks and binaries; atomic temp-file replace |
| Write | 5 MB max; `createDirs` optional; refuses symlink targets |
| Copy | Copy file or directory; target must not exist; recursive |
| Delete | Recursive requires `recursive: true`; refuses allowed roots; symlink-aware |
| Projects | Max 50; project paths are also treated as allowed roots |

The path guard protects Arbiter's file tools. It does not constrain a command you approve in PowerShell, which runs with your full user privileges. See [SECURITY.md](SECURITY.md).

## Machine service

`SystemService` provides read-only inspection plus sensitive actions. All use the platform adapter or direct `execFile` calls with timeouts and bounded buffers.

| Capability | Approval | Notes |
| --- | --- | --- |
| System info | No | OS, CPU, memory, Node, PowerShell version, capabilities |
| Git status/diff/log | No | Requires a repo inside an allowed root; read-only Git commands |
| Process list | No | Sorted by memory, optional name filter, limit |
| Listening ports | No | `Get-NetTCPConnection -State Listen` |
| Kill process | Yes (`kind: process`) | Refuses to kill the Arbiter service PID; `taskkill /T /F` |
| Screenshot | Yes (`kind: screenshot`) | PNG captured to the data `tmp` directory; MCP returns image content |
| Clipboard read | Yes (`kind: clipboard_read`) | Treated as high risk because clipboards contain secrets |
| Clipboard write | Yes (`kind: clipboard_write`) | 200 KB max |
| Open URL/path | Yes (`kind: open_url` / `open_path`) | Uses the default browser/app |
| Reveal in Explorer | No (file read path) | Opens the path in Explorer via the adapter |

Screenshots and clipboard reads are privacy-sensitive even though they are read-only; they always require approval. They do not participate in read-only auto-approval.

## Platform adapter seam

`PlatformAdapter` in `src/platform/adapter.js` is the OS contract:

| Member | Purpose |
| --- | --- |
| `id`, `name` | Stable identifier and display name |
| `init()` | Detect tools and versions |
| `capabilities` | Runtime strings advertised in `hello.ok` |
| `buildSpawn(runtime, command, { cwd })` | One-shot command descriptor |
| `buildPersistent(runtime, { cwd })` | Interactive session descriptor |
| `spawnOptions(cwd, { stdin })` | Child-process options and environment scrubbing |
| `killTree(pid, child)` | Best-effort process-tree termination; must not throw |
| `notify(notification)` | Native notification |
| `openPath(target)` | Reveal/open in the OS file manager |
| `getSystemInfo()` | Machine/runtime description |
| `getStartup()` / `setStartup(enabled)` | Run-at-login integration |
| `dispose()` | Release resources |

`factory.js` selects `WindowsAdapter` on `win32` and `LinuxAdapter` on `linux`; unknown platforms fail closed. Adding a platform means implementing this interface and registering it in the factory; the engine, HTTP/WS server, MCP bridge, and UI should not need changes. The Linux adapter is implemented but experimental — see [LINUX.md](LINUX.md).

## Audit and redaction

The audit log is `%USERPROFILE%\.arbiter\audit.jsonl` (or `ARBITER_HOME`). It is append-only JSONL, written synchronously so entries survive a crash. Rotation occurs at 10 MB to `audit.jsonl.1`.

Recorded events include:

- `exec.requested`, `exec.auto_approved`, `exec.blocked`, `exec.finished`, `exec.denied`, `exec.cancelled`
- `approval.resolved`
- `session.requested`, `session.started`, `session.input`, `session.stopped`, `session.exited`, `session.blocked`, `session.denied`
- `file.*` mutations and denials
- `process.killed`, `screen.captured`, `clipboard.read`, `clipboard.written`
- `emergency.engaged`, `emergency.reset`
- `config.updated`, `startup.changed`, `project.added`, `project.removed`

Redaction is applied when `redactAudit` is true (default). `src/util/redact.js` scrubs key/value secrets (password, token, API key, authorization), GitHub/Slack/OpenAI/AWS-style tokens, JWTs, private-key blocks, and URL userinfo. Paths and IDs are preserved. The logger separately redacts `"token":"..."` and `Bearer ...` values.

Important: redaction applies to **persisted** records. The live approval UI intentionally shows the real command so the user can make an informed decision. Streamed command output is not automatically secret-scrubbed; if a command prints a secret, treat the result card and any follow-up message as sensitive.

## Concurrency, timeouts, and backpressure

| Control | Default | Notes |
| --- | --- | --- |
| `maxConcurrent` | 4 | Additional commands are denied with `busy` |
| `maxSessions` | 6 | Live persistent terminals |
| `maxSessionMs` | 24 h | Terminal lifetime cap |
| `defaultTimeoutMs` | 120 s | Per command |
| `maxTimeoutMs` | 30 min | Hard clamp |
| `approvalTimeoutMs` | 5 min | Timeout denies |
| `maxOutputBytes` | 2 MB | Per run; truncation is flagged |
| `maxMessageBytes` | 512 KB | WebSocket frame |
| Output buffer skip | 4 MB | Broadcast skips `exec.output` to a slow client above this `bufferedAmount` |
| Heartbeat | 30 s | Ping/pong; dead clients terminated |
| Auth deadline | 10 s | First frame must be `hello` |
| Auth failure limit | 12/min/IP | Then `rate-limited` |

The service does not queue an unbounded number of commands. It rejects at the concurrency limit rather than silently accumulating work. A slow WebSocket client is protected by `bufferedAmount` checks for output frames, but other event frames are still sent.

## Extension design

The add-on targets Firefox 115+ with MV3 `background.scripts` (not a service worker), because Firefox event pages and long-lived ports behave differently from Chromium.

### Background page

`extension/background.js`:

- owns one WebSocket to the service and reconnects with backoff;
- authenticates with role `extension`, the stored token, and a stable client id;
- keeps the last-known server info, capabilities, config, emergency state, approvals, runs, recent results, and per-tab agent mode;
- fans state to `arbiter-hud` ports (chat pages) and `arbiter-ui` ports (popup/options);
- pings every 25 seconds and treats a 70-second silence as a dead connection;
- uses a 30-second alarm and long-lived HUD ports to keep the event page alive;
- never executes commands itself; it forwards decisions and requests.

### Content scripts

`extension/content/adapters.js`, `hud.js`, and `content.js` run on chat pages (excluding localhost). The orchestrator:

1. Detects the site adapter by hostname. Abliterator.ai, ChatGPT, Claude, Grok, Perplexity, and Venice AI have specific hints; ChatGPT and Venice AI guest chat are confirmed without an account. DeepSeek, Mistral/Le Chat, and Copilot keep selector hints, but their live pages could not be inspected; every other site, including Gemini and Poe, falls back to the generic composer/send/container heuristics.
2. Mounts a HUD with connection status, agent-mode toggle, an access-mode selector (only while Agent mode is on), emergency stop, and links to the control panel/options.
3. Observes the DOM for fenced blocks tagged `arbiter`. It ignores plain PowerShell fences and other code fences. Collection always scans the document; the adapter container is only a hint for resolving which message a block belongs to, since some sites render empty duplicate scrollers.
4. Waits for a block to be stable (about 450 ms) and for streaming to settle (2.5 seconds of grace) before parsing. DOM mutations debounce scans at 200 ms, and a periodic scan runs every second.
5. Parses one JSON object per block. Allowed runtimes are `powershell`, `pwsh`, `cmd`, `node`, `python`; invalid blocks are ignored with a toast. Tool items (`http.fetch`, `shell.background`) are recognized ahead of command and action items.
6. Enables agent mode per browser tab and performs a **baseline scan** first, so enabling agent mode does not replay old commands already in the conversation. Sites such as Venice AI and ChatGPT mint a conversation id only after the first message, so scoping to the URL would switch agent mode off mid-conversation.
7. Queues at most 5 commands per assistant message and runs them sequentially, waiting for each terminal result.
8. Renders a result card with live stdout/stderr, exit code, duration, truncation, and cancel/send controls.
9. Optionally sends the real result back to the chat as a follow-up message. Automatic sends are throttled (8 per 10-minute window); manual **Send result to chat** is always available.

**Reload safety.** A tagged block that reaches the queue is written to extension storage (`browser.storage.local`, key `arbiter.executedBlocks`) under a key built from the adapter id, the conversation key, and a hash of the block text. The scan skips any block whose key is stored, so reloading the chat, reopening it in another tab, or re-enabling Agent mode never replays a block that already produced a run. The baseline scan covers the live document; the persisted keys cover reloads. The map is capped at 2,000 entries, oldest first, and storage failures (for example private windows) degrade to the in-memory set.

The content script never sees the pairing token. Pairing is handled by `content/pair.js` on localhost pages, which verifies `event.source === window`, the same origin, the expected message shape, and that the port matches the panel's origin. It then forwards the token to the background page over `browser.runtime.sendMessage`.

### Teaching the model

The extension ships an agent prompt template and can send it to the active conversation from **Teach AI** in the browser popup or **Teach AI to use Arbiter** in the HUD. The prompt tells the model to use `arbiter` fences, one JSON command per block, at most 5 blocks per reply, to respect Agent mode and the selected Ask/Read/Full access mode, never invent output, and continue from `[ARBITER RESULT ...]` follow-ups. It also describes the `http.fetch` and `shell.background` tools. The prompt is editable in the extension options. Chat sites do not expose their system-role prompt to extensions, so this is sent as a regular chat message. The button will not overwrite a non-empty composer draft or change Agent mode/access permissions.

### Site adapters

`makeAdapter(config)` exposes `getComposer`, `getSendButton`, `getMessagesContainer`, `isStreaming`, `readComposer`, `setComposerText`, `submit`, `resolveMessageElement`, `messageKey`, `isUserMessage`, and `getConversationId`. The form uses conservative selectors plus layout heuristics:

- composer: visible editable textarea/contenteditable near the bottom, excluding search fields and Arbiter UI;
- send: visible submit/send button near the composer, avoiding stop/attach/menu buttons;
- messages: semantic article/message containers, then class-name heuristics;
- streaming: stop button or streaming attributes/classes.

Chat sites change markup frequently. Adapters are intentionally heuristic rather than a brittle list of private class names.

## Control panel

The control panel is static, dependency-free HTML/CSS/JS served by `src/server/http.js`.

- `/` serves `public/index.html`; assets come from `public/assets/`.
- `/health` returns name, version, protocol, platform, emergency state, stats, and uptime.
- `/api/bootstrap` returns the pairing token only when the `Host` header matches the loopback port and the request origin is same-origin or an extension origin. It adds CORS headers only for extension origins.
- `/download/extension.xpi` serves the built XPI if present; otherwise 404 with a build hint.
- HTML responses set a strict CSP (`default-src 'self'`, no inline scripts, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, and a restrictive permissions policy.
- API responses are `no-store`.

The panel opens a WebSocket with role `control`, stores the token in `sessionStorage` (never in the URL), and reconnects on failure. Views cover Overview, Approvals, Runs, Terminals, Files, History, and Settings. Pairing uses `postMessage` to the localhost content script; the token is never placed in a query string or fragment.

## Installer and desktop

### Installer

`scripts/build-installer.ps1` stages `installer/payload/` and builds:

- `dist/ArbiterSetup-0.2.0.exe` with Inno Setup 6 (`installer/arbiter.iss`) or an IExpress fallback;
- `dist/ArbiterSetup-0.2.0.zip` as a last-resort fallback.

The Inno script installs per-user (`PrivilegesRequired=lowest`) to `%LOCALAPPDATA%\Programs\Arbiter`, creates Start Menu shortcuts, writes an HKCU `Run` entry for optional startup, and registers an uninstaller. `scripts/install.ps1` performs the copy, hidden launcher, shortcut, startup, and uninstall-entry work from a checkout; `scripts/uninstall.ps1` stops the service and removes installation artifacts. The EXE uninstaller removes program files and the startup entry; it does not delete `%USERPROFILE%\.arbiter` (see the checklist in [ACCEPTANCE.md](ACCEPTANCE.md)).

The extension is packaged separately as `dist/arbiter-extension.xpi` by `scripts/build-extension.ps1`. Firefox requires a manual **Install Add-on From File** for an unsigned XPI.

### Desktop (not shipped)

`desktop/` contains a Tauri v2 scaffold:

- a splash UI that polls `http://127.0.0.1:17373/health` and then navigates to the control panel;
- a tray menu for Open Control Panel, Start Service, Stop Service, Emergency Stop, and Quit;
- single-instance behavior;
- service start/stop via `node ... --background` and `taskkill`.

It was **not compiled** in the build environment, has no committed icons, and produces no binary in 0.1. The engine and panel do not depend on it. See `desktop/README.md` for build prerequisites.

## Failure modes and extension points

| Failure | Behavior |
| --- | --- |
| Service not running | Extension reconnects; MCP auto-starts unless disabled; `/health` fails |
| Bad token | `hello.error`; extension shows pairing error; MCP reports rejection |
| Port in use by another app | Process exits 1 with a clear log message |
| Port in use by Arbiter | New process exits 0; existing service keeps running |
| Unsupported runtime | `exec.denied` with `reason: "invalid"` |
| Missing cwd/outside roots | `exec.denied` with `reason: "invalid"` before approval |
| Approval timeout | Denied; no execution |
| Output over cap | Truncated flag; process continues until exit or cancel |
| WebSocket client too slow | Output frames skipped above 4 MB buffered; other events still sent |
| Service crash | Running children are killed on shutdown where possible; audit entries already written survive |

Natural extension points:

- **New platform:** implement `PlatformAdapter` and add a branch in `factory.js`.
- **New runtime:** add detection and a descriptor in the adapter, advertise the capability, and extend `RUNTIMES` in the engine/sessions.
- **New AI site:** add an adapter config in `extension/content/adapters.js` and a hostname branch in `detect()`; keep generic heuristics as the fallback.
- **New MCP tool:** add a schema to `TOOLS`, a `callTool` branch, and a protocol message if the existing groups do not cover it. Route execution through the service, never spawn locally.
- **New panel view:** add a nav item and a render function in `public/assets/`; use the existing WS client and state shapes.
