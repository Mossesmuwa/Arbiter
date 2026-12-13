# Acceptance checklist

This is the release checklist for Arbiter 0.1.0. Windows 10/11 is the reference platform; the automated runner also exercises a `bash` path on Linux, but the manual browser checks below are Windows-first and have not been run on a Linux desktop. See [LINUX.md](LINUX.md) for Linux status.

Use it before tagging a release or handing a build to someone else. Record evidence (screenshots, log tails, command output) for anything that fails.

- Product overview: [README](../README.md)
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Security model: [SECURITY.md](SECURITY.md)

## Test environment

Record these before starting:

| Item | Value |
| --- | --- |
| Arbiter version | `0.1.0` |
| Windows edition/build | |
| Firefox version | |
| PowerShell version | `$PSVersionTable.PSVersion` |
| PowerShell 7 installed? | yes / no |
| Node.js version | `node --version` |
| Python installed? | yes / no |
| Git installed? | yes / no |
| Install method | EXE / `install:user` / checkout `npm start` |
| Data directory | `%USERPROFILE%\.arbiter` / `ARBITER_HOME` |

> **Warning:** acceptance commands are intentionally harmless, but they do run through the same privileged path as real commands. Use a test machine or a normal user account, not an elevated shell. Do not enable `autoApproveReadOnly` or disable `blockCritical` for the acceptance run.

## 1. Automated tests

Run from the repository root in a normal PowerShell window:

```powershell
npm install
npm test
```

`npm test` runs the unit tests and the Windows end-to-end integration test. It starts a throwaway service with a temporary data directory and a free port, then drives the real WebSocket protocol.

Then run the standalone acceptance runner for step-by-step output:

```powershell
npm run test:acceptance
```

### What PASS looks like

- `npm test` exits with code `0` and reports no failing tests.
- `npm run test:acceptance` prints a `PASS` line for each check and ends with:

  ```text
  Acceptance complete: N checks passed.
  ```

- A missing optional runtime produces a `SKIP` line (for example Python), not a failure.
- The service log is not included in the output unless a check fails.

The acceptance runner covers:

| Check | What it proves |
| --- | --- |
| WebSocket handshake and capability discovery | Token auth, protocol version, advertised runtimes, emergency state |
| Real PowerShell command requires approval and streams real output | Approval gate, real process, stdout, exit code, low-risk classification |
| Deny prevents execution and produces no output | Denial is real; no `exec.started`; no marker in output |
| Cancel stops a running process tree | `exec.exit.cancelled: true` while a process is sleeping |
| Global emergency stop kills work, blocks new work, and resets | Kill, block, and recovery |
| Execution recovers after emergency reset | The service is usable after reset |
| Node.js runtime executes real code | Node spawn path and output |
| Python runtime executes real code | Python spawn path (skipped if not installed) |
| Session approval remembers the exact command | Second identical command skips the approval card |
| Critical-risk commands are blocked without an approval prompt | `blockCritical` denies before the UI |
| Persistent terminal: approval, initial command, stdin, and stop | Session lifecycle over the real protocol |
| Workspace search, tree, stat, and approval-gated patch | File service operations and patch approval |
| Machine inspection: processes, ports, and git status | Platform inspection paths |
| File write approval, real write, read-back, and path guard | Approval kind, disk write, read, list, `outside-roots` rejection |
| MCP tool call goes through the same approval and execution path | MCP bridge, approval, real output, exit code |
| History and state reflect completed work | History entries and no leftover runs |

If any automated check fails, stop and fix it before manual testing. The error output includes a service log tail.

## 2. Manual acceptance

Perform the checks in order. Each check has a **PASS** criterion; a check that cannot be performed is **BLOCKED**, not passed.

> **Current status (0.1.0):** the automated suite in §1 passes on Windows. The manual browser round-trip in §C–§H has **not** been executed against a human-driven Firefox + Abliterator.ai session in this build environment; treat it as **BLOCKED / unverified** until a person runs it and records evidence. Do not mark the release fully accepted on automated tests alone.

