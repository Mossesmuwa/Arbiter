# Arbiter Protocol v1

All messages are JSON text frames over `ws://127.0.0.1:17373/ws` (port configurable).
The local service is the only server. Clients are the Firefox extension, the control
panel, and the desktop shell. MCP uses a separate stdio transport.

## Branding and identifiers

| Item | Value |
| --- | --- |
| Product | **Arbiter** |
| Tagline | *Human-approved execution for AI.* |
| Firefox internal id | `arbiter@local.dev` |
| Data directory | `%USERPROFILE%\.arbiter` |
| Env override (tests) | `ARBITER_HOME` |
| Tool fence tag | `arbiter` |
| Extension pairing message | `arbiter-control` / `arbiter:pair` |
| Default port | `17373` |

## Security model

- The WebSocket requires a token. The first frame **must** be `hello`.
- The token lives in `%USERPROFILE%\.arbiter\config.json` and is shown in the
  control panel (Settings -> Pairing).
- The service binds to `127.0.0.1` only.
- Every command and every mutating filesystem operation requires explicit approval
  unless the user has enabled "auto-approve read-only commands" and the risk engine
  classifies the command as low risk and read-only.
- The emergency stop is global: it kills every process tree, rejects queued approvals,
  and blocks new work until the user resets it.

## Envelope

Every frame has `type` and `ts` (epoch ms). `v` is `1` on `hello` only.

```json
{ "type": "exec.request", "ts": 1760000000000, "...": "..." }
```

## Handshake

Client -> server:

```json
{
  "type": "hello",
  "v": 1,
  "role": "extension",
  "clientId": "firefox-7f3a",
  "token": "<token>",
  "client": { "name": "Arbiter Firefox", "version": "0.1.0" }
}
```

`role` is one of `extension`, `control`, `desktop`, `cli`.

Server -> client on success:

```json
{
  "type": "hello.ok",
  "protocol": 1,
  "server": {
    "name": "arbiter",
    "version": "0.1.0",
    "platform": "win32",
    "hostname": "DESKTOP-ABC",
    "port": 17373
  },
  "capabilities": ["powershell", "pwsh", "cmd", "node", "python", "files", "mcp", "notifications", "startup"],
  "defaultRuntime": "powershell",
  "emergency": { "engaged": false, "since": null, "reason": null },
  "config": { "autoApproveReadOnly": false, "allowedRoots": ["C:\\Users\\me"], "projects": [] },
  "pendingApprovals": [],
  "running": [],
  "recent": []
}
```

On failure: `{ "type": "hello.error", "code": "bad-token" | "protocol" | "rate-limited", "message": "..." }`
then the server closes the socket.

## Execution

### `exec.request`

```json
{
  "type": "exec.request",
  "requestId": "9d0e...",
  "runtime": "powershell",
  "command": "Get-ChildItem",
  "cwd": "C:\\Users\\me\\project",
  "timeoutMs": 120000,
  "reason": "List the project files",
  "source": { "site": "abliterator.ai", "conversationId": "optional", "messageId": "optional" }
}
```

`runtime` is `powershell`, `pwsh`, `cmd`, `node`, or `python` on Windows, and `bash`, `node`, `python3`, or `pwsh` on Linux. When `runtime` is omitted the service uses the machine default announced as `defaultRuntime` in `hello.ok`: `bash` on Linux, `powershell` on Windows (falling back to the first available runtime). A request is denied with `invalid` if the named runtime is not in `capabilities`.
`cwd` must be inside an allowed root. Defaults to the first allowed root.
`timeoutMs` is clamped to `[1000, 1800000]`.

Server replies immediately with one of:

```json
{ "type": "exec.queued", "requestId": "...", "approvalId": "...", "status": "pending_approval" }
{ "type": "exec.queued", "requestId": "...", "approvalId": null, "status": "approved" }
{ "type": "exec.denied", "requestId": "...", "reason": "emergency-stop" }
{ "type": "exec.denied", "requestId": "...", "reason": "busy" }
{ "type": "exec.denied", "requestId": "...", "reason": "invalid", "message": "..." }
```

### Approval events

Every connected client receives:

```json
{
  "type": "approval.request",
  "approvalId": "a1b2...",
  "requestId": "9d0e...",
  "kind": "exec",
  "title": "Run PowerShell command",
  "command": "Get-ChildItem",
  "runtime": "powershell",
  "cwd": "C:\\Users\\me",
  "reason": "List the project files",
  "source": { "site": "abliterator.ai" },
  "risk": {
    "level": "low",
    "score": 0,
    "readOnly": true,
    "reasons": ["Known read-only command"],
    "tags": ["read"]
  },
  "createdAt": 1760000000000,
  "expiresAt": 1760000300000
}
```

