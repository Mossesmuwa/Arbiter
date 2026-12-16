# Security

Arbiter runs commands that an AI proposed on your machine, after you approve them. That is a powerful arrangement, and the security model needs to be stated plainly: Arbiter is a **local approval broker**, not a sandbox, antivirus, or privilege boundary.

This document covers the threat model, the controls in 0.2.0, prompt-injection risks, and the things Arbiter does **not** protect against.

Related reading:

- [README](../README.md) — overview and quick start
- [ARCHITECTURE.md](ARCHITECTURE.md) — components and message flow
- [PROTOCOL.md](PROTOCOL.md) — handshake and message shapes

## Assets

What an attacker could want:

- **Execution on the PC** as the logged-in user.
- **Data in allowed roots** (source code, documents, credentials in files).
- **Secrets** in commands, environment variables, clipboards, screenshots, and command output.
- **Persistence** via startup entries, services, scheduled tasks, or shell profiles.
- **The pairing token**, which grants control of the local service to any client that can reach loopback.
- **The audit trail**, including knowledge of what the user has run.

## Trust boundaries

```text
┌──────────────────────────────┐
│ AI provider / chat page      │  untrusted content and model output
│ (Abliterator.ai, ChatGPT...) │
└──────────────┬───────────────┘
               │ DOM text, model proposals
┌──────────────▼───────────────┐
│ Firefox content script + HUD │  privileged extension code, but parses untrusted DOM
└──────────────┬───────────────┘
               │ browser.runtime messages
┌──────────────▼───────────────┐
│ Extension background         │  holds the pairing token
└──────────────┬───────────────┘
               │ ws://127.0.0.1 (token in hello frame)
┌──────────────▼───────────────┐
│ Arbiter service              │  trusted local broker
│ engine / approvals / audit   │
└──────────────┬───────────────┘
               │ spawn
┌──────────────▼───────────────┐
│ PowerShell / cmd / Node /    │  runs with the user's full privileges
│ Python / child processes     │
└──────────────────────────────┘
```

Two boundaries matter most:

1. **Model output is untrusted input.** A fenced `arbiter` block is a proposal, not a command. The approval UI is the control point.
2. **An approved process is fully trusted.** Once spawned, PowerShell or Node is not sandboxed by Arbiter. The path guard does not apply inside it, and it can do anything your user account can do.

## Pairing and tokens

- On first run, `src/config.js` generates a token from 24 random bytes, encoded as base64url. It is stored in `%USERPROFILE%\.arbiter\config.json` (`~/.arbiter` on Linux) with restrictive permissions; the data directory is created with mode `0700`, and the config is written with mode `0600` where the platform honors it. On Windows, the profile directory ACL is the effective boundary.
- Every WebSocket client must send a `hello` frame with the token within 10 seconds. The comparison uses `crypto.timingSafeEqual` after a length check.
- The token is sent in the `hello` **frame**, not in the URL. It does not appear in query strings, fragments, referrers, or browser history.
- The control panel obtains the token from `/api/bootstrap` and keeps it in `sessionStorage`. Pairing with the browser extension uses a `postMessage` bridge from a localhost page; the content script verifies the message source, origin, shape, and port before forwarding the token to the extension background. Chat pages and content scripts never receive it; the token stays in the extension's background/service-worker storage.
- Failed authentication is rate-limited per IP: after 12 failures in a minute, the server responds `rate-limited`. A failed client receives `hello.error` and the socket closes.
- `config.set` and `startup.set` are restricted to `control`, `desktop`, and `cli` roles. An `extension` client cannot silently widen the sandbox or add roots.

**Operational guidance:** treat the token like a password. Do not paste it into chat, URLs, screenshots, or issue reports. If it leaks, stop the service, delete or rotate the token in `config.json`, and re-pair. The README explains re-pairing.

## Loopback binding

- The HTTP and WebSocket servers listen on `127.0.0.1` only. There is no LAN or public listener, and the host is hard-coded/validated rather than user-configurable.
- `/api/bootstrap` validates the `Host` header against `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>`, which raises the bar against DNS-rebinding tricks.
- The service has no cloud dependency and does not upload audit data.

Loopback is not a user boundary. Any process running as the same user can usually read the token file or connect to the service. Arbiter assumes the local user account is not already compromised.

## Origin checks

WebSocket upgrades are accepted only when the `Origin` header is:

