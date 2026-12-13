# Linux support

**Status: experimental; CI-tested, not yet validated on real desktops.**

Linux is exercised by GitHub Actions on `ubuntu-latest` (Node 20 and 22); the
matrix was green at commit `bf71574` on 2026-12-13. Locally the adapter tests
skip on non-Linux hosts. Windows remains the reference implementation. Treat
Linux as suitable for headless/protocol use until someone validates it on real
GNOME, KDE, and Wayland desktops.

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
- MCP and WebSocket callers can run Linux commands by passing
  `runtime: "bash"` explicitly.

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
- The Firefox extension and control panel still default their runtime pickers
  to PowerShell and do not list `bash`. Linux use is currently through MCP or
  the WebSocket protocol with an explicit shell runtime.
- Startup entries are only exercised on login; `systemd --user` additionally
  needs a running user manager (or lingering) to start the service.

## Headless notes

- Headless servers: bash/node/python execution, files, processes, ports, Git,
  and approval history work without a desktop session. Clipboard, screenshot,
  open, and notifications require a display server plus the tools above.
- CI runs the Linux adapter tests only on Linux; on other operating systems
  they are reported as skipped, not failed.
