# Access modes

Every action the AI asks for carries an **access mode**. The mode is chosen by
you in the browser extension's HUD (click the mode chip, or cycle it) and is
remembered per chat site. It applies to commands, terminals, file changes and
system actions alike.

| Mode | What happens | Use it when |
| --- | --- | --- |
| **Ask** (default) | Every action shows an approval card. You can approve once, approve for the session, or deny. | You want to see everything before it runs. |
| **Read-only** | Provably read-only, low-risk actions run immediately. Everything else is refused before it reaches an approval card. | You want the AI to look around (list, read, search, `git status`) without any chance of changing the machine. |
| **Full access** | Actions run immediately with no approval card. **Critical-risk actions are still blocked.** | You trust the task and want the AI to work at full speed. |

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
| Critical risk (`rm -rf /`, `mkfs`, `curl … \| sh`, fork bombs, …) | card, flagged critical | refused | **blocked** |

"Critical blocked in Full access" follows the `blockCritical` setting, which is
on by default. The emergency stop always wins over every mode.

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

MCP and the runner CLI do not send an access mode, so they always behave as
**Ask**.