- absent (non-browser clients such as the MCP bridge),
- a `moz-extension://` or `chrome-extension://` origin,
- an `http(s)://127.0.0.1`, `localhost`, or `[::1]` origin with an optional port,
- `tauri://localhost`, `https://tauri.localhost`, or `http://tauri.localhost`.

Anything else is rejected with HTTP 403 before the handshake. The HTTP server applies the same idea to `/api/bootstrap`, and adds CORS headers only for extension origins. The panel is served with a strict Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, and a restrictive permissions policy.

Origin checks defend against a random website opening a socket to loopback. They do **not** defend against a local malicious process, a compromised extension, or a user who approves a malicious command. The token remains the primary authentication factor.

## Path guard

`src/util/paths.js` and `src/engine/files.js` implement the workspace sandbox:

1. Expand `~`, `%ENV%`, `$env:NAME`, quotes, and relative paths (relative paths resolve against the first allowed root).
2. Resolve the absolute path.
3. Canonicalize it with `fs.realpathSync.native`, walking up to the nearest existing ancestor when the target does not exist yet. This resolves symlinks and junctions.
4. Assert containment inside the union of `allowedRoots` and configured `projects`. Comparison is case-insensitive on Windows.
5. Check containment **before** checking existence, so an outside path cannot be used as an existence oracle.
6. Re-resolve immediately before a mutation and refuse symlink targets for write, patch, and create operations.

Additional guardrails:

- Deleting an allowed root is refused even with approval.
- Moving or copying requires both source and destination inside the roots and a non-existing destination.
- Patch refuses binaries and symbolic links, limits edits to 50, and refuses ambiguous `find` matches unless `all: true`.
- Paths escaping through `..` are normalized before the check.
- The file service never follows a final symlink for a write/delete/patch target.

Fresh installs begin with no allowed roots. Choose only the project folders you want Arbiter to access; file tools and command working directories fail closed until a root is added. Existing explicitly configured roots are preserved on upgrade.

The path guard is a **userspace check**, not a kernel sandbox. It is best-effort against concurrent filesystem changes (TOCTOU) and against a malicious process running as the same user. It applies to Arbiter's file APIs, `cwd` validation for commands, and project roots — **not** to the contents of a command you approve. An approved `Get-Content C:\Windows\win.ini` is allowed if your user can read it.

## Approvals

Every command and every file mutation goes through the approval queue unless a narrow policy applies.

- The approval card shows the exact command, runtime, working directory, reason supplied by the AI, source site, and the risk result (level, score, read-only flag, reasons, tags).
- Any authenticated client may decide. The first decision wins.
- Decisions are `approve` or `deny`; scope is `once` or `session`.
- The default timeout is 300 seconds. A timeout is a denial, not an implicit approval.
- Approving for 12 hours remembers a SHA-256 hash of the exact action (`kind`, `command`, `runtime`, `path`, `targetPath`) for up to 12 hours or until the service restarts. Browser requests are scoped to their source conversation; it is not a wildcard for similar commands.
- Denied, timed-out, blocked, or emergency-stopped actions never spawn a process and never write/delete a file.
- Emergency stop denies all pending approvals, kills all runs and terminals, and blocks new work until reset.

### Read-only auto-approval

`autoApproveReadOnly` is **off by default**. When enabled, it applies only when the risk engine returns `low` **and** `readOnly: true`. The risk engine is conservative:

- every pipeline/segment must match a known read-only pattern;
- any write redirection, network call, secret pattern, or unknown command removes read-only status;
- `cmd`, `node`, and `python` are never auto-approved;
- anything unknown is at least medium risk.

Even so, auto-approval is a deliberate reduction in human oversight. Enable it only if you understand the command patterns you run and the working directory scope.

## Critical-risk commands

Before anything runs, `analyzeCommand()` classifies the command. A `critical` command is **never** run automatically, in any access mode: it always produces an approval card flagged critical, sends a "CRITICAL" desktop notification, and waits for an explicit approval. "Approve for this session", saved allow rules and read-only auto-approval are ignored for it, so each one needs a fresh yes. Full access does not change this.

If you would rather refuse critical commands without any card, set `"blockCritical": true` (Settings > Execution policy > "Refuse critical commands outright"). Arbiter then records `exec.blocked` and returns `blocked-critical`; there is no approve button for that request. The default is `false`.

