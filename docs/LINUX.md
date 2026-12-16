# Linux support

**Status: supported for the service, MCP, extension and control panel; desktop
helpers (clipboard, screenshot, notifications) are best-effort.**

Linux is exercised by GitHub Actions on `ubuntu-latest` (Node 20 and 22) and the
whole suite, including the end-to-end access-mode tests, runs against the real
`bash` runtime. Windows remains the reference implementation for desktop
integration; the command, file, approval and risk engines behave the same on
both platforms.

## Install

One command, no root needed (Node.js 20.11+ is the only prerequisite):

```bash
curl -fsSL https://raw.githubusercontent.com/Mossesmuwa/arbiter/main/install.sh | bash -s -- --startup
```

Or from a checkout: `git clone https://github.com/Mossesmuwa/arbiter.git && cd arbiter && ./scripts/install.sh --startup`.

The installer puts the app in `~/.local/share/arbiter`, writes an `arbiter`
launcher to `~/.local/bin`, builds the Firefox and Chromium extensions, and with
`--startup` registers a systemd `--user` unit (or an XDG autostart entry when
systemd is not running). Useful flags: `--dry-run`, `--no-start`, `--no-deps`,
`--prefix DIR`, `--bin-dir DIR`. It refuses to run as root unless you pass
`--allow-root`. Your data in `~/.arbiter` is never touched.

Day to day:

```bash
arbiter doctor      # check Node, shell, config, service, extension; says what to fix
arbiter update      # install the latest version
arbiter uninstall   # remove it (add --purge to delete ~/.arbiter too)
```

Build only the browser extension, on any OS, with no PowerShell:

```bash
npm run build:xpi          # Firefox  -> dist/arbiter-extension.xpi
npm run build:chromium     # Chromium -> dist/chromium/ and dist/arbiter-chromium.zip
```

## Supported

- Runtimes: `bash`, `node`, `python` (python3), and `pwsh` when installed.
  Commands are passed as argv (`bash -lc <script>`, `node -e`, `python -c`);
  long scripts go to a private temp file instead of a giant command line.
- Approval-gated execution and persistent sessions, with streamed stdout and
  stderr, cancellation, emergency stop, and exit codes.
- Each run gets its own process group (`detached: true`). On timeout or cancel
  Arbiter sends `SIGTERM` to the group, then `SIGKILL` after a 1.5 s grace
  period (`ESRCH`/`EPERM` are handled and never throw).
- POSIX paths, allowed-root checks, working-directory validation, UTF-8
  environment (`LANG`/`LC_ALL`), and `ARBITER_HOME` support. The default data
  directory is `~/.arbiter`.
- Machine inspection: OS name/version from `/etc/os-release`, memory/CPU/
  uptime from Node, processes from `/proc`, listening TCP ports from
  `/proc/net/tcp` and `/proc/net/tcp6`, and Git status through `git -C`.
- Startup: XDG autostart (`$XDG_CONFIG_HOME/autostart/arbiter.desktop`) or a
  systemd `--user` unit when the machine is booted with systemd. Enabling and
  disabling are idempotent and write atomically; an unsupported environment
  returns an explicit `{ supported: false, message }`.
- `bash` is the default runtime on Linux. The service announces it in
  `hello.ok` as `defaultRuntime`; the extension, control panel and MCP server
  use it automatically, so a plain command needs no explicit `runtime`.
- The extension's agent prompt is rendered per platform: Linux paths
  (`~/projects/app`), `bash` examples and the runtimes actually installed.
- Risk scoring understands POSIX: `rm -rf /`, `mkfs`, `dd of=/dev/…`, fork bombs,
  `curl | sh`, `systemctl`, `iptables`, user management and credential paths.
  Command and process substitution (`$(…)`, backticks, `<(…)`) is never treated
  as read-only, so it cannot sneak past Read-only access mode.

## Best-effort (depends on the session and installed tools)

- Clipboard: `wl-clipboard` (Wayland), then `xclip`, then `xsel`.
- Screenshot: `grim`, `gnome-screenshot`, `import` (ImageMagick), or `scrot`.
- Open: `xdg-open`; notifications: `notify-send`.
- If a tool is missing, these return `{ ok: false, supported: false, message }`
  instead of throwing.
- Port-to-PID mapping walks `/proc/<pid>/fd`; `pid` is `"unknown"` when the
  process is unreadable. Memory uses 4 KiB pages and can be inaccurate on arm64
  systems with 64 KiB pages.

## Not supported or not validated

- `cmd`, WSL, ConPTY, Windows toast notifications, `taskkill`, and
  `explorer.exe` paths do not exist on Linux; the adapter reports an explicit
  error instead of silently substituting.
- Desktop features (clipboard, screenshot, open, notifications) are untested on
  real desktops. Missing display servers or portal permissions surface as
  structured failures.
- Startup entries are only exercised on login; `systemd --user` additionally
  needs a running user manager (or lingering) to start the service.

## Headless notes

- Headless servers: bash/node/python execution, files, processes, ports, Git,
  and approval history work without a desktop session. Clipboard, screenshot,
  open, and notifications require a display server plus the tools above.
- CI runs the Linux adapter tests only on Linux; on other operating systems
  they are reported as skipped, not failed.
