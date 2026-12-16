# Quick start (Windows)

A focused first-run guide for Windows 10/11. **On Linux, follow the [README quick start](../README.md#5-minute-quickstart) instead** (one command: `curl -fsSL https://raw.githubusercontent.com/Mossesmuwa/arbiter/main/install.sh | bash -s -- --startup`); the pairing and first-command steps below apply to both. For the full feature tour, see the [README](../README.md). For the release checklist, see [ACCEPTANCE.md](ACCEPTANCE.md).

## What you need

- Windows 10 or Windows 11.
- Firefox 115 or newer, or Brave/Chromium. The Chromium build is separate; see [BROWSERS.md](BROWSERS.md).
- Node.js 20.11 or newer (the installer payload includes what it needs; a checkout needs `node` on `PATH`).
- PowerShell 5.1 (built into Windows). Optional: PowerShell 7 (`pwsh`), Python, Git.
- No AI chat account is required for guest-capable sites; ChatGPT and Venice AI were verified signed out. An account is only needed for saved chats/history and account-only features. Abliterator.ai is the primary target; other sites use adapters or generic heuristics.

## 1. Install Arbiter

### Option A — installer (recommended)

```powershell
.\dist\ArbiterSetup-0.2.0.exe
```

This installs per-user to `%LOCALAPPDATA%\Programs\Arbiter`, creates a Start Menu shortcut, and offers optional run-at-login. No administrator prompt.

### Option B — from a checkout

```powershell
npm install
npm run install:user
```

### Start the service

Use the **Arbiter** Start Menu shortcut, or from a checkout:

```powershell
node src/index.js
```

Verify:

```powershell
Invoke-RestMethod http://127.0.0.1:17373/health
```

You want `name: arbiter`, `version: 0.2.0`, and `emergency.engaged: false`.

Fresh installs intentionally start with **no allowed folders**. In **Settings → Allowed roots**, add only the project folder you want Arbiter to work inside. Until you choose one, file tools and command working directories stay unavailable. Existing saved roots are preserved on upgrade.

## 2. Install the Firefox extension

1. Open `about:addons`.
2. Click the gear icon.
3. Choose **Install Add-on From File…**.
4. Select `dist\arbiter-extension.xpi`.

Firefox will not install an unsigned XPI silently. The manual step is expected. For managed deployments, sign the XPI or use an enterprise policy; 0.1 does not sign it for you.

After installing, pin the Arbiter toolbar icon. Its popup has an **Arbiter** switch that is off by default; switch it on only when you want the HUD on chat pages. Open or reload a chat after changing the switch. Turn it off again when you are done.

## 3. Pair the extension

1. Open the control panel: <http://127.0.0.1:17373/>.
2. Go to **Settings → Pairing**.
3. Click **Pair extension**.

The token is passed over a localhost-only `postMessage` bridge and is never put in a URL. If pairing does not work, print the token and paste it into the extension options:

```powershell
node src/index.js --print-token
```

The extension popup should show a connected state. The control panel should list the extension as paired.

## 4. Run your first approved command

1. With the toolbar switch on, open or reload Abliterator.ai (or another supported chat).
2. Click the Arbiter HUD.
3. Enable **Agent mode** for this conversation.
4. By default, enabling Agent mode sends the setup instructions automatically. To send them manually, click **Teach AI** in the extension popup or **Teach AI to use Arbiter** in the HUD. This sends a chat message without replacing an existing draft or changing access permissions.
5. Ask:

   > Use Arbiter to list the files in my project folder and show the Git status.

6. The AI replies with a fenced block tagged `arbiter`. Review the approval card:
   - **Command** — the exact command;
   - **Working directory** — must be a folder you recognize;
   - **Risk** — low/medium/high, with reasons;
   - **Reason** — the AI's explanation (untrusted prose);
   - **Source** — the chat site.
7. Click **Approve**.
8. Watch stdout/stderr stream into the result card. The extension sends the real output back to the chat.

### Modes

With Agent mode on, the HUD's **Access** switch controls how much the AI can do without a click. It is a one-click segmented control (**Ask · Read · Full**), and the collapsed HUD shows the current mode as a small badge:

- **Ask** (default) — every command needs an approval card.
- **Read** — only commands the risk engine marks low-risk and read-only run; anything that can change your PC is denied with a clear message and no card.
- **Full** — commands run without a card. Critical-risk commands (disk wipes and the like) still stop, are flagged and wait for your approval; emergency stop still works, and every run is audited.

The choice is saved per site, survives reloads, and can also be cycled from the keyboard with **Alt+Shift+A** (ignored while you are typing).

Tagged blocks can also use two tools without a shell:

- `{"tool":"http.fetch","url":"https://example.com/data.json","reason":"Fetch JSON"}` fetches a URL through the local service. Approval still applies in Ask mode; private and loopback addresses are rejected.
- `{"tool":"shell.background","command":"npm run dev","title":"Dev server"}` starts a persistent terminal that you can read, write to, or stop from the HUD Terminals list.

If the request is outside your allowed roots, Arbiter rejects it before approval. Add the folder as a project/root in **Settings** or **Files** first.

## 5. Verify the audit trail

```powershell
Get-Content $env:USERPROFILE\.arbiter\audit.jsonl -Tail 10
```

You should see the request, the approval decision, and the execution result. Secrets in persisted entries are redacted by default; the live approval card still shows the real command so you can decide.

## Where things live

| Item | Path |
| --- | --- |
| Install directory | `%LOCALAPPDATA%\Programs\Arbiter` |
| Config and token | `%USERPROFILE%\.arbiter\config.json` |
| Audit log | `%USERPROFILE%\.arbiter\audit.jsonl` |
| Service log | `%USERPROFILE%\.arbiter\logs\arbiter.log` |
| PID file | `%USERPROFILE%\.arbiter\arbiter.pid` |
| Temporary command files | `%USERPROFILE%\.arbiter\tmp` |
| Control panel | `http://127.0.0.1:17373/` |
| Extension package | `dist\arbiter-extension.xpi` |
| Installer | `dist\ArbiterSetup-0.2.0.exe` |

`ARBITER_HOME` overrides the data directory. `--data-dir` overrides it for one process.

## First-run troubleshooting

| Symptom | Fix |
| --- | --- |
| Panel does not load | Start the service; check `/health`; look at `logs\arbiter.log` |
| Extension says disconnected | Re-pair; confirm the port matches the service; reload the chat tab |
| “Invalid pairing token” | Re-print the token, clear the extension token, pair again; do not put the token in a URL |
| Port 17373 in use | Run `node src/index.js --port 18000`, set the same port in the extension, open the new panel URL |
| No approval card appears | Agent mode must be on before the reply; the block must be tagged `arbiter`; only 5 blocks per reply are queued |
| “Path is outside the allowed roots” | Add the folder as a root/project; relative paths resolve to the first root |
| A critical command is waiting for approval | By design, even in Full access. Read the card, then approve or deny. Set `blockCritical: true` to refuse them outright instead |
| Firefox refuses the XPI | Use `about:addons` → gear → **Install Add-on From File…**; unsigned add-ons cannot auto-install |

## Next steps

- Read [ARCHITECTURE.md](ARCHITECTURE.md) to understand the execution and approval flow.
- Read [SECURITY.md](SECURITY.md) before enabling read-only auto-approval or adding broad roots.
- Set up [MCP](../README.md#mcp-setup) if you want an IDE agent to use Arbiter.
- Run the [acceptance checklist](ACCEPTANCE.md) before relying on a build.
- Want to contribute? See [CONTRIBUTING.md](../CONTRIBUTING.md).