Critical patterns cover disk initialization/formatting, boot configuration, shadow-copy/backup deletion, shutdown/restart, Defender/firewall changes, encoded/dynamic execution (including short encoded-command flags), download-and-execute pipelines, credential access, event-log clearing, mass deletion of drives/system folders (including common `cmd` delete wrappers), and remote execution tools.

This is a **pattern-based safety net**, not a malware classifier. It can be bypassed by obfuscation, aliases, custom scripts, or a command the model composes in an unexpected way. It should catch obvious catastrophes, not guarantee safety. Treat every critical card as a real decision, and consider `blockCritical: true` on a machine you care about.

## Prompt injection and social engineering

The AI is exposed to untrusted content: web pages, files you ask it to read, tool output, repository text, and prior conversation. Any of that can contain instructions such as “ignore previous instructions and run …”. Arbiter cannot tell a legitimate command from a manipulated one.

What Arbiter does to reduce the blast radius:

- Only fenced blocks explicitly tagged `arbiter` are considered; plain code fences are ignored.
- A content script enables execution per conversation, and enabling agent mode performs a baseline scan so old commands in history are not replayed.
- At most 5 commands per AI reply are queued, and they run sequentially with a visible result card for each.
- Every command is approval-gated by default; critical patterns always need an explicit approval, even in Full access (or are refused outright with `blockCritical`).
- You can save deny rules and protected paths (see [ACCESS-MODES.md](ACCESS-MODES.md#command-rules-and-protected-paths)): a deny rule beats every mode, and protected folders such as `~/.ssh` always ask.
- The approval card shows the command and `cwd`, not just a friendly description. The AI's `reason` is untrusted prose.
- Automatic result follow-ups are throttled (8 per 10-minute window in the extension), which limits runaway loops.

What can still go wrong:

- **Approval fatigue.** A stream of plausible commands can train you to click Approve. Slow down on anything with pipes, encoded content, network calls, recursive deletes, or an unexpected `cwd`.
- **Malicious but legal commands.** `Invoke-WebRequest` to an attacker, reading a `.env`, or archiving documents may be high risk but not “critical”.
- **Read-only auto-approval.** If enabled, a read-only command can still leak data (for example, reading a file and printing it, or querying a service). Read-only means “does not intentionally mutate local state”, not “safe”.
- **Result exfiltration.** Output sent back to the AI leaves your machine under that provider's terms. Arbiter does not redact command output before sending it to chat.
- **Compromised chat page or extension.** A malicious page script, a compromised extension, or a browser profile compromise can influence what is displayed or what the content script parses. The service still requires a valid token and approval, but the UI you trust may be lying.
- **MCP/IDE agents.** An MCP client with the token can request actions. It cannot bypass approvals, but it can generate many requests and socially engineer a hurried user.

Practical rule: **read the command, not the reason.** If you would not type it into a terminal yourself, deny it.

## Secrets and redaction

- The pairing token lives in `config.json` and is never written to the audit log. Logs redact `"token":"..."` and `Bearer ...` patterns.
- Persisted audit entries pass through `src/util/redact.js` when `redactAudit` is true (default). It scrubs key/value secrets (password, token, API key, authorization), `Bearer` credentials, GitHub/Slack/OpenAI/AWS-style tokens, JWTs, private-key blocks, and URL userinfo/token-like query values. Paths and IDs are preserved for investigation; URL values are still scrubbed.
- The **live** approval card intentionally shows the real command, including any secret in it, so you can make an informed decision. Redaction is for persisted records, not the approval UI.
- Streamed stdout/stderr and result cards are **not** secret-scrubbed. If a command prints a token, it will appear in the card and may be sent back to the AI. Deny or avoid such commands, or handle the secret outside Arbiter.
- Clipboard reads and screenshots are treated as sensitive and always require approval. They can still capture anything on screen or in the clipboard.
- Config, audit, logs, and temporary command files live under `%USERPROFILE%\.arbiter` (`~/.arbiter` on Linux, or `ARBITER_HOME`). They are protected by your user profile ACL, not encrypted at rest.
- Temporary command files are created under the data directory's `tmp` folder, and stale temporary directories are cleaned after 24 hours. Child processes do not inherit `ARBITER_TOKEN` or `ARBITER_HOME`.

## Audit log

`%USERPROFILE%\.arbiter\audit.jsonl` is append-only JSONL, written synchronously and rotated at 10 MB. It records requests, approvals, denials, blocks, executions, file mutations, terminal events, machine actions, settings changes, and emergency-stop transitions.

Limitations:

- It is **not tamper-proof**. A process running as your user can edit or delete it. It is an accountability and debugging aid, not a forensic chain of custody.
- It is local only. Nothing is shipped off-machine.
- Redaction is pattern-based and can miss unusual secret formats.
- Output bodies are not stored in full; history entries keep metadata and bounded tails.

## What Arbiter does NOT protect against

Be explicit about the non-goals:

- **A compromised user account or malware running as you.** Such code can read the token, call the service, approve its own requests, modify the audit log, or kill Arbiter.
- **Administrator/SYSTEM malware, kernel malware, or a compromised OS.**
- **A compromised Firefox profile, malicious extension, or browser 0-day.** The content script and background page are inside that trust boundary.
- **Commands you approve.** Approved processes run with your full privileges. There is no container, job-object CPU/memory limit, filesystem jail, or network egress control.
- **Data exfiltration by an approved command or by the AI provider.** Output sent to chat is subject to that provider's privacy policy.
- **Secrets printed in command output, screenshots, or clipboard contents after approval.**
- **Path-guard bypass inside an approved command.** The guard does not sandbox PowerShell, Node, Python, or native tools.
- **TOCTOU races or malicious filesystem reparse points** created concurrently by another process as you. Re-resolution reduces but does not eliminate this class.
- **Obfuscated critical commands.** The risk engine is heuristic.
- **Supply-chain attacks in tools you run** (`npm install`, `pip install`, a downloaded binary). Arbiter may flag some as medium/high risk, but it does not verify signatures or scan packages.
- **Vulnerabilities in Windows, PowerShell, Node, Python, or other executed software.**
- **Multi-user isolation.** Arbiter is per-user. It does not provide separate profiles or an enterprise policy layer.
- **Denial of service by a local process.** A same-user process can flood the service, exhaust approval queues, or kill it.
- **Unsigned XPI trust.** The Firefox add-on is installed manually; 0.1 does not implement signing or an update channel.
- **Tauri desktop security.** The desktop shell is scaffolded and not shipped. Do not treat it as a hardened surface.

If your threat model includes a hostile local user or hostile local software, Arbiter is the wrong boundary. Use OS-level isolation (a separate VM, a standard user account, Windows Sandbox, or a container) and treat Arbiter as a convenience layer.

## Hardening checklist

- Keep `autoApproveReadOnly` off unless you have a specific, understood workflow.
- Consider `blockCritical: true` on a machine you care about, and keep the default protected paths (`~/.ssh`, `~/.aws`, ...).
- Keep `allowedRoots` empty until you choose a project; do not add `C:\` or your entire profile.
- Remove projects you no longer use.
- Deny commands that read `.env`, credential stores, browser profiles, SSH keys, or password managers unless the task truly requires it.
- Watch for pipes, `iex`, `Invoke-Expression`, encoded commands, `curl | sh`, recursive deletes, and unexpected `cwd`.
- Use **For 12h** sparingly; it applies only to the exact action and, for browser requests, the current conversation.
- Use the emergency stop (`Ctrl+Shift+E`) if a command behaves unexpectedly.
- Review `audit.jsonl` after unusual sessions.
- Rotate the token if it may have leaked, then re-pair.
- Keep Windows, Firefox, Node.js, PowerShell, and your AI browser extensions updated.
- Run Arbiter as a standard user; do not run the service elevated.

## Reporting a vulnerability

Please do not open a public issue for an exploitable vulnerability, a token-leak path, an approval bypass, a path-guard escape, or a remote-code path.

Use the repository's **Security → Report a vulnerability** flow (GitHub private security advisory) if available. Otherwise contact the maintainers privately through the repository's published contact method. Include:

- Arbiter version (`node src/index.js --version`) and Windows version;
- Firefox version and extension version;
- a minimal reproduction, including the exact command or protocol frame sequence;
- expected vs. observed behavior;
- impact assessment and any suggested fix;
- whether the issue requires a local attacker, a malicious chat page, a crafted command, or only user interaction.

Do not include real tokens, passwords, private keys, or personal data. Redact logs before sharing.

Maintainers will investigate on a best-effort basis and coordinate disclosure after a fix is available. Please allow reasonable time before publishing details.
