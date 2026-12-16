# Linux notes: the runner

Linux is a first-class platform, exercised by CI (`ubuntu-latest`, Node 20/22).
The desktop helpers (clipboard, screenshot, notifications) depend on your
session and have not been validated on every desktop. See [LINUX.md](LINUX.md)
for installing and the platform adapter; this page is a technical reference for
the runner (`src/runner/*`).

Everything below describes what the code does today, including the gaps.

## Shells

`availableShells()` (`src/runner/session.js`) probes `PATH` with
`findExecutable()` and returns the subset of `bash`, `sh`, `zsh` that exists, in
that order. `defaultShell()` picks `bash` when present, otherwise the first hit,
otherwise the literal string `sh`.

- `session.create` accepts only `bash`, `sh`, `zsh` on POSIX. `dash` and `ash`
  are rejected with `EUNSUPPORTED` even though `/bin/sh` is often dash; ask for
  `sh` instead.
- Spawn specs: `bash -l`, `zsh -l`, and **`sh` with no arguments**. `-l` is not
  portable on dash/busybox, so `sh` is a plain non-interactive shell reading
  commands from stdin. No preamble is written for POSIX shells.
- Sessions inherit the service environment minus `ARBITER_TOKEN` and
  `ARBITER_HOME`. If `LANG` is unset, `LANG`/`LC_ALL` default to `C.UTF-8`.
- `argv` is quoted per shell (`'…'` with `'\''` escaping) and joined; `command`
  is written through verbatim.

## Read mode

`src/runner/policy.js` implements two modes, `read` and `full`. In `read`, a
request is allowed only when the shared risk engine says
`readOnly && level === "low"`. `runner.profile.deny` always wins, then
`runner.profile.allow` (substring or `/regex/`). Any interaction the classifier
cannot prove read-only fails closed.

POSIX commands the classifier can call read-only (`src/engine/risk.js`):
`ls`, `cat`, `grep`/`egrep`/`fgrep`, `wc`, `stat`, `file`, `du`, `df`, `tree`,
`cut`, `uniq`, `comm`, `diff`, `cmp`, `realpath`, `readlink`, `basename`,
`dirname`, `seq`, `uname`, `id`, `groups`, `ps`, `free`, `uptime`, `lsblk`,
`lsof`, `ss`, `dig`, `host`, `getent`, `jq`, the hash/`base64`/`od`/`strings`
inspection tools, `column`, `cal`, `date`, plus `git status|diff|log|show|blame|
rev-parse|describe|ls-files|ls-tree`, `git branch`/`git remote` in listing form
only, and `git config --get`. Pipelines are split on `;`, `&&`, `||`, `|` and
newlines; **every** segment must be read-only.

Fail-closed guards for otherwise read-only tools (`hasWriteFlags()` and
`isReadOnlySegment()`):

| Pattern | Result |
| --- | --- |
| any `>` in a segment (redirect) | not read-only |
| leading `&`, or `$(…)`, backticks, `<(…)`, `>(…)` anywhere | not read-only |
| `uniq IN OUT` (two operands), `git --ext-diff`/`-O`, `file -C` | not read-only |
| `--output` anywhere | not read-only |
| `find -delete`, `-exec`, `-execdir`, `-ok`, `-okdir`, `-fprint`, `-fprintf`, `-fls` | not read-only |
| `sort -o`, `tree -o` | not read-only |
| `date -s`, `--set` | not read-only |
| `hostname -b`, `-F`, `--file` | not read-only |
| `git branch -d/-D/-m/…`, `git remote add/…` | not in the read-only set |

**Gap:** `exec` carries an `access` field, but `ExecManager` neither persists
nor enforces it. `policy.decide()` is called from the dry-run path with the exec
mode (`sync`/`async`), never with `read`. Treat `access:"read"` and read-mode
allowlisting as classification/advisory today, not as an execution boundary.

## Sessions

A session is one long-lived shell process; commands are written to its stdin and
closed with a unique `__ARBITER_EXIT_<id>__:` marker line so the exit code is
recovered without spawning per command. One command runs at a time (`ECONFLICT`
while busy).

- **cwd/env are persistent.** An exec `cwd` emits `cd -- '<dir>'`; `env` patches
  are exported into the shell. `snapshot()` returns `{cwd, env, shell,
  created_at, state}`; `restore()` re-applies cwd plus only the variables that
  differ; `reset()` returns to the baseline captured at creation. Shell-local
  state (functions, variables set by the command itself) is not captured.
- **A lone `cd` updates the reported cwd** after a zero exit, but only when the
  command is a single navigation with no `; & | newline`, `$`, `%` or backtick.
  `cd a && b` is deliberately not guessed; read `pwd` back if you need certainty.
- **stdin:** an exec `stdin` string (≤ 64 KiB) is written to a `0600` temp file
  and redirected into the command, so it is not interactive. `session.write`
  streams raw bytes to the shell's stdin and `eof:true` closes it permanently.
- **Signals:** `TERM`/`INT` is sent to the shell, then after `runner.signalGraceMs`
  (default 5000 ms, clamped 250–60000) it force-kills, and the exec is finished
  as `signaled`/`timeout` shortly after. On Linux this targets the shell
  process only: runner sessions are **not** spawned in their own process group,
  so grandchildren of a killed shell can survive. (The engine adapter documents
  process-group signalling; the runner does not do that.)
