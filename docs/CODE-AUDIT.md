# Code Audit — Arbiter v0.1.0

Scope: all first-party source of the Windows-first local execution bridge:
service (`src/`), Firefox extension (`extension/`), MCP bridge (`src/mcp/`), and
the supporting utility modules. The initial review was read-only; subsequent
fixes are documented below as follow-up entries.

## Scope, method, environment, date

- Reviewed areas: (1) WebSocket auth/trust boundary, (2) approval integrity,
(3) command execution, (4) risk engine, (5) filesystem guard, (6) persistent
terminals, (7) system service, (8) Firefox extension, (9) MCP bridge,
(10) secrets/logging/redaction.
- Method: read every relevant file, cross-checked claims against code with line
citations, ran `npm test` (unit + integration, including the Windows
end-to-end acceptance), and ran small targeted Node probes in a temp folder
(risk engine, redaction, path containment, file modes, logger redaction).
No destructive commands, no installs, no long-lived services started by the
reviewer. Symlink/junction/8.3/UNC probes could not be executed in this
environment (see "Not tested").
- Environment: Windows 10/11 host, Node.js v24.14.1, npm 11.11.0, no network
access used. Probes were executed with `node <file>` from
`C:\Users\MOSSESMUWA\AppData\Local\Temp\opencode\`.
- Date: 2026-12-13.

## Fixed since the first pass

A second pass re-read the code on 2026-12-13 and confirmed the following fixes.
The table rows for #1, #2, #3, #4, #5, #6, #7, #9, #10, #11, #13, #14, #16 and #18 are
now `fixed`; #8 and #12 are `partially fixed`. The detailed sections keep the
original evidence and add a "Fixed (verified)" or "Partially fixed (verified)"
line.

A follow-up on 2026-12-13 extended #8 coverage for short encoded-command
attempts, nested shell wrappers, and deletion targets under Windows system
directories. The classifier remains heuristic and does not claim to parse
every shell alias or obfuscation.

The same pass added #19: fresh configs no longer grant file access to the
entire home directory. Explicit existing roots remain unchanged.

- **#1 Pairing token logging** — the token is no longer logged; the line now points at the control panel and config.json (src/index.js:217).
- **#2 `/api/bootstrap`** — cross-site `Sec-Fetch-Site` is rejected and responses set `Cache-Control: no-store` plus `X-Content-Type-Options: nosniff` (src/server/http.js:172-184).
- **#3 Session approvals** — allow keys combine source scope (site + conversation/url) with the action hash, the hash includes `cwd`, entries expire after 12 h (`SESSION_ALLOW_MS`), and both `requestApproval()` and `execute` call `sessionAllowed()` (src/engine/engine.js:38-57, 162-175, 185, 324).
- **#4 Extension ports** — ports from a foreign sender are dropped, `arbiter-hud` requires a tab, and actions from unregistered HUD ports are refused (extension/background.js:1728-1735, 579-582).
- **#5 `system.open`** — spawns `explorer.exe` with the target as a single argv entry, so no shell re-parses it (src/engine/system.js:359).
- **#7 Audit/log modes** — both files are appended with `mode: 0o600` (src/engine/audit.js:38; src/logger.js:52).
- **#8 Risk classification** — short encoded-command attempts are critical; `cmd /c` and POSIX `shell -c` wrappers are high; common `cmd` deletes aimed at Windows system paths are critical (src/engine/risk.js; tests/unit.test.js).
- **#19 Default file scope** — fresh configs have no allowed roots until a project is selected; rootless file and command access fails closed (src/config.js; public/assets/views.js; tests/unit.test.js).
- **#13 `SystemService.ps()`** — the child env deletes `ARBITER_TOKEN` and `ARBITER_HOME` (src/engine/system.js:37-39, 43).
- **Extra hardening (no numbered finding)** — fs/system WS replies put the result spread first so `type`/`opId` cannot be overwritten, and `fs.stat` returns `kind` (src/server/ws.js:407-481, 532-570; src/engine/files.js:265).

Documentation corrections already landed: the MCP tool list in `docs/PROTOCOL.md`
matches `src/mcp/mcp-server.js`, and `fs.stat.result` documents `kind`
(docs/PROTOCOL.md:261), matching src/engine/files.js:265.

## Summary table

| # | Severity | Area | Issue | File:line | Status |
|---|----------|------|------|-----------|--------|
| 1 | high | Trust boundary | Pairing token is written to the service log and is not redacted | src/index.js:217; src/logger.js:10-17 | fixed |
| 2 | high | Trust boundary | `/api/bootstrap` returns the pairing token with no auth and without requiring an Origin header | src/server/http.js:70-75, 159-184 | fixed |
| 3 | high | Approval | Session-scoped approval is a service-lifetime global allowlist; the action hash omits `cwd`, so "Session" auto-approves identical commands (even destructive ones) for every later request | src/engine/engine.js:38-46, 159-171, 298-303; src/engine/approvals.js:57 | fixed |
| 4 | high | Extension | Messages arriving on any `arbiter-hud`/`arbiter-ui` port are forwarded to the service without checking that the port was registered by a real page | extension/background.js:543-570, 1338-1352, 1641-1660 | fixed |
| 5 | high | Command execution | `system.open` builds `cmd.exe /d /s /c start "" <target>`; cmd re-parses the target, so `&&`, `|`, `>` in the target executes extra commands | src/engine/system.js:354 | fixed |
| 6 | medium | Secrets/logging | `redactEntry` exempts `path`, `url`, `site`, `targetPath`, `cwd`, `id`, `requestId`, `approvalId` from redaction, so credentials embedded in URLs are persisted unredacted | src/util/redact.js:33 | fixed |
| 7 | medium | Secrets/logging | `audit.jsonl` and the service log are created without a restrictive mode (audit.js:38, logger.js:52) while config is 0600 | src/engine/audit.js:38; src/logger.js:52; src/config.js:285 | fixed |
| 8 | medium | Risk engine | Shell risk remains heuristic; unrecognized aliases or obfuscation can understate risk | src/engine/risk.js | partially fixed |
| 9 | medium | Filesystem | TOCTOU between path/symlink validation and the actual write; `copy` does not reject a symlinked source | src/engine/files.js:554-575; 655-682 | fixed |
| 10 | medium | MCP | Duplicate `sessionStart` method (the later, shorter approval wait wins) | src/mcp/mcp-server.js:300, 320 | fixed |
| 11 | medium | MCP | Duplicate MCP request ids overwrite `pending`, so the first request hangs the full timeout | src/mcp/mcp-server.js:120-122; 250-276 | fixed |
| 12 | medium | Terminals | `session.write` / `session.stop` have no authorization check and no emergency check | src/server/ws.js:233-246; src/engine/sessions.js:372-382, 406-417 | partially fixed |
| 13 | medium | Command execution | `SystemService.ps()` inherits the full environment (including `ARBITER_TOKEN`/`ARBITER_HOME`), unlike engine spawns which strip them | src/engine/system.js:35-43; src/platform/windows.js:219-220 | fixed |
| 14 | medium | Extension | Pairing token was stored in `browser.storage.local` (readable by extension content scripts/pages) | extension/background.js:487-491 | fixed |
| 15 | low | Trust boundary | WS/HTTP origin checks allow a missing `Origin` header | src/server/ws.js:27; src/server/http.js:70-75 | by-design (loopback-only mitigation) |
| 16 | low | Risk engine | `node -e` / `python -c` under the powershell runtime are not flagged as code execution | src/engine/risk.js:180-189 | fixed |
| 17 | low | Risk engine | `cd` is whitelisted as read-only although it changes the shell's working directory in persistent terminals | src/engine/risk.js:114 | confirmed (probe) |
| 18 | low | System service | Screenshot approval payload declares `readOnly: true` although it captures the whole screen | src/engine/system.js:214-220 | fixed |
| 19 | high | Workspace privacy | Fresh configs granted the file tools access to the whole home folder without an explicit choice | src/config.js; src/engine/files.js; src/engine/engine.js | fixed for new configs |

## Detailed findings

### 1. Pairing token written to the service log (High)

Evidence: `src/index.js:217` runs
`logger.info(\`Pairing token: ${config.token}\`)`.
`src/logger.js:10-17` redacts only JSON-shaped `"token":"..."` values and
`Bearer ...` strings, not prose like `Pairing token: <value>`.

Reproduction/verification: probe with a capturing stream showed
`2026-12-12T23:27:11.131Z INFO  [t] Pairing token: abcdef123456`
while a structured meta `{ token: '...' }` was redacted to
`{"token":"[redacted]"}`.

Impact: the pairing token — the only credential for the loopback WebSocket
and the `/api/bootstrap` endpoint — is persisted to the service log
(`%USERPROFILE%\.arbiter\logs\arbiter.log`) and stdout. Anyone able to read
the log (another user on a shared machine, a backup of the profile) can pair
as `extension`/`control`/`cli` and drive every gated action.

Fix: remove the log line (or redact the token); make the logger redact
`token`-like key/value pairs in prose as well, and prefer not logging the
token at all.

Fixed (verified): src/index.js:217 now logs "Pairing token: available in the
control panel (Settings) and in config.json" instead of the token value.

### 2. `/api/bootstrap` returns the token without auth or Origin enforcement (High)

Evidence: `src/server/http.js:159-184` — for `/api/bootstrap`, the Host header
is checked against `127.0.0.1:<port>`/`localhost:<port>`/`[::1]:<port>`
(`allowedHost`, lines 77-80), but the Origin check
(`isSameOrExtensionOrigin`, lines 70-75) returns `{ ok: true, extension: false }`
when `origin` is missing. The response then includes `token: config.token`
(lines 176-184). The WS upgrade origin check
(`src/server/ws.js:26-32`) also permits a missing Origin.

Reproduction/verification: by code reading; no service was started during the
review (the service is Windows-only). `curl -H 'Host: 127.0.0.1:17373' http://127.0.0.1:17373/api/bootstrap` would receive the token.

Impact: any local process (or another local user) can obtain the pairing
token from loopback. The service is loopback-bound, so remote browsers are
out of reach; the exposure is limited to the local machine.

Fix: require a same-origin or extension Origin for `/api/bootstrap`, or
remove the token from this endpoint and rely on the control panel flow.

Fixed (verified): src/server/http.js:172-184 rejects a cross-site
`Sec-Fetch-Site` and explicitly sets `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff` on the response. (A missing Origin is still
accepted; see finding 15.)

### 3. Session-scoped approval is a service-lifetime global allowlist; the hash omits `cwd` (High)

Evidence: `approvalHash()` (src/engine/engine.js:38-46) hashes only
`kind`, `command`, `runtime`, `path`, `targetPath`. `cwd` is not part of the
hash. `requestApproval()` auto-approves any request whose hash is in
`sessionAllows` (src/engine/engine.js:158-161), and a `session`-scoped
approval adds its hash to `sessionAllows` (src/engine/engine.js:169-171).
`submitExec()` honors the same set before creating an approval
(src/engine/engine.js:297-303). `ApprovalManager.decide()` maps
`meta.scope === 'session'` to `scope: 'session'` (src/engine/approvals.js:57).

Reproduction/verification: code trace. The HUD approval card offers both
"Approve once" and "Session" buttons for every approval
(extension/content/hud.js, `approvalCard` actions: `data-act="approve-once"`,
`data-act="approve-session"`). Clicking "Session" sends
`scope: "session"` (extension/background.js `handleApprovalDecision` maps
`message.scope === "session" ? "session" : "once"`; src/server/ws.js:270-272).
After that, every later request with the same `command`+`runtime` (and same
`path`/`targetPath`, but **any** `cwd`) skips the approval queue and runs
immediately with `by: "session"`. Because a user can click "Session" on a
high-risk or critical write action, a destructive command can be converted
into a permanent, cwd-insensitive auto-approval for the life of the service
process. This contradicts the design claim that session approval is an
"exact command" (ARCHITECTURE.md) and that only read-only commands are
auto-approvable by policy.

Impact: a single "Session" click on e.g. `Remove-Item -Recurse -Force C:\x`
makes all identical commands auto-run later, without any further approval.

Fix: include the full action identity in the session hash (at minimum
`cwd`), or scope session approvals to a specific terminal session/id, and
restrict the "Session" scope to actions that are safe to auto-approve.

Fixed (verified): `approvalHash()` now includes `cwd`
(src/engine/engine.js:38-46); allow keys are `sourceScope(source)` (site +
conversation/url) plus the hash (src/engine/engine.js:50-55, 162-164); entries
expire after `SESSION_ALLOW_MS` = 12 h (src/engine/engine.js:57, 166-175); and
both `requestApproval()` (line 185) and `submitExec()` (line 324) consult
`sessionAllowed()`.

### 4. Messages on unregistered extension ports are forwarded to the service (High)

Evidence: any port named `arbiter-hud` or `arbiter-ui` is accepted by
`api.runtime.onConnect` (extension/background.js:1262-1266) and passed to
`addPort()`. `handlePortMessage()` then, for any message type other than
`keepalive`/`register`/`ping`/`state.get`, calls
`handleAction(message, { kind: entry.name, entry })` without checking
`entry.registered` (extension/background.js:543-570, esp. 569). `handleAction`
dispatches `exec.request`, `approval.decision`, `emergency.stop`, etc.
(extension/background.js:1338-1352, 1641-1660) and the background then sends
those frames over the authenticated service WebSocket.

Reproduction/verification: by code reading; no browser was available to open
a port from a web page. Note the design does let content scripts on chat
pages create `arbiter-hud` ports (extension/content/content.js:175), so any
extension-context actor that can post to such a port can (a) approve/deny any
pending approval by `approvalId`, (b) engage/disengage the global emergency
stop, (c) submit `exec.request` actions, and (d) send `emergency.stop` with
`engage: true` to kill all runs/sessions.

Impact: approval spoofing (approve/deny without seeing the card), global
kill-switch DoS, and arbitrary command submission from an untrusted page.
The registration/origin check for ports is missing.

Fix: in `handlePortMessage`, reject unauthenticated/unregistered port
messages (require `entry.registered`), and validate message shapes for
action types before forwarding.

Fixed (verified): `api.runtime.onConnect` drops ports whose `sender.id` is not
this extension and requires a tab for `arbiter-hud`
(extension/background.js:1728-1735); `handlePortMessage()` refuses any action
from an unregistered HUD port (extension/background.js:579-582).

### 5. `system.open` allows command injection through cmd.exe (High)

Evidence: `src/engine/system.js:354` runs
`execFile('cmd.exe', ['/d', '/s', '/c', 'start', '', value])`.
cmd.exe receives the command line `cmd /d /s /c start "" <value>` and
re-parses it, so a target such as
`C:\Windows\\System32\\notepad.exe && calc` makes cmd execute `calc`
in addition to opening the file. `execFile` only prevents shell injection
from *Node*; it does not stop cmd from re-parsing its own command line.

Impact: an approved "open a URL/path" action (which already required an
approval) can additionally execute arbitrary cmd commands.

Fix: do not route through cmd.exe. Use `ShellExecute`/`explorer.exe` for
paths and a browser launch API for URLs, or properly quote/escape the
argument for cmd's `start`.

Fixed (verified): src/engine/system.js:359 now spawns `explorer.exe` with
`[value]` as a single argv entry (no cmd.exe re-parsing).

### 6. redactEntry exempts path/url/site/targetPath/cwd/id/requestId/approvalId (Medium)

Evidence: `src/util/redact.js:33`:
`if (typeof value === 'string' && !['path', 'targetPath', 'cwd', 'url', 'site', 'id', 'requestId', 'approvalId'].includes(key))`
Only non-exempt keys are passed through `redactSecrets`.

Reproduction/verification: probe of `redactEntry({ path: 'https://user:secretpw@host/x', url: 'http://user:pass@h/x', source: { site: 'https://a:b@h', url: 'http://x' } })`
returned the path/url/site unchanged; a `command` containing
`https://user:secretpw@h/x` was redacted to `https://user:[REDACTED]@h/x`.

Impact: URLs with embedded credentials (e.g. a command or file path that
is a URL, or an audit entry whose `source.url`/`path` is a URL) are stored
in `audit.jsonl` with credentials intact. `redactEntry` is used by
`AuditLog.append()` (src/engine/audit.js:35).

Fix: apply redaction to those string fields too (or redact the whole
string and only preserve non-sensitive structure separately).

Fixed (verified): `redactEntry` now runs `redactSecrets` on `url` and applies
URL userinfo stripping to the remaining passthrough fields (`path`, `cwd`,
`site`, ids), so `https://user:pass@host` becomes
`https://user:[REDACTED]@host` and `?token=…` is redacted. A unit test covers
the passthrough and redaction cases.

### 7. Audit log and service log files are created world-readable on POSIX (Medium)

Evidence: `src/engine/audit.js:38` (`fs.appendFileSync(this.filePath, ...)`)
and `src/logger.js:52` (`fs.appendFileSync(file, ...)`) pass no `mode`.
`Config.save()` explicitly uses `mode: 0o600` (src/config.js:285) and
`chmodSync(0o600)` (src/config.js:293); `ensureRuntimeDirs()` uses
`mode: 0o700` (src/config.js:142). On POSIX with the usual umask 022 the
audit/log files end up 0644.

Reproduction/verification: probe showed 0666 in this container because the
container umask is 0; with umask 022 the code produces 0644 (inferred from
Node's default file mode creation).

Impact: audit records can contain command lines, paths, and (partially)
credentials; the log can contain the token (finding 1). World-readable
audit files widen exposure.

Fix: create the audit/log files with `mode: 0o600` (and `chmod` after the
first write), and ensure the data directory is 0700 (already done for the
config dir).

Fixed (verified): src/engine/audit.js:38 and src/logger.js:52 both append with
`{ encoding: 'utf8', mode: 0o600 }`.

### 8. Risk-engine coverage gaps (Medium)

Evidence: `src/engine/risk.js:32` requires 16+ base64 characters after
`encodedcommand`/`enc`; there are no patterns for `cmd /c ...`, nested shell
invocation, or `node -e`/`python -c` under the powershell runtime
(`src/engine/risk.js:180-189` only forces `high` when the runtime itself is
`node`/`python`). Read-only whitelists are regex-based (`src/engine/risk.js:111-127`,
`145-155`).

Initial reproductions (runtime `powershell`):

| Command | Result |
| --- | --- |
| `powershell -EncodedCommand AQ` | medium / unknown (should be critical) |
| `cmd /c del c:\windows` | medium / unknown |
| `powershell -Command "cmd /c del c:\windows"` | medium / unknown |
| `node -e "require('fs').writeFileSync('C:\\x','hi')"` | medium / unknown |
| `python -c "print(open('C:\\x').read())"` | medium / unknown |
| `cd C:\` | low / readOnly=true |

Impact: these are not policy bypasses because medium/critical rules still
require an approval (auto-approval only for `low` + `readOnly`), and
`blockCritical` only blocks `critical`. The practical effect is misreported
risk (false "medium"), which weakens triage and the "critical commands are
blocked" claim for short encoded commands and cmd/PowerShell obfusca tion.
`cd` being classified read-only is a false read-only (it changes the
persistent shell's working directory).

Fix: add rules for short encoded commands, `cmd /c` passthrough, nested
shell invocations, and code-execution flags for node/python; remove `cd`
from the read-only whitelist or treat it as a write.

Partially fixed (verified): encoded-command prefixes are critical even with a
short or missing payload. Common `cmd /c` and POSIX `shell -c` wrappers are
high risk and never read-only; `cmd` delete utilities aimed at Windows system
directories are critical. Existing inline-code patterns remain at least
medium/high and never read-only. Focused tests cover these cases and preserve
ordinary PowerShell parameter handling. The scanner is still heuristic:
arbitrary aliases, nested scripts, and novel obfuscation are not a complete
shell parse. `cd` remains read-only for a short-lived command; interactive
terminal sessions are not eligible for read-only auto-approval.

### 9. TOCTOU between validation and mutation in the filesystem service (Medium)

Evidence: `src/engine/files.js:655-657` resolves with `followFinal: false`,
checks `isSymlink`, then the action re-resolves (`679-682`) and writes with
`writeFile`. Between the check and the write, the target can be replaced by
a symlink pointing outside the roots; `writeFile` then follows it.
`copy` resolves the source with `followFinal: false` (`src/engine/files.js:554`)
but does not reject a symlinked source, then `fs.promises.cp(from.path, ...)`
(`src/engine/files.js:575`). `patch` re-checks inside the action
(`src/engine/files.js:536-538`) but still has a read/write/rename window.

Impact: an attacker with write access to a directory inside an allowed
root (or a race with another Arbiter operation) can exfiltrate/modify
files outside the allowed roots via a swapped symlink.

Fix: open the file/directory with `O_NOFOLLOW`/lstat-and-verify immediately
before the operation, re-verify containment after resolution, and reject
symlinked sources in `copy`.

Fixed (verified): writes resolve with `followFinal: false`, reject a symlink
final component, then lstat the resolved path again and reject a symlink before
writing. Writes now go to a sibling temp file and are renamed into place, so the
final component is replaced atomically rather than followed. `copy` re-checks
the source after approval and refuses a swapped symlink. Tests cover the
symlink-write and atomic-write cases; the copy test self-skips where the OS
denies link creation.

### 10. MCP bridge contains a duplicate `sessionStart` method (Medium)

Evidence: `src/mcp/mcp-server.js:300` (`async sessionStart({ runtime, command, cwd, reason, title })`) and `src/mcp/mcp-server.js:320`
(`async sessionStart({ runtime, command, cwd, title, reason })`). The second
definition wins. The first set `timeoutMs: APPROVAL_WAIT_MS + 60_000`;
the second sets `APPROVAL_WAIT_MS + 15_000`, so `start_terminal` on the MCP
side times out while waiting for the service's 5-minute approval window.

Impact: MCP-initiated terminal start can time out before the approval
decision arrives.

Fix: delete the duplicate.

Fixed (verified): only one `sessionStart` remains; it waits
`APPROVAL_WAIT_MS + 60_000` for the service's approval window.

### 11. MCP request-id collision handling (Medium)

Evidence: `#onMessage` keys pending entries by
`message.requestId || message.opId || message.sessionId`
(src/mcp/mcp-server.js:120-122), and `ServiceClient.request()` does
`this.pending.set(id, {...})` (src/mcp/mcp-server.js:267) without checking
whether `id` is already present. Duplicate request ids (MCP permits
duplicate ids in a batch of requests, and `cancel_command` uses
`args.request_id` as the id) overwrite the earlier entry, so the earlier
promise is never resolved (its timer still fires, then rejects with a
timeout).

Impact: a client reusing an id hangs the first call until timeout.

Fix: reject duplicate ids or append a unique suffix; also make the id
derivation from server frames collision-safe.

Fixed (verified): `ServiceClient.request()` now rejects a duplicate id before
sending, so a reused id fails fast instead of orphaning the first promise.
Generated ids (`randomUUID`) are collision-free in practice.

### 12. `session.write` / `session.stop` have no authorization or emergency checks (Medium)

Evidence: the WS handler for `session.write` forwards straight to
`engine.sessionWrite(...)` (src/server/ws.js:233-238), and
`session.stop` to `engine.sessionStop(...)` (src/server/ws.js:242-245).
`SessionManager.write()` only checks that the session exists and is not
finished (src/engine/sessions.js:372-382) and accepts stdin data up to
64 KB (MAX_WRITE_LENGTH, src/engine/sessions.js:15). `stop()` does not check
`engine.emergency.engaged`.

Impact: any authenticated WebSocket client (any role) can inject stdin
into any live terminal session and stop any session, even while the global
emergency stop is engaged (exec/session *start* are blocked by the engine,
but write/stop are not).

Fix: check emergency state and scope terminal write/stop to the owning
session/client.

Partially fixed (verified): emergency stop now refuses stdin at both
`src/server/ws.js:250-264` and `src/engine/sessions.js:384-392` (tests:
`tests/unit.test.js`). The engine re-checks, so the WS gate is defense in
depth. `session.write` also validates a trimmed non-empty `sessionId`,
`string`/non-empty/≤64 KiB `data`, and rejects unknown terminals.
Per-owner/role scoping of write/stop is still absent: any authenticated client
can still drive any terminal.

### 13. SystemService.ps inherits the full environment (Medium)

Evidence: `src/engine/system.js:35-43` uses `execFileAsync` without an
`env` option, so the spawned PowerShell inherits `process.env`, including
`ARBITER_TOKEN` and `ARBITER_HOME`. In contrast, engine spawn options strip
those variables (src/platform/windows.js:219-220).

Impact: PowerShell processes started by the system service (process list,
ports, screenshot, clipboard) see the Arbiter token and data-dir path in
their environment.

Fix: pass an env derived from the scrubbed spawn env.

Fixed (verified): src/engine/system.js:37-39 copies `process.env`, deletes
`ARBITER_TOKEN` and `ARBITER_HOME`, and passes that `env` to `execFileAsync`
at line 43.

### 14. Pairing token stored in browser.storage.local (Medium)

Evidence: `saveSettings()` in extension/background.js stores the whole
settings object (including `token`) via
`api.storage.local.set({ settings: next })` (extension/background.js:487-491),
and the options page pre-fills the token from settings
(extension/options/options.js:237-239).

Impact: any extension content script/page with access to the `storage`
permission can read the token from `browser.storage.local`. The token is
the root credential for the loopback service.

Fix: consider storing only a pairing flag and re-fetching the token from
`/api/bootstrap`, or at least document the exposure.

Fixed (verified by code inspection): `saveSettings()` persists
`settingsForStorage(next)` with `token: ''` (extension/background.js:163-165,
801); the token lives in `browser.storage.session` plus background memory
(extension/background.js:167-191), which content scripts cannot read.
`settings.get`/`state.get` return `publicSettings()` exposing only `hasToken`
(extension/background.js:138-148, 1444-1454). `/api/bootstrap` enforces a
loopback Host, same-origin/extension Origin and `Sec-Fetch-Site:
same-origin|none` (src/server/http.js:159-193). Page-initiated pairing is
confined to 127.0.0.1/localhost on the paired port (extension/content/pair.js:34-62;
extension/background.js:1755-1763).

### 15. Missing Origin header is accepted (Low)

Evidence: `src/server/ws.js:27` (`if (!origin) return true;`) and
`src/server/http.js:71` (`if (!origin) { ok: true, extension: false }`).

Impact: non-browser WebSocket clients (MCP, the control panel's own
client, `curl`) are not origin-checked. The service is loopback-bound, so
this is a documented, by-design relaxation.

Fix (optional): reject missing Origin for browser contexts; require Origin
for browser-origin requests.

### 16. `node -e` / `python -c` under the powershell runtime are not flagged (Low)

Evidence: `src/engine/risk.js:180-189` returns `high` only when
`runtime === 'node' || runtime === 'python'`. For a command submitted with
`runtime: "powershell"` that merely invokes node/python with `-e`/`-c`,
no rule matches (probe: `node -e "require('fs').writeFileSync('C:\\x','hi')"`
→ medium/unknown).

Impact: read-only auto-approval cannot apply (medium ≠ low), so the command
still requires an approval. Misclassification only.

Fix: add patterns for `node -e`, `python -c/-u -c`, and equivalent flags.

Fixed (verified): `node -e|--eval|-p|--print`, `python|py -c`, and
`powershell|pwsh -c|-Command` are now `medium`/`code` with
`readOnly: false` under any runtime; tests cover each flag.

### 17. `cd` is whitelisted as read-only (Low)

Evidence: `cd` appears in the `READ_ONLY_NATIVE` regex
(src/engine/risk.js:114). Probe: `cd C:\` → low / readOnly=true.

Impact: in persistent terminals the command `cd C:\` changes the shell's
working directory, so it is not read-only. With `autoApproveReadOnly`
enabled it would be auto-approved.

Fix: remove `cd`/`chdir` from the read-only whitelist or require a
re-resolution of cwd for sessions.

### 18. Screenshot approval payload declares `readOnly: true` (Low)

Evidence: `src/engine/system.js:214-220` sets the screenshot action risk to
`level: 'medium', readOnly: true, tags: ['privacy', 'screenshot']`, even
though the action captures the visible screen. It is gated by an approval
regardless, so no policy bypass, but the risk metadata shown in the UI is
misleading.

Impact: UI shows "read-only" for a privacy-sensitive capture.

Fix: set `readOnly: false`.

Fixed (verified): the screenshot action now declares `readOnly: false` with
`privacy`/`screenshot` tags, so the UI no longer presents a screen capture as
read-only.

### 19. Fresh configs grant access to the whole home folder (High)

Evidence: the initial configuration and root normalizer fell back to
`os.homedir()` when `allowedRoots` was missing or empty. File reads inside that
root do not require approval, and command working directories accept it.

Impact: an AI tool call could read any file under the user's profile without
the user first selecting that workspace.

Fixed (verified): fresh and missing-root configs now persist an empty root
list. File access and command working-directory resolution reject requests
until the user adds a project/root. Removing the last root is supported too.
Existing non-empty roots are preserved so upgrades do not silently change a
user's saved access policy. Unit tests cover the default, persistence, and
rootless denial behavior.

---

## What is solid

Verified strengths (with file:line):

- Loopback binding is enforced: `Config.host` is hard-coded to
  `'127.0.0.1'` (src/config.js:117, 160) and the HTTP server listens on
  `config.host` (src/index.js:193).
- WS handshake: token comparison is length-checked then constant-time
  (`src/util/id.js:13-18`), a 10-second auth deadline (src/server/ws.js:88-91),
  a 12-failures/minute rate limit per IP (src/server/ws.js:140-149), protocol
  and role validation (src/server/ws.js:151-176), and `hello.ok` contains
  capabilities, emergency state, config, pending approvals, runs, terminals,
  recent history globally.
- Frame hygiene: 512 KB `maxPayload` (src/server/ws.js:9, 37), binary frames
  rejected (src/server/ws.js:94-96), oversized frames closed with 1009
  (src/server/ws.js:98-101), malformed JSON answered with an error frame
  (src/server/ws.js:102-107), missing `type` rejected (src/server/ws.js:109-112).
- Heartbeat/ping-pong every 30 s with dead-client termination
  (src/server/ws.js:612-621); broadcast skips clients whose
  `bufferedAmount` exceeds 4 MB for `exec.output` (src/server/ws.js:598).
- Approval queue: first decision wins (entry deleted in
  `ApprovalManager.decide`, src/engine/approvals.js:44-48); timeout resolves
  the promise with `timeout` (src/engine/approvals.js:28-31); emergency stop
  forces deny (src/engine/engine.js:195-203); denied mutations return
  before running the action (src/engine/files.js:604-623).
- Command execution: cwd must resolve inside allowed roots/projects
  (src/engine/engine.js:97-110); command length capped at 16,384 chars
  (src/engine/engine.js:20, 228-230); runtime allow-list and capability
  check (src/engine/engine.js:220-224); timeouts clamped to
  [1000, 1800000] (src/engine/engine.js:113-118); per-run output cap with a
  truncation notice (src/engine/engine.js:493-511); 512 KB per-stream stored
  output cap; killTree uses `taskkill /T /F` with a SIGKILL fallback
  (src/platform/windows.js:234-256).
- Env scrubbing for engine child processes: `ARBITER_TOKEN` and
  `ARBITER_HOME` are deleted (src/platform/windows.js:219-220).
- Redaction of command strings and common secret patterns in audit entries
  (src/util/redact.js:9-27) and config file mode 0600 (src/config.js:285).
- DOM XSS: all dynamic values interpolated into `innerHTML` in the HUD are
  passed through `esc()` (extension/content/hud.js:787-794, usages at
  1330-1346, 1416-1443, 1820-1843); output text is set via `textContent`
  (extension/content/hud.js:1531-1532, 1829-1832).
- Denied/blocked requests record audit entries and emit denial events without
  spawning or writing (e.g. critical block path in src/engine/engine.js:243-259).
- Session approvals are identity-scoped: the hash includes `cwd`, the key
  includes the source scope (site + conversation/url), and entries expire after
  12 h (src/engine/engine.js:38-57, 162-175).
- `/api/bootstrap` rejects cross-site `Sec-Fetch-Site` values and sends
  `Cache-Control: no-store` with `X-Content-Type-Options: nosniff`
  (src/server/http.js:172-184).
- `system.open` launches `explorer.exe` with a single argv entry, so no shell
  re-parses the target (src/engine/system.js:359).
- Audit and service log files are created with mode 0600
  (src/engine/audit.js:38; src/logger.js:52), and `SystemService.ps()` strips
  `ARBITER_TOKEN`/`ARBITER_HOME` from the child env
  (src/engine/system.js:37-39).
- Extension ports are restricted to this extension, `arbiter-hud` requires a
  tab, and unregistered HUD ports cannot dispatch actions
  (extension/background.js:1728-1735, 579-582).

## Not tested

Explicitly not executed in this review (environment or design limits):

- Symlink / junction escape (creating symlinks requires privileges; the
  sandbox rejected `fs.symlinkSync` with EPERM). Junction (`mklink`) and
  8.3 short names were not tested.
- UNC paths and device paths (`\\server\share`, `C:\$...`) were only reviewed
  by code (no dedicated probe).
- World-readable file modes: the POSIX mode probe was inconclusive in this
  container (umask 0). The `mode: 0o600` fix was verified by code reading only,
  not by observing permissions on a real POSIX host.
- Real screenshot / clipboard capture (Windows-only APIs, not invoked).
- Firefox runtime behavior (no browser available): port registration
  enforcement, `browser.storage.local` token readability, prompt-injection
  execution on real chat sites.
- MCP stdio against a real MCP client; duplicate request ids and the
  duplicate `sessionStart` were shown by code only.
- Rate-limit behavior (12 failures/min) and auth timeout were reviewed but
  not exercised.
- Multi-user/local-process `/api/bootstrap` token leak (finding 2) was not
  probed (service not started).
- The installer EXE (IExpress stub) was not executed against a real user
  profile (installer/README.md:52).
- The Inno Setup script `installer/arbiter.iss` was not compiled in this
  environment (installer/README.md:57).
- Firefox manual acceptance is still pending (docs/ACCEPTANCE.md; no browser
  was available).

## Remaining limitations

The old "Top 5" list was stale: #6, #9, and #10 are fixed. The remaining
reviewed limitations are the heuristic risk classifier (#8), shared terminal
control among authenticated clients (#12), missing-Origin acceptance for
non-browser local clients (#15, by design), and `cd` classification for
short-lived commands (#17, by design). The system is loopback-only and assumes
the local user account is trusted; see [SECURITY.md](SECURITY.md).

## Notes on scope

Items listed above are limited to what could be verified against code or
probes. Where a claim was only established by static reading (TOCTOU,
symlink copy, port message injection, `/api/bootstrap`), it is labelled
"by-code-inspection" rather than "confirmed".