File approvals use `kind` = `file_write` | `file_patch` | `file_copy` | `file_move` |
`file_mkdir` | `file_delete` and carry `path`, `targetPath`, `bytes`, instead of
`command`/`runtime`. Persistent terminal starts use `kind` = `session`.

Any authenticated client may decide:

```json
{ "type": "approval.decision", "approvalId": "a1b2...", "decision": "approve", "scope": "once", "note": "" }
```

`decision` is `approve` or `deny`. `scope` is `once` or `session` (session remembers
the exact command/file target until the service restarts). The first decision wins.
All clients receive:

```json
{ "type": "approval.resolved", "approvalId": "...", "decision": "approve", "by": "extension", "at": 1760000001000, "scope": "once" }
```

### Output and completion

```json
{ "type": "exec.started", "requestId": "...", "pid": 1234, "startedAt": 1760000001000, "runtime": "powershell" }
{ "type": "exec.output", "requestId": "...", "stream": "stdout", "seq": 1, "data": "Directory: ...\r\n", "ts": 1760000001100 }
{ "type": "exec.exit", "requestId": "...", "code": 0, "signal": null, "timedOut": false, "cancelled": false, "durationMs": 812, "truncated": false, "pid": 1234 }
{ "type": "exec.error", "requestId": "...", "message": "spawn failed: ..." }
```

`stream` is `stdout` or `stderr`. Output is UTF-8 text, chunked. A run is capped at
2 MB; after that `truncated` becomes true and chunks are dropped from the stream but
the process keeps running (use `exec.cancel` to stop it).

### Control

```json
{ "type": "exec.cancel", "requestId": "..." }
```

Cancels the process tree. The run finishes with `exec.exit` where `cancelled` is true.

### Emergency stop

```json
{ "type": "emergency.stop", "engage": true, "reason": "User pressed stop" }
{ "type": "emergency.stop", "engage": false, "reason": "User reset" }
```

The server broadcasts `emergency.state`:

```json
{ "type": "emergency.state", "engaged": true, "since": 1760000000000, "reason": "User pressed stop", "by": "extension" }
```

## Files and projects

All paths must resolve inside an allowed root (configured roots plus projects).
Attempts outside are rejected with `fs.error`:

```json
{ "type": "fs.error", "opId": "...", "code": "outside-roots", "message": "Path is outside the allowed roots" }
```

### Read operations (no approval)

```json
{ "type": "fs.list", "opId": "o1", "path": "C:\\Users\\me\\project" }
{ "type": "fs.read", "opId": "o2", "path": "C:\\Users\\me\\project\\README.md", "maxBytes": 262144 }
{ "type": "fs.roots" }
{ "type": "project.list" }
{ "type": "fs.reveal", "opId": "o3", "path": "C:\\Users\\me\\project" }
```

Responses:

```json
{ "type": "fs.list.result", "opId": "o1", "path": "...", "entries": [
  { "name": "src", "path": "...\\src", "type": "directory", "size": 0, "mtime": 1760000000000, "hidden": false }
] }

{ "type": "fs.read.result", "opId": "o2", "path": "...", "size": 431, "encoding": "utf8", "content": "...", "truncated": false }

{ "type": "fs.roots.result", "roots": [{ "path": "C:\\Users\\me", "kind": "allowed" }], "projects": [{ "name": "app", "path": "C:\\Users\\me\\app" }] }
```

### Mutating operations (approval required)

```json
{ "type": "fs.write", "opId": "o4", "path": "C:\\Users\\me\\project\\a.txt", "content": "hello", "createDirs": true }
{ "type": "fs.mkdir", "opId": "o5", "path": "C:\\Users\\me\\project\\new" }
{ "type": "fs.move", "opId": "o6", "from": "C:\\...\\a.txt", "to": "C:\\...\\b.txt" }
{ "type": "fs.delete", "opId": "o7", "path": "C:\\...\\old.txt", "recursive": false }
```

The server emits `approval.request` with the matching `kind`, then after approval performs
the operation and replies:

```json
{ "type": "fs.result", "opId": "o4", "ok": true, "path": "C:\\...\\a.txt", "message": "Written 5 bytes" }
{ "type": "fs.result", "opId": "o7", "ok": false, "path": "...", "message": "Denied by user" }
```

### Projects