- Session working dirs live under `<dataDir>/sessions/<id>` (mode `0700`) and are
  removed on close unless `keepArtifacts` is set. At most `runner.maxSessions`
  (default 8) are active.

## PTY

`node-pty` is **optional** and not a dependency. It is imported dynamically the
first time a session asks for `pty:true`. Without it, `session.create` with
`pty:true` throws `EUNSUPPORTED` ("PTY support is not available; node-pty is not
installed") and is never silently downgraded to a pipe session. `runner.pty` is
`auto` (default), `on`, or `off`.

The `pty` flag in the `hello.ok` runner block is the cached probe result. It is
`false` until a PTY session has been created successfully in this process, so a
host that has `node-pty` can still report `pty:false` before the first request.
With a PTY the session sees terminal echo and CR/LF translation; the sentinel
match strips a trailing `\r`.

## Transfers and on-disk paths

Path origins come from `src/config.js`; the data directory is `ARBITER_HOME` or
`~/.arbiter` (created `0700`). `XDG_DATA_HOME`/`XDG_CONFIG_HOME` are **not**
consulted for it (only the Linux adapter's autostart path uses
`XDG_CONFIG_HOME`).

| Purpose | Path |
| --- | --- |
| service config + pairing token | `<dataDir>/config.json` (`0600`) |
| runner audit chain | `<dataDir>/runner-audit.jsonl` |
| exec spill | `<dataDir>/spill/<exec_id>.out` (`0600`) |
| session work dirs | `<dataDir>/sessions/<session_id>` |
| transfer staging | `<dataDir>/tmp/transfer-<id>.part` |

Allowed roots (`allowedRoots`, default `$HOME`) still constrain every transfer:
paths are expanded, canonicalised (`realpath`), and checked with
`assertInsideRoots()` both before writing and again immediately before the
rename; an empty root list is `EACCES`. `put` stages to a `.part` file, verifies
SHA-256 when the caller supplies one, applies `chmod(mode & 0o777)` when a mode
is supplied (honoured on POSIX), then renames. On POSIX the rename atomically
replaces an existing file; the explicit rm-before-rename branch is Windows-only
(a retry also exists for `EEXIST`/`EPERM`/`EACCES`).

## Privilege and sandbox

`detectPrivilege()` uses `id -u` and a non-interactive `sudo -n true`, cached for
30 s:

- root → `current:"high"`, `admin:true`, `can_elevate:false`;
- non-root with passwordless sudo → `medium`, `admin:true`, `can_elevate:true`;
- non-root without it → `medium`, `admin:false`, `can_elevate:false` (an
  interactive sudo password is never attempted).

This is **reporting only**. Execs run as the service user; there is no implicit
`sudo`, no UAC equivalent, and the reply's `elevation` block is the entire
mechanism.

Sandbox enforcement is not claimed on Linux. `describeSandbox()` reports
`cgroup-v2` as `available` only when `/sys/fs/cgroup/cgroup.controllers` is
writable, notes that applying limits needs a delegated cgroup (never arranged),
and always returns `enforced: []`. `applySandbox()` always reports
`applied:false` (`delegation-required` on Linux, `unsupported` on Windows) and is
not wired into session spawn. Windows job objects are not implemented
("Requires a native job-object helper; not bundled"). Do not use the sandbox
setting as an isolation boundary; use allowed roots and the profile.

## Running it

There is no `--foreground` flag; foreground is the default (`--background` only
suppresses the console UI, it does not daemonise).

```sh
node src/index.js --port 17373            # foreground
node src/index.js --background --port 17373
node src/index.js --print-token           # token from <dataDir>/config.json
node scripts/arbiter-runner.js hello      # reads the token from config
```

The CLI accepts `--port`, `--token` (`ARBITER_TOKEN`) and `--json`. The HTTP
health probe is `GET /health` (unauthenticated JSON with `name:"arbiter"`);
there is no `/api/health`. The runner WebSocket is `ws://127.0.0.1:<port>/runner`.

`scripts/linux-smoke.sh` runs the whole path in one command. If the port already
answers `/health` it reuses that service and never stops it; otherwise it starts
the service, waits, runs `hello` and a `printf` exec, and stops only the process
it started.

## Known limits

- **No packaged Linux installer.** `npm run install:user`, `build:installer` and
  the `.ps1` scripts are Windows/PowerShell only. From source, run Node directly.
- **Autostart is not installed by a package.** The control panel's Startup
  toggle can write a `systemd --user` unit or `~/.config/autostart/arbiter.desktop`
  through the Linux adapter; CI covers the adapter, not login on a real desktop.
- **GUI automation is out of scope.** The runner executes commands; clipboard,
  screenshot, open and notifications are adapter best-effort features outside
  the runner protocol.
- **CI-only validation.** The matrix is green on `ubuntu-latest`; locally the
  Linux adapter tests skip on non-Linux hosts.
- Script mode (`mode:"script"`/`path`) always invokes `bash <file>` on POSIX,
  even in an `sh` session, so it needs `bash` installed.
- No PTY without `node-pty`; no sandbox limits are applied; signalling is not
  process-group wide; `access:"read"` is not enforced at exec time (see above).