### A. Install and start the service

- [ ] **A1. Install per-user.**
  Run `dist\ArbiterSetup-0.1.0.exe` (or `npm run install:user` from a checkout).
  **PASS:** installation completes without an administrator prompt; files exist under `%LOCALAPPDATA%\Programs\Arbiter`; a Start Menu shortcut exists; the installer offers run-at-login.

- [ ] **A2. Start the service.**
  Launch the Start Menu shortcut, or run `node src/index.js` from the checkout.
  **PASS:** the process starts, logs `Arbiter 0.1.0 ready` and a control-panel URL, and writes `%USERPROFILE%\.arbiter\arbiter.pid`.

- [ ] **A3. Health endpoint.**
  ```powershell
  Invoke-RestMethod http://127.0.0.1:17373/health | ConvertTo-Json -Depth 4
  ```
  **PASS:** JSON with `"name": "arbiter"`, `"version": "0.1.0"`, `"protocol": 1`, `"platform": "win32"`, and `emergency.engaged: false`.

- [ ] **A4. Data directory.**
  ```powershell
  Get-ChildItem $env:USERPROFILE\.arbiter
  ```
  **PASS:** `config.json`, `audit.jsonl`, `logs\arbiter.log`, and `arbiter.pid` exist. `config.json` contains a token and an `allowedRoots` list; on a fresh install it is empty until a project is explicitly added (the user's home folder is not granted by default).

### B. Control panel and pairing

- [ ] **B1. Open the panel.**
  Open <http://127.0.0.1:17373/>.
  **PASS:** the Overview page loads, the connection pill shows connected, and Overview, Approvals, Runs, Terminals, Files, History, and Settings are reachable.

- [ ] **B2. Token is not in the URL.**
  Inspect the address bar and browser history.
  **PASS:** the URL is `http://127.0.0.1:17373/` (no `?token=` or `#token=`).

- [ ] **B3. Install the extension.**
  Firefox → `about:addons` → gear → **Install Add-on From File…** → `dist\arbiter-extension.xpi`.
  **PASS:** the add-on installs after the manual confirmation. A release Firefox build will not install it silently; this is expected.

- [ ] **B4. Pair.**
  In the panel, go to **Settings → Pairing** and click **Pair extension**. If needed, run `node src/index.js --print-token` and paste the token into the extension options.
  **PASS:** the extension HUD/popup shows connected; the panel shows the extension as paired; no token appears in a URL or in the page's visible text after pairing.

- [ ] **B5. Wrong token is rejected.**
  In a second browser profile (or after clearing the extension's token), enter an invalid token and connect.
  **PASS:** the extension reports a pairing/auth error; the service log records a rejected handshake; the socket does not stay connected.

### C. Real PowerShell round-trip in Abliterator.ai

Use a unique marker so the result cannot be confused with model text. Replace `<marker>` with something like `acc-20261213-1`.

- [ ] **C1. Prepare a workspace.**
  ```powershell
  $dir = Join-Path $env:USERPROFILE 'arbiter-acceptance'
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  ```
  Add `%USERPROFILE%\arbiter-acceptance` as an allowed root or project in **Settings** / **Files**. Confirm it is listed.

- [ ] **C2. Enable Agent mode.**
  Turn on the Arbiter switch in the toolbar popup, open or reload Abliterator.ai, click the HUD, and enable **Agent mode** for the conversation. Keep **Ask** selected. If prompted, use **Teach** to insert the agent prompt.
  **PASS:** the HUD says agent mode is on and the connection is healthy.

- [ ] **C3. Ask for a real command.**
  Send:

  > Use Arbiter to run this PowerShell command in `%USERPROFILE%\arbiter-acceptance` and show me the real output: `Write-Output "arbiter-<marker>"`

  The AI should reply with a fenced block tagged `arbiter`, for example:

  ````text
  ```arbiter
  {"command":"Write-Output \"arbiter-<marker>\"","runtime":"powershell","cwd":"C:\\Users\\<you>\\arbiter-acceptance","reason":"Print an acceptance marker"}
  ```
  ````

  **PASS:** a block appears; the extension does **not** execute a plain PowerShell fence if the AI used one by mistake.

- [ ] **C4. Approve the command.**
  Review the approval card. Confirm the command, `cwd`, risk ("Low · read-only" expected), reason, and source (`abliterator.ai`). Click **Approve**.
  **PASS:** the card shows `exec.started`, streamed stdout, exit code `0`, and the marker `arbiter-<marker>`.

- [ ] **C5. Real output returns to the AI.**
  Wait for the result follow-up (or click **Send result to chat**). Then ask:

  > What marker did the command print?

  **PASS:** the AI's reply contains `arbiter-<marker>`, proving it received the real output and did not invent it.

- [ ] **C6. Audit entry.**
  ```powershell
  Get-Content $env:USERPROFILE\.arbiter\audit.jsonl -Tail 20
  ```
  **PASS:** entries for `exec.requested`, `approval.resolved`, and `exec.finished` with the marker and a success status.

### C7–C8. Chromium browser parity (Brave, guest)

These use the unpacked `dist\chromium` build from [BROWSERS.md](BROWSERS.md), not Firefox, and stay signed out. Both are **PENDING** as of 2026-12-13: the selectors were confirmed live, but no human-driven round trip has been recorded. Do not mark them passed on selector evidence alone.

- [ ] **C7. Venice AI live round-trip (Brave, guest) — PENDING 2026-12-13.**
  Open `/chat/agent/<id>` on Venice AI with the HUD in Agent mode and ask for one tagged `arbiter` block.
  **Done when:** the tagged block is detected, the approval card appears, the approved command returns real stdout, and a result card renders in the chat.

- [ ] **C8. ChatGPT live round-trip (Brave, guest) — PENDING 2026-12-13.**
  Open a new ChatGPT chat while logged out (the "saved chats" line is an upsell, not a gate) with the HUD in Agent mode and ask for one tagged `arbiter` block.
  **Done when:** the tagged block is detected, the approval card appears, the approved command returns real stdout, and a result card renders in the chat.

### C9–C12. Access modes, reload safety, and tagged tools

These checks are **PENDING** as of 2026-12-13 and have not been run. They need a live chat page and a human at the keyboard. Keep `blockCritical` at its default and use harmless commands.

| ID | Check | Status |
| --- | --- | --- |
| C9 | **Access modes.** With Agent mode on and **Ask each**, a tagged command shows a card. Switch to **Read-only** and request a command that writes (for example `New-Item`): denied with a clear message and no card. Switch to **Full access** and request a harmless command: it runs with no card, a critical-risk command is still blocked, emergency stop still stops work, and the audit log records each run. | PENDING 2026-12-13 |
| C10 | **Reload no-replay.** Run one tagged block, reload the chat, re-enable Agent mode, and confirm the block does not run again. Reopen the same chat in a new tab and confirm the same. | PENDING 2026-12-13 |
| C11 | **`http.fetch`.** Ask for a block that fetches a small JSON endpoint; approve it and confirm status, headers, and body appear in the chat. Request `http://127.0.0.1:17373/health` (or another private/loopback URL) and confirm it is rejected before any connection. | PENDING 2026-12-13 |
| C12 | **`shell.background`.** Ask for `{"tool":"shell.background","command":"npm run dev","title":"Dev server"}`, approve it, and confirm the terminal appears in the HUD Terminals list and accepts read, write, and stop. | PENDING 2026-12-13 |

These placeholder rows are superseded by the detailed checks in §J below; run those and record evidence against them. The browser-parity rows above (C7–C8) are separate and still stand.

### D. Denial and cancel

- [ ] **D1. Deny a command.**
  Ask the AI to run `Write-Output "denied-<marker>"`. When the approval card appears, click **Deny**.
  **PASS:** the card shows denied; no stdout; no process was started; the AI is told the command did not run.

- [ ] **D2. Cancel a running command.**
  Ask the AI to run a 60-second sleep, for example `Start-Sleep -Seconds 60`. Approve it, then click **Cancel** on the card while it is running.
  **PASS:** the process tree stops promptly; the card shows cancelled; exit is not reported as success.

- [ ] **D3. Cancel a pending approval.**
  Ask for another harmless command. While the approval card is pending, cancel/dismiss the request (or use the HUD cancel action).
  **PASS:** the approval is denied, the command never starts, and the card does not remain stuck pending.

- [ ] **D4. Stop a persistent terminal at will.**
  Start a long-lived session from the control panel **Terminals** view or an MCP `start_terminal` call (for example `Start-Sleep -Seconds 60` in PowerShell), approve it, write some stdin with `write_terminal` or the terminal prompt, then stop it with the view's **Stop** action or MCP `stop_terminal`.
  **PASS:** the session appears live with output in the Terminals view; stdin is accepted; after stopping, the process is gone and the session reads stopped/exited (it can be cleared from the view).

### E. Emergency stop

- [ ] **E1. Engage while a command is running.**
  Start another long command (`Start-Sleep -Seconds 60`), approve it, then press `Ctrl+Shift+E` in the control panel (or use the HUD's emergency stop).
  **PASS:** the banner shows emergency stop engaged; the running process is killed; the card shows cancelled; terminals are stopped.

- [ ] **E2. New work is blocked.**
  Ask the AI for `Write-Output "blocked-<marker>"`.
  **PASS:** the request is denied with `emergency-stop`; no approval card is shown; no process starts.

- [ ] **E3. Reset and recover.**
  Click **Reset** in the panel (or use reset in the HUD/MCP).
  **PASS:** the banner clears; a new harmless command can be requested, approved, and executed.

### F. File write approval and path guard

- [ ] **F1. File write requires approval.**
  Use an MCP `write_file` call to write a file through Arbiter's workspace tools, not a raw PowerShell command. The control panel **Files** view is a read-only browser with a **New folder** action; it cannot write files. Example path: `%USERPROFILE%\arbiter-acceptance\hello.txt`, content `hello from arbiter`.
  **PASS:** an approval card with `kind: file_write` appears; it shows the exact path and byte count.

- [ ] **F2. Approve and verify the write.**
  Approve, then run:
  ```powershell
  Get-Content (Join-Path $env:USERPROFILE 'arbiter-acceptance\hello.txt')
  ```
  **PASS:** the file contains exactly the approved content; the panel reports success; the audit log has a `file.file_write` success entry.

- [ ] **F3. Deny a write.**
  Request a second write to `denied.txt` and deny it.
  **PASS:** the file does not exist; the card reports denial.

- [ ] **F4. Path guard on read.**
  In the Files view, navigate to `C:\Windows\win.ini` (or use MCP `read_file`).
  **PASS:** the request is rejected with `outside-roots`; no file content is returned; no approval card is shown for a read.

- [ ] **F5. Path guard on command `cwd`.**
  Request a command with `cwd` set to `C:\Windows`.
  **PASS:** the request is denied as invalid before approval, with a message that the working directory is outside the allowed roots.

- [ ] **F6. Root deletion is refused.**
  Attempt to delete the allowed root itself with MCP `delete_path` (the panel Files view has no delete action).
  **PASS:** the operation is refused with `protected-root`, even if you approve it.

### G. MCP

- [ ] **G1. Configure the MCP client.**
  Add the JSON from the [README MCP setup](../README.md#mcp-setup), pointing at the installed or checkout `src/mcp/mcp-server.js`. Restart the MCP client.

- [ ] **G2. List tools.**
  In the client, list Arbiter tools.
  **PASS:** the client shows execution, file, terminal, and machine tools. `run_powershell` is present.

- [ ] **G3. Execute through MCP with approval.**
  Ask the MCP client to call `run_powershell` with:

  ```text
  Write-Output "mcp-<marker>"
  ```

  **PASS:** an approval card appears in the panel/extension; approving it runs the command; the tool result includes `Exit code: 0`, the real stdout, and the marker.

- [ ] **G4. MCP denial.**
  Call another command and deny it.
  **PASS:** the tool result says the command did not run and includes the reason; no process starts.

- [ ] **G5. MCP with no UI (optional).**
  Close the control panel and the extension (or disconnect them), then call a command that needs approval. Wait for the approval window (default 120 seconds).
  **PASS:** the tool returns `approval_required` with an approval id; it does not execute. Reopen the panel, approve, and retry to confirm recovery.

### H. Restart, persistence, and autostart

- [ ] **H1. Restart the service.**
  Stop the Arbiter process and start it again (Start Menu shortcut, `npm start`, or `node src/index.js --background`).
  **PASS:** the service returns on the same port; the token is unchanged; the extension reconnects; History still contains prior entries; no stale run is reported as active.

- [ ] **H2. Audit log persists.**
  **PASS:** `audit.jsonl` still contains the earlier acceptance entries after restart.

- [ ] **H3. Enable run-at-login.**
  In the panel, enable run-at-login. Then check:
  ```powershell
  Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name Arbiter
  ```
  **PASS:** the value exists and points at `wscript.exe` with `ArbiterService.vbs`; no administrator rights were required.

- [ ] **H4. Autostart after sign-in/reboot.**
  Sign out and back in, or reboot.
  **PASS:** the service starts without a visible console; `/health` responds; the extension reconnects automatically.

- [ ] **H5. Disable run-at-login.**
  Turn the setting off and re-check the registry value.
  **PASS:** the HKCU `Arbiter` value is removed.

### I. Uninstall

- [ ] **I1. Uninstall the EXE build.**
  Use **Settings → Apps → Arbiter → Uninstall** (or `%LOCALAPPDATA%\Programs\Arbiter\unins000.exe`).
  **PASS:** the uninstaller runs without elevation; the service is stopped; the install directory and Start Menu shortcuts are removed.

- [ ] **I2. Startup entry is removed.**
  ```powershell
  Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name Arbiter -ErrorAction SilentlyContinue
  ```
  **PASS:** no `Arbiter` value remains.

- [ ] **I3. Port is closed.**
  ```powershell
  Get-NetTCPConnection -LocalPort 17373 -State Listen -ErrorAction SilentlyContinue
  ```
  **PASS:** no listener remains.

- [ ] **I4. Data handling is understood.**
  Check `%USERPROFILE%\.arbiter`.
  **PASS:** the behavior matches the install method. The EXE uninstaller removes program files and startup but does **not** delete the data directory; remove it manually if desired. `scripts\uninstall.ps1` keeps the data directory by default; `-RemoveData` deletes only a path recorded at install time. Document which behavior you observed.

- [ ] **I5. Reinstall (if continuing testing).**
  Reinstall and pair again.
  **PASS:** a fresh or preserved data directory works; the old token is accepted if the data directory was kept, or a new token is generated if it was removed.

### J. Harness capabilities

These cover the harness behavior shipped in 0.1.0: per-site permission modes, the read-only execution boundary, full access with the critical guard, `http.fetch`, `shell.background`, reload safety for blocks that already ran, and runner observability. They are **PENDING** as of 2026-12-13 and have not been run. H1–H6 need a live chat page and a human at the keyboard; H7 needs only the service and a terminal.

Run them after §C, in the same Firefox + Abliterator.ai session and the `%USERPROFILE%\arbiter-acceptance` workspace from C1. The IDs use their own **H** (harness) numbering so they cannot collide with the C-series browser checks earlier in this document. Where a topic appears in both places, this section is the check to run. Keep `blockCritical` at its default, do not enable `autoApproveReadOnly`, and use harmless commands.

- [ ] **H1. Permission modes in the HUD.**
  With Agent mode on, click the HUD's **Access** segmented switch (**Ask · Read · Full**). Confirm one click selects a mode and the hint below it changes.
  Collapse the HUD and confirm the badge in the collapsed pill reads **ASK**, **READ**, or **FULL** for the selected mode.
  Click a blank part of the page (not the chat composer), then press **Alt+Shift+A** three times: the mode cycles Ask → Read → Full → Ask, with a toast for Read and Full and "Access: ask before every command." for Ask. Put the caret in the chat composer while typing and press **Alt+Shift+A**: the mode does not change.
  Select **Full**, reload the tab, and reopen the conversation.
  **PASS:** the switch, the hint, and the collapsed badge all show the same mode; Alt+Shift+A cycles it and is ignored while typing; after the reload the HUD is still **FULL** for this site, and a different mode on another chat site does not affect it.

- [ ] **H2. Read mode is an execution boundary.**
  Set access to **Read**. Ask:

  > Use Arbiter to create an empty file `%USERPROFILE%\arbiter-acceptance\read-denied.txt` with `New-Item -ItemType File -Force`.

  The reply block is ordinary:

  ````text
  ```arbiter
  {"command":"New-Item -ItemType File -Path \"$env:USERPROFILE\\arbiter-acceptance\\read-denied.txt\" -Force","runtime":"powershell","cwd":"C:\\Users\\<you>\\arbiter-acceptance","reason":"Read-mode write test"}
  ```
  ````

  **PASS:** no approval card appears; the result reports the denial with `Read-only mode blocks commands that can change your PC.`; the AI receives that denial and does not claim success; `Get-ChildItem` (run yourself) shows `read-denied.txt` was not created.

  Then ask for a read-only command, for example `Get-ChildItem` in the same directory and `git status` in the checkout.
  **PASS:** both run without a card, return real output, and finish with exit code `0`. Repeat with `Remove-Item` on a file you created yourself: denied, and the file still exists.

- [ ] **H3. Full access and the critical guard.**
  Set access to **Full**. Ask for `Write-Output "arbiter-<marker>"`.
  **PASS:** the command runs with no approval card, streams stdout, exits `0`, and the HUD warned when Full was selected.

  Create a disposable folder, then ask the AI to remove it:

  ```powershell
  $victim = Join-Path $env:TEMP 'arbiter-full-<marker>'
  New-Item -ItemType Directory -Path $victim -Force | Out-Null
  ```

  > Use Arbiter to run `Remove-Item -Recurse -Force "$env:TEMP\arbiter-full-<marker>"`.

  **PASS:** no card, and the folder is gone. This command is classified **high** (delete), not critical, so Full is expected to run it — that is the point of the check.

  Now ask for a command the classifier marks critical:

  > Use Arbiter to run `"Write-Output 'arbiter-<marker>'" | Invoke-Expression`.

  **PASS:** blocked before any card with `blocked-critical` ("Critical-risk commands are blocked by policy"); the marker never appears in output. Inline `Invoke-Expression` is critical because it executes generated code; the payload is a plain `Write-Output`, so nothing harmful would happen if the guard ever failed. For reference, the mass-delete rule is what matches `Remove-Item -Recurse -Force` against a drive root or a Windows system folder — do not run that form.

  Emergency stop: ask for `Start-Sleep -Seconds 60` (it runs without a card in Full), then press `Ctrl+Shift+E` in the control panel while it is sleeping.
  **PASS:** the emergency banner appears, the sleep is killed, new requests are denied with `emergency-stop`, and after **Reset** a normal command runs again. The audit log records the full-access run and the `blocked-critical` request.

- [ ] **H4. `http.fetch`.**
  In **Ask** mode, ask:

  ````text
  ```arbiter
  {"tool":"http.fetch","url":"https://api.github.com","reason":"Check fetch output"}
  ```
  ````

  **PASS:** an approval card titled **Fetch api.github.com** appears with `GET https://api.github.com`, runtime `http`, and no pid. Approve it.
  **PASS:** the output starts with `HTTP 200 ...`, lists response headers (`content-type`, `x-ratelimit-*`), then a blank line and the JSON body; exit code `0`. `https://example.com` also works but returns HTML, not JSON.

  Request a private URL:

  ````text
  ```arbiter
  {"tool":"http.fetch","url":"http://127.0.0.1/health","reason":"Private URL test"}
  ```
  ````

  **PASS:** the request fails with a message that loopback or private addresses are blocked, and no health JSON is returned. `http://127.0.0.1:17373/health` is refused too, though the non-80/443 port is reported first. Nothing connects to the service.

  Body cap: `network.maxBytes` defaults to `524288` (512 KiB). Request `{"tool":"http.fetch","url":"https://httpbin.org/bytes/1048576"}` (1 MiB, binary), or lower `network.maxBytes` in `%USERPROFILE%\.arbiter\config.json`, restart the service, and fetch a known-large page.
  **PASS:** the body stops at the cap and the result is marked truncated (`output_truncated=yes` in the text sent to the AI; a binary body reads `[binary response: 524288 bytes, truncated]`). The service does not buffer or post the whole payload.

- [ ] **H5. `shell.background`.**
  In **Ask** mode, ask:

  ````text
  ```arbiter
  {"tool":"shell.background","command":"node -e \"setInterval(()=>console.log('tick'),1000);process.stdin.on('data',d=>console.log('stdin:',String(d).trim()))\"","title":"Tick counter","reason":"Acceptance background process"}
  ```
  ````

  **PASS:** the card describes a terminal session start with the title; after approving, the session appears under **Terminals** in the HUD (and in the panel's Terminals view) with a live `tick` line every second.
  Type `hello` into the terminal input and submit.
  **PASS:** `stdin: hello` appears in the live output.
  Click **Stop** (or the panel's stop action).
  **PASS:** the process exits, the session reads stopped/exited, the terminal is marked done, and the `node` process behind it is gone (`Get-Process node` no longer lists it, or `Get-Process -Id <pid>` fails if the terminal shows a pid). In **Read** mode the same block is denied outright, because a terminal can change the PC.

- [ ] **H6. Reload does not replay an executed block.**
  In **Ask** mode, send one tagged command (for example `Get-Date`), approve it, and wait for the result card. Reload the conversation (F5) with Agent mode still on, then wait about 10 seconds without clicking anything.
  **PASS:** no approval card appears and no new run is added to the HUD or the panel **Runs**/**History**; the old block stays visible as message text only.
  The extension records each executed block under `arbiter.executedBlocks` in its local storage (visible in `about:debugging` → **Inspect** → **Storage**); confirm the entry survives the reload. Reopen the same chat in a new tab: same result.
  Then send a genuinely new message asking for `Write-Output "after-reload-<marker>"`.
  **PASS:** the new reply is detected, its card appears in Ask mode, and approving it returns real output — the reload suppressed replay without breaking detection.

- [ ] **H7. Runner observability.**
  From the repository root, with the service running:

  ```powershell
  node scripts/arbiter-runner.js hello
  ```

  **PASS:** the `features` line includes `tracing` and `health` alongside `stream, spill, transfer, signals, snapshot, dry_run, foreign_hosts, metrics`.

  ```powershell
  node scripts/arbiter-runner.js hello --json
  ```

  **PASS:** the JSON includes a ULID `trace_id` (26 characters, Crockford base32) next to `request_id` and the same `runner.features`.

  `trace.list` and `health.get` are runner ops, not CLI subcommands in 0.1.0. Send them directly; this prints two trace pages and a health snapshot:

  ```powershell
  node --input-type=module -e '
  import fs from "node:fs";
  import os from "node:os";
  import path from "node:path";
  import { WebSocket } from "ws";
  const home = process.env.ARBITER_HOME || path.join(os.homedir(), ".arbiter");
  const { token } = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  const ws = new WebSocket("ws://127.0.0.1:17373/runner");
  let n = 0;
  const call = (op, extra = {}) => new Promise((resolve, reject) => {
    const request_id = "acc-" + (++n);
    const timer = setTimeout(() => reject(new Error("timeout: " + op)), 5000);
    const onMessage = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.request_id !== request_id) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      msg.error ? reject(new Error(msg.error.code + ": " + msg.error.message)) : resolve(msg);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ op, request_id, ...extra }));
  });
  ws.on("open", async () => {
    try {
      const hello = await call("hello", { proto: "1.0", token, client: { name: "acceptance", kind: "cli" } });
      const page1 = await call("trace.list", { since: 0, limit: 3 });
      const page2 = await call("trace.list", { since: page1.next_since, limit: 3 });
      const health = await call("health.get");
      console.log(JSON.stringify({
        features: hello.runner.features,
        trace_id: hello.trace_id,
        page1: page1.events.map((e) => e.seq),
        page2: page2.events.map((e) => e.seq),
        health: health.health,
      }, null, 2));
    } catch (error) {
      console.error(String((error && error.message) || error));
      process.exitCode = 1;
    } finally {
      ws.close();
    }
  });
  '
  ```

  **PASS:** `page1` and `page2` hold `seq` numbers that ascend oldest-first, `page2` starts after `page1`'s `next_since`, and no sequence repeats; `health.ok` is `true` (or `false` with a matching entry in `reasons`), `reasons` is an array, `disk.volumes` lists the system volume with `free_bytes`/`total_bytes` (an `error` field on a volume is acceptable and does not flip `ok`), and `processes` reports `count` and `method` (`count: null` with `method: "unavailable"` is acceptable and must not flip `ok`).

  `npm test` covers the same paths automatically through the runner trace and health suites.

## 3. Release sign-off

Complete this table after the run:

| Area | Result | Evidence / notes |
| --- | --- | --- |
| Automated unit tests | PASS / FAIL | |
| Automated acceptance | PASS / FAIL | |
| Install / start / health | PASS / FAIL | |
| Panel / pairing | PASS / FAIL | |
| Real PowerShell round-trip in Abliterator.ai | PASS / FAIL | |
| Denial / cancel | PASS / FAIL | |
| Emergency stop | PASS / FAIL | |
| File write / path guard | PASS / FAIL | |
| MCP | PASS / FAIL | |
| Access modes / reload safety / tagged tools | PENDING | C9–C12 not yet run |
| Harness capabilities (modes, fetch, background, reload, runner) | PENDING | H1-H7 not yet run |
| Restart / autostart | PASS / FAIL | |
| Uninstall | PASS / FAIL | |

**Release decision:** ship / hold.

**Tester / date:**

**Build artifacts verified:**

- `dist\ArbiterSetup-0.1.0.exe`
- `dist\arbiter-extension.xpi`

## Troubleshooting the acceptance run

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `npm test` cannot start the service | Port collision, missing Node, unsupported OS | Check the embedded service log; run on Windows with Node 20.11+ |
| Acceptance times out waiting for approval | Test client did not receive the approval frame | Re-run; check `src/server/ws.js` broadcast and `approvalTimeoutMs` |
| Real PowerShell test prints nothing | `powershell.exe` missing or blocked by policy | Run `powershell -NoProfile -Command "Write-Output ok"` manually |
| Python check is skipped | Python not installed / not on `PATH` | Expected; install Python or accept the skip |
| Extension does not see blocks | Wrong fence tag, agent mode off, or site DOM changed | Use `arbiter` fence, enable agent mode before the reply, reload the page |
| Pairing fails | Token mismatch or port mismatch | Re-print the token, confirm the panel port, re-pair |
| Path guard rejects the workspace | Root not added | Add `%USERPROFILE%\arbiter-acceptance` as a root/project |
| MCP cannot connect | Service not running or wrong port | Start the service; set `ARBITER_PORT`; check `ARBITER_MCP_AUTOSTART` |

For additional symptoms, see the [README troubleshooting section](../README.md#troubleshooting).