```json
{ "type": "project.add", "opId": "p1", "path": "C:\\Users\\me\\new-project", "name": "new-project" }
{ "type": "project.remove", "opId": "p2", "path": "C:\\Users\\me\\new-project" }
```

## Workspace inspection

Additional read-only requests. All follow the same path guard as other filesystem calls.

```json
{ "type": "fs.stat",  "opId": "s1", "path": "C:\\Users\\me\\project" }
{ "type": "fs.tree",  "opId": "s2", "path": "C:\\Users\\me\\project", "depth": 3, "maxEntries": 800, "includeHidden": false, "includeIgnored": false }
{ "type": "fs.search","opId": "s3", "path": "C:\\Users\\me\\project", "query": "TODO", "regex": false, "caseSensitive": false, "include": "*.js", "maxResults": 200, "contextLines": 2 }
```

Responses:

```json
{ "type": "fs.stat.result", "opId": "s1", "path": "...", "kind": "directory", "size": 0, "mtime": 1760000000000, "createdAt": 1760000000000, "isSymlink": false, "readonly": false }

{ "type": "fs.tree.result", "opId": "s2", "path": "...", "maxDepth": 3, "truncated": false, "entries": [
  { "path": "...", "relative": "src", "type": "directory", "size": 0, "depth": 1 }
] }

{ "type": "fs.search.result", "opId": "s3", "path": "...", "query": "TODO", "regex": false, "filesSearched": 42,
  "totalMatches": 2, "truncated": false, "skippedBinary": 0,
  "matches": [{ "path": "...\\src\\app.js", "relative": "src\\app.js", "line": 12, "column": 5, "text": "  // TODO", "before": [], "after": [] }] }
```

`fs.read` also accepts `startLine` and `endLine` (1-based, inclusive) and returns
`totalLines` and `range` alongside `content`.

### Precise edits and copies (approval required)

```json
{ "type": "fs.patch", "opId": "e1", "path": "C:\\Users\\me\\project\\src\\app.js", "edits": [
  { "find": "const port = 3000;", "replace": "const port = 8080;", "all": false }
] }
{ "type": "fs.copy", "opId": "e2", "from": "C:\\...\\a.txt", "to": "C:\\...\\b.txt" }
```

`fs.patch` fails closed when a `find` string is missing or ambiguous, so the AI cannot
silently clobber a file it did not read. Both reply with `fs.result` and appear in history.

## Persistent terminals

Terminals are long-lived processes (dev servers, watchers, REPLs). Starting one is
approval-gated. Output is streamed as it is produced; writes go to stdin. A service-wide
cap (`maxSessions`) and per-session lifetime (`maxSessionMs`) apply.

```json
{ "type": "session.start", "requestId": "r1", "runtime": "powershell", "command": "npm run dev",
  "cwd": "C:\\Users\\me\\app", "title": "Dev server", "reason": "Preview the site",
  "source": { "site": "abliterator.ai" } }
```

Server acknowledgements and events:

```json
{ "type": "session.queued",  "requestId": "r1", "approvalId": "ap_...", "status": "pending_approval" }
{ "type": "session.started", "requestId": "r1", "sessionId": "term_...", "pid": 4321, "runtime": "powershell",
  "command": "npm run dev", "cwd": "...", "title": "Dev server", "risk": "medium", "status": "running", "startedAt": 1760000000000 }
{ "type": "session.output",  "sessionId": "term_...", "stream": "stdout", "seq": 3, "data": "Local: http://localhost:5173/\\n" }
{ "type": "session.input",   "sessionId": "term_...", "data": "help" }
{ "type": "session.stopping","sessionId": "term_...", "by": "control", "reason": "Stopped by user" }
{ "type": "session.exit",    "sessionId": "term_...", "requestId": "r1", "code": 0, "signal": null,
  "cancelled": false, "durationMs": 91234, "outputBytes": 8123, "truncated": false }
{ "type": "session.denied",  "requestId": "r1", "reason": "denied-by-user" }
{ "type": "session.error",   "requestId": "r1", "message": "spawn failed: ..." }
```

Control (control panel, extension, MCP):

```json
{ "type": "session.list",   "opId": "t1" }
{ "type": "session.write",  "opId": "t2", "sessionId": "term_...", "data": "q", "newline": true, "echo": true }
{ "type": "session.output", "opId": "t3", "sessionId": "term_...", "limit": 16384 }
{ "type": "session.stop",   "opId": "t4", "sessionId": "term_...", "reason": "Done" }
```

Replies: `session.list.result`, `session.write.result`, `session.output.result`,
`session.stop.result`. `session.output` returns the tail of buffered stdout/stderr.

