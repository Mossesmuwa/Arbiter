# Installing Arbiter

Arbiter 0.2.0 — human-approved execution for AI. A browser extension plus a local
Node.js service on `127.0.0.1:17373`. This guide covers Windows 10/11. Linux is
fully supported and has its own one-command install: see the
[README quick start](../README.md#5-minute-quickstart) and [LINUX.md](LINUX.md).

This guide is served by the running service at
<http://127.0.0.1:17373/download/guide>.

## Requirements

- Windows 10 or Windows 11.
- Node.js 20 or newer on `PATH` (the installer requires major version 20+;
  `package.json` declares `>=20.11`).
- Firefox 115 or newer (the add-on's `strict_min_version` is `115.0`), or a
  Chromium browser 116+ for the unpacked build (Brave, Chrome, Edge).
- PowerShell 5.1 (built into Windows). PowerShell 7 (`pwsh`), Python, and Git
  are optional runtimes for commands you choose to run.
- No administrator rights. The install is per-user under
  `%LOCALAPPDATA%\Programs\Arbiter` and `%USERPROFILE%\.arbiter`.

> **Linux:** use the one-command installer in the
> [README quick start](../README.md#5-minute-quickstart); see
> [LINUX.md](LINUX.md) for runtimes and desktop limitations.
>
> **No `.exe` in the GitHub release yet:** the installer EXE has to be built on
> Windows (`npm run build:installer`). The reliable way to install today is
> Option B below (`npm install` then `npm run install:user`).

## Workspace access on first run

Fresh installations, whether from the EXE or source, start with no allowed
folders. In **Settings → Allowed roots**, add only the project folder Arbiter
should work inside. File tools and command working directories stay
unavailable until a folder is selected. Existing saved roots are preserved on
upgrade.

## Option A — installer EXE

Run:

```powershell
.\dist\ArbiterSetup-0.2.0.exe
```

What it does (per `scripts/install.ps1` and `installer/install.cmd`):

- Extracts the bundled payload and runs `scripts\install.ps1`.
- Installs to `%LOCALAPPDATA%\Programs\Arbiter` (override with `-InstallDir`).
- Copies `src\`, `public\`, `extension\`, `docs\`, `package.json`, the packaged
  XPI, and production `node_modules`.
- Writes `arbiter-install.json` (provenance marker used by the uninstaller).
- Registers an optional run-at-login value at
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Arbiter` (skip with
  `-NoStartup`), Start Menu shortcuts, and an Add/Remove Programs entry.
- Starts the service hidden (default port 17373; override with `-Port`) and
  waits up to 15 seconds for `/health`.

**Build honesty:** the EXE currently shipping in `dist\` is an IExpress
self-extracting package that runs `install.cmd` (which unpacks `payload.zip` to
`%TEMP%` and calls `install.ps1`). `installer\arbiter.iss` is a real Inno Setup 6
script, but it is only used when `ISCC.exe` is installed at build time; otherwise
`scripts\build-installer.ps1` falls back to IExpress, and finally to
`dist\ArbiterSetup-0.2.0.zip`. Build with:

```powershell
npm run build:installer
```

**Verification status:** `scripts\install.ps1` is exercised end to end in a
temporary sandbox (fresh install, idempotent re-run, health on a temp port,
uninstall with and without `-RemoveData`, `-DryRun`, and dangerous-root
refusal). The IExpress EXE is built from the same freshly staged payload and
structurally contains `install.cmd`, `payload.zip`, and `README-INSTALL.txt`,
but it has **not** been executed against a real profile in this environment, so
IExpress argument forwarding (for example `-InstallDir`) remains unproven. For
a guaranteed scripted install, use `npm run install:user`.

## Option B — from source

```powershell
npm install
npm start
```

`npm start` runs `node src/index.js` in the foreground. CLI flags:

| Flag | Meaning |
| --- | --- |
| `-p, --port <n>` | Service port (default `17373`) |
| `--data-dir <path>` | Data directory (default `%USERPROFILE%\.arbiter`) |
| `-b, --background` | Run without a console |
| `--open` | Open the control panel in the default browser |
| `--print-token` | Print the pairing token and exit |
| `--no-notify` | Disable native Windows notifications |
| `-v, --version` | Print version and exit |
| `-h, --help` | Show help |

For a hidden background process from a checkout, use
`npm run start:bg` (`node scripts/start-background.js`, options `--port`,
`--timeout`, `--no-wait`).

To install a per-user copy (payload copy, launchers, startup, shortcuts,
uninstall entry, service start):

```powershell
npm run install:user
```

`install.ps1` flags:

| Flag | Meaning |
| --- | --- |
| `-InstallDir <path>` | Target directory (default `%LOCALAPPDATA%\Programs\Arbiter`) |
| `-DataDir <path>` | Data directory (default `%USERPROFILE%\.arbiter`, or `ARBITER_HOME`) |
| `-Port <n>` | Service port baked into the launcher and startup entry (default `17373`) |
| `-NoStartup` | Do not add the HKCU Run entry |
| `-NoStart` | Do not start the service after installing |
| `-SkipCopy` | Reuse the existing install directory contents |
| `-SkipShortcuts` | Do not create Start Menu / Desktop shortcuts |
| `-SkipUninstallEntry` | Do not register an Add/Remove Programs entry |
| `-DryRun` | Print every action, change nothing |
| `-Force` | Install over a non-empty directory that is not an existing Arbiter install |

## Load the Firefox extension

Temporary (works in any Firefox, gone after restart):

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…**.
3. Select `extension/manifest.json` (or
   `%LOCALAPPDATA%\Programs\Arbiter\extension\manifest.json` when installed).

Permanent, from a file:

- Download <http://127.0.0.1:17373/download/extension.xpi>, or build it:
  `npm run build:xpi` → `dist\arbiter-extension.xpi`.
- Open `about:addons` → gear icon → **Install Add-on From File…** and pick the
  XPI.

The add-on ID is `arbiter@local.dev`. The XPI is unsigned; Firefox release
builds refuse unsigned add-ons (see Troubleshooting). Temporary add-ons do not
survive a browser restart and must be reloaded from `about:debugging`.

### Chromium (Brave, Chrome, Edge)

Build the unpacked extension and load it:

```powershell
npm run build:chromium
```

Then open `brave://extensions` (or `chrome://extensions`), enable **Developer
mode**, click **Load unpacked**, and choose the absolute path to
`dist\chromium`. Rebuilds replace that folder, so press **Reload** on the
extension card afterwards. The Chromium build has no add-on id (it is derived
from the folder path) and needs Chromium 116+. See [BROWSERS.md](BROWSERS.md)
for service-worker suspension and packaging details.

## Pair the extension

1. Open the control panel at <http://127.0.0.1:17373/>.
2. Go to **Settings → Pairing** and copy the token (or click
   **Pair Firefox extension**).
3. Open the Arbiter toolbar popup, paste the token into **Pairing token**, keep
   port `17373`, and click **Pair**.

The token lives in `%USERPROFILE%\.arbiter\config.json` (or the directory given
by `--data-dir` / `ARBITER_HOME`). Print it with:

```powershell
node src/index.js --print-token
```

## First run / acceptance

1. Open an AI chat page and enable Agent mode in the Arbiter HUD.
2. Ask it to run a harmless command in an `arbiter` fence, e.g.
   `{"command":"Write-Output \"arbiter-test\"","runtime":"powershell","cwd":"C:\\Users\\me","reason":"Acceptance check"}`.
3. Approve the card, confirm the real output streams back, then stop a running
   command (or use the global emergency stop) and confirm it dies.

The full manual checklist is in [docs/ACCEPTANCE.md](ACCEPTANCE.md); the
automated runner is `npm run test:acceptance`.

## Uninstall

```powershell
npm run uninstall:user
```

`uninstall.ps1` flags:

| Flag | Meaning |
| --- | --- |
| `-RemoveData` | Also delete the data directory (config, token, history, logs). Off by default |
| `-KeepData` | Deprecated synonym for the default: keep the data directory |
| `-SkipServiceStop` | Do not stop the running service |
| `-SkipStartupRemoval` | Do not remove the HKCU Run value |
| `-SkipShortcuts` | Do not remove Start Menu / Desktop shortcuts |
| `-SkipUninstallEntry` | Do not remove the Add/Remove Programs entry |
| `-InstallDir <path>` | Non-default install directory |
| `-DryRun` | Print every action, change nothing |

What is removed: the HKCU Run value, shortcuts, the uninstall registry entry,
and the install directory. The data directory is **kept** unless `-RemoveData`
is passed. Safety limits:

- The data directory is deleted only when `-RemoveData` is passed **and** it
  matches the `dataDir` recorded in `arbiter-install.json`, or the default
  `%USERPROFILE%\.arbiter` when no marker records a path. Anything else is left
  in place with a warning.
- The install directory is deleted only when it contains a valid
  `arbiter-install.json` marker and `src\index.js`, and is either under
  `%LOCALAPPDATA%\Programs` or was passed explicitly with `-InstallDir`.
  Otherwise it is left in place with a warning.

## Troubleshooting

**Port 17373 is already in use.** Check the listener:

```powershell
Get-NetTCPConnection -LocalPort 17373 -State Listen |
  Select-Object LocalAddress,LocalPort,OwningProcess
```

If it is another Arbiter instance, a second start exits cleanly after detecting
`/health`. Otherwise start on another port with `--port`, and set the same port
in the extension popup.

**Service is not running.** Check
`Invoke-RestMethod http://127.0.0.1:17373/health`; logs are in
`%USERPROFILE%\.arbiter\logs\arbiter.log`. Start it from the Start Menu
shortcut, `npm start`, or `node src\index.js --background`.

**Token mismatch.** Re-copy the token from **Settings → Pairing** or run
`node src/index.js --print-token`, then pair again. Tokens are never accepted in
a URL. If you changed the data directory, the token lives there.

**XPI was never built.** `/download/extension.xpi` returns 404 with
"Run: npm run build:xpi". Run that command, or load `extension/manifest.json`
as a temporary add-on.

**Firefox refuses the unsigned XPI.** Expected in release builds. Use the
temporary add-on from `about:debugging`, or use Firefox Developer Edition /
Nightly with `xpinstall.signatures.required=false` set in `about:config`.

**`node` is not on PATH.** Install Node.js 20+ LTS
(<https://nodejs.org/en/download> or `winget install OpenJS.NodeJS.LTS`), open a
new terminal, and confirm `node --version`. The installer stops if it cannot
find Node 20+.

**Firewall / connectivity.** Arbiter binds `127.0.0.1` only, so no firewall rule
is needed for normal use. A proxy, VPN, or security tool that intercepts
loopback traffic can break the panel and extension; allow loopback for `node`.

## Security notes

- The pairing token is full control of the execution bridge. Anyone with the
  token and local access can request commands. Keep it private; it is stored in
  `%USERPROFILE%\.arbiter\config.json`.
- Every command and file mutation requires explicit approval by default. The
  optional read-only auto-approval is off unless enabled in Settings.
- Critical-risk commands always need an explicit approval, even in Full access
  (set `blockCritical: true` to refuse them outright instead).
- Actions are recorded in the audit log at
  `%USERPROFILE%\.arbiter\audit.jsonl`, with secret patterns redacted by default.
  The service listens on loopback only and runs as your user, with no elevation.
