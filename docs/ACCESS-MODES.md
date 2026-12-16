# Access modes

Every action the AI asks for carries an **access mode**. The mode is chosen by
you in the browser extension's HUD (click the mode chip, or cycle it) and is
remembered per chat site. It applies to commands, terminals, file changes and
system actions alike.

| Mode | What happens | Use it when |
| --- | --- | --- |
| **Ask** (default) | Every action shows an approval card. You can approve once, approve for the session, or deny. | You want to see everything before it runs. |
| **Read-only** | Provably read-only, low-risk actions run immediately. Everything else is refused before it reaches an approval card. | You want the AI to look around (list, read, search, `git status`) without any chance of changing the machine. |
| **Full access** | Actions run immediately with no approval card. **Really dangerous (critical-risk) actions still stop, are flagged, notify you, and wait for your approval.** | You trust the task and want the AI to work at full speed. |

Anything that is not exactly `ask`, `read` or `full` (missing, misspelled,
wrong case aside) is treated as **Ask**. A client that forgets to send a mode
can never accidentally get more access.

## What each mode covers

| Action | Ask | Read-only | Full access |
| --- | --- | --- | --- |
| `exec` / `session.start` (commands, shells) | card | runs only if read-only | runs |
| `terminal.*` | card | runs only if read-only | runs |
| `fs.read`, `fs.list`, `fs.search` | no card needed | runs | runs |
| `fs.write`, `fs.patch`, mkdir, move, copy, delete | card | refused | runs |
| System actions (screenshot, clipboard read/write, open URL/path, terminate process) | card | refused | runs |
| Critical risk (`rm -rf /`, `mkfs`, `curl … \| sh`, fork bombs, …) | card, flagged critical | refused | **card, flagged critical** (never auto-approved) |

In Full access a critical action is never run automatically: it shows an
approval card marked **critical** with the reason "Full access still needs your
approval for this one", and you get a desktop notification. "Approve for this
session" and saved allow rules are ignored for critical actions, so every one
needs a fresh yes from you. Everything else in Full access just runs.

If you would rather refuse critical actions outright (no card at all), set
`"blockCritical": true` in `config.json`. The emergency stop always wins over
every mode.

## How "read-only" is decided

A command is read-only only if the risk engine can prove it: every pipeline
segment must be a known read-only tool, with no redirects, no write flags
(`find -delete`, `sort -o`, `git branch -d`, …) and no command or process
substitution (`$(…)`, backticks, `<(…)`, `>(…)`). When in doubt it fails
closed, so an unusual but harmless command may be refused in Read-only mode and
should be run in Ask mode instead.

## Where the mode is enforced

The service enforces the mode itself in `Engine.requestApproval()`. The
extension only chooses and sends it, so a compromised page cannot widen it:
the mode is part of the request, and the loopback service is the only place that
turns it into a decision.

## Default for clients that send no mode

MCP clients, the runner CLI and scripts do not send an access mode. They follow
the service's `defaultAccess` setting, which is **Ask** unless you change it:
set it in the control panel (Settings → Execution policy → *Default access for
MCP and scripts*) or put `"defaultAccess": "read"` / `"full"` in
`~/.arbiter/config.json`. A request that names a mode always uses that mode, and
an unrecognised mode is always Ask, so a typo can never widen access. Setting
the default to Full access means any paired client that sends no mode runs
without approval cards (critical actions still wait for your approval), so only do that on a
machine and with clients you trust.

## Command rules and protected paths

Answer a question once instead of forever. Both live in **Settings > Advanced >
Rules and protected paths**, or in `config.json` (`commandRules`,
`protectedPaths`). Only the control panel can change them; an AI client cannot.

**Command rules** match the command text, with `*` as a wildcard (whole-string
match, whitespace collapsed):

| Rule | Effect |
| --- | --- |
| `deny` `git push*` | Refused in every mode, including Full access. It also matches any single part of a chained command, so `ls && git push` is refused too. |
| `allow` `git status*` | Skips the approval card in Ask mode, but only for one plain command. `git status; echo x`, pipes, redirects and `$(...)` still ask. |

An allow rule never overrides Read-only mode, a critical command or a protected
path. Deny wins over allow.

**Protected paths** (default: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`,
`~/.config/gcloud`, `~/.arbiter`, `~/.netrc`, `~/.git-credentials`) always need
your approval when a command or a file action touches them, even in Full
access, and are refused in Read-only mode. Everything inside a protected folder
counts. For commands this is a best-effort text match (`~/.ssh`, `$HOME/.ssh`
and the absolute path are recognised; `cd ~ && cat .ssh/id_rsa` is not), so
treat it as a safety net, not a sandbox. File tools check exact resolved paths.