## Machine tools

```json
{ "type": "system.git",       "opId": "g1", "path": "C:\\Users\\me\\app" }
{ "type": "system.processes", "opId": "g2", "filter": "node", "limit": 100 }
{ "type": "system.ports",     "opId": "g3" }
{ "type": "system.screenshot","opId": "g4", "allScreens": true }
{ "type": "system.clipboard.read",  "opId": "g5" }
{ "type": "system.clipboard.write", "opId": "g6", "content": "text" }
{ "type": "system.open",      "opId": "g7", "target": "https://example.com" }
{ "type": "process.kill",     "opId": "g8", "pid": 1234, "force": true }
```

`system.git` returns `{ ok, root, branch, changes, log }`; `system.processes` returns
`{ processes: [{ pid, name, memory, cpu? }] }`; `system.ports` returns
`{ ports: [{ port, address, pid, process? }] }`; `system.screenshot` returns
`{ ok, path, mime, base64, dimensions, size }`. Screenshots, clipboard access, opening
targets and killing processes require approval. Errors arrive as `system.error` with
`opId`, `code` and `message`.

## State and settings

```json
{ "type": "approvals.list" }
{ "type": "runs.list" }
{ "type": "history.list", "limit": 50 }
{ "type": "config.get" }
{ "type": "config.set", "patch": { "autoApproveReadOnly": true, "allowedRoots": ["C:\\Users\\me"] } }
{ "type": "startup.get" }
{ "type": "startup.set", "enabled": true }
{ "type": "ping", "nonce": "abc" }
```

Responses: `approvals.list.result`, `runs.list.result`, `history.list.result`,
`config.result`, `startup.result`, `pong`.

`config.set` accepts only: `allowedRoots`, `projects`, `autoApproveReadOnly`,
`blockCritical`, `redactAudit`, `notifications`, `defaultTimeoutMs`, `maxConcurrent`,
`maxSessions`, `maxSessionMs`, `sessionIdleTimeoutMs`, `theme`.

## Notifications

The service shows a native Windows toast when an approval arrives and when a long
command finishes while the approval UI is not focused. Notifications never gate
execution; they are best-effort.

## MCP

`node src/mcp/mcp-server.js` speaks MCP over stdio (newline-delimited JSON-RPC 2.0).
Tools: `run_powershell`, `run_command`, `list_files`, `read_file`, `write_file`,
`make_directory`, `move_path`, `delete_path`, `list_projects`, `system_info`,
`recent_commands`, `get_approvals`, `cancel_command`, `emergency_stop`,
`reset_emergency_stop`, `search_files`, `patch_file`, `copy_path`, `tree_files`,
`start_terminal`, `write_terminal`, `read_terminal`, `stop_terminal`,
`list_terminals`, `git_status`, `list_processes`, `list_ports`, `kill_process`,
`take_screenshot`, `read_clipboard`, `write_clipboard`, `open_target`.

MCP tool calls can require approval. If no UI is connected, the call waits up to
120 seconds and then returns `approval_required` with the approval id.

## Extension <-> background internal messages

These are `browser.runtime` messages, not WebSocket frames. The content script keeps
a long-lived port named `arbiter-hud` so the background page stays alive.

Content -> background:

```js
{ type: "register", site: "abliterator.ai", url: location.href }
{ type: "state.get" }
{ type: "exec.request", request: { command, runtime, cwd, reason, source } }
{ type: "exec.cancel", requestId }
{ type: "approval.decision", approvalId, decision, scope }
{ type: "emergency.stop", engage }
{ type: "pair", token, port }
{ type: "open.control" }
```

Background -> content:

```js
{ type: "state", connection: "connected"|"connecting"|"disconnected", emergency, approvals, runs, config }
{ type: "approval.request", approval }
{ type: "approval.resolved", approvalId, decision }
{ type: "exec.started", requestId, pid }
{ type: "exec.output", requestId, stream, data }
{ type: "exec.exit", requestId, code, cancelled, timedOut, truncated }
{ type: "exec.denied", requestId, reason }
```

## Tool-call format understood by the extension

The extension teaches the AI this format and only executes blocks explicitly tagged
`arbiter` (never arbitrary PowerShell code blocks):

````text
```arbiter
{"command":"Get-ChildItem","runtime":"powershell","cwd":"C:\\Users\\me","reason":"List files"}
```
````

Multiple blocks are allowed. Each command is approved individually. The extension
injects a visible result card into the conversation and, when possible, sends a
follow-up message so the AI can see the real output.
