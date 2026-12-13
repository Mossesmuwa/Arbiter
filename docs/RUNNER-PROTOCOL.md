# Runner protocol

The runner is an additive, op-based protocol on the same loopback WebSocket
server (`ws://127.0.0.1:17373/runner`). It does not replace the extension
protocol on `/ws`; both are served by the same service and authenticated with
the same pairing token.

Everything below is explicit: every request has a ULID `request_id`, every
reply echoes it and carries a ULID `trace_id`, every failure is a stable
`code`, and every execution reports how it ended.

## Handshake

```json
{"op":"hello","request_id":"01J...","proto":"1.0","token":"<pairing token>",
 "client":{"name":"cli","kind":"cli"}}
```

Reply:

```json
{"op":"hello.ok","request_id":"01J...","proto":"1.0","runner":{
  "os":"windows/10.0.26100","arch":"amd64","shells":["powershell","cmd"],
  "pty":false,"stdin":true,"elevation":{"current":"medium","can_elevate":true},
  "limits":{"max_output_bytes":1048576,"max_timeout_ms":3600000},
  "features":["stream","spill","transfer","signals","snapshot","dry_run",
    "foreign_hosts","metrics","tracing","health"]}}
```

The runner accepts only protocol major `1`. Unknown majors get
`EPROTO` and the socket is closed with code 4002.

## Sessions

A session pins a shell process, its cwd, env, and loaded state.

- `session.create` `{shell,cwd,env,pty,cols,rows,session_id?}` → `{session}`
- `session.list` → `{sessions}`
- `session.get` `{session_id}` → `{session}`
- `session.detach` `{session_id}` → `{session}` (process keeps running)
- `session.resume` `{session_id}` → `{session}`
- `session.reset` `{session_id}` → `{session}` (restores baseline cwd/env)
- `session.snapshot` `{session_id}` → `{snapshot}` (restorable state blob)
- `session.restore` `{session_id,snapshot}` → `{session}`
- `session.kill` `{session_id,grace_ms}` → `{session,exit}`

Lifecycle states: `ready → busy → detached → resumed → closed`.

## Exec

```json
{"op":"exec","request_id":"01J...","session_id":"01J...","mode":"async",
 "argv":["nmap","-sV","10.0.0.5"],"script":null,"cwd":"/tmp",
 "timeout_ms":600000,"env":{"LANG":"C.UTF-8"},"stdin":"...",
 "idempotency_key":"scan-5","pty":false,"dry_run":false}
```

- `mode:"sync"` returns the full result in the reply.
- `mode:"async"` (default) returns `{exec_id,request_id}` immediately and
  streams frames until `exec.exit`.
- `mode:"script"` accepts `script` (inline body) or `path`, runs it as one unit.
- `argv` is preferred; `command` is accepted for shell one-liners.
- `cwd` defaults to the session cwd. `timeout_ms` is clamped to the handshake
  limits. `idempotency_key` dedupes retried requests for 15 minutes.
- `access:"read"` restricts the request to read-only/low-risk commands;
  `access:"full"` (default for the authenticated runner) allows anything the
  profile and `block_critical` policy permit.
- `dry_run` resolves and classifies the command, applies policy, and returns
  the decision without spawning.

Stream frames:

```json
{"op":"stream","request_id":"01J...","exec_id":"01J...","seq":7,
 "stream":"stdout","offset":10240,"encoding":"utf8","data":"...","bytes":812}
{"op":"exec.exit","request_id":"01J...","exec_id":"01J...","seq":8,
 "reason":"exited","exit_code":0,"signal":null,"bytes_stdout":812,"bytes_stderr":0,
 "duration_ms":91,"truncated":false,"spill_path":null}
```

`seq` is monotonic per exec. `reason` is one of `exited`, `signaled`,
`timeout`, `oom_killed`, `spawn_failed`, `denied`, `canceled`.

`exec.output` `{exec_id,offset,limit}` pages a finished or running exec's
captured output; `exec.wait` `{exec_id,timeout_ms}` blocks until exit and
`exec.list` lists recent execs.

### Linux

- Shells are discovered through `PATH` (`bash`, `sh`, `zsh`) rather than
  hard-coded prefixes, so `/usr/local/bin`, Homebrew, and Nix installs are
  honoured. `bash` is preferred, then `sh`.
- `bash` and `zsh` start as login shells (`-l`). `sh` is spawned without `-l`,
  because `dash` and `busybox sh` do not support it portably.
- `access:"read"` applies a POSIX read-only allowlist and fails closed on
  write-capable flags: `find -delete`/`-exec`, `sort`/`tree -o`, `date -s`,
  `hostname -F`, `git branch`/`git remote` mutations, and `--output` in
  general are denied even when the tool is otherwise read-only.
- A lone `cd`/`Set-Location` updates the reported session `cwd`. Compound
  moves (`cd /tmp && make`) are not guessed at, because either side may fail.

## stdin, signals, cancellation

```json
{"op":"stdin","exec_id":"...","data":"...","eof":false}
{"op":"signal","exec_id":"...","sig":"TERM","grace_ms":5000}
```

`signal` escalates: send the signal, wait `grace_ms`, then force-kill. Timeouts
use the same path. `sig` may be `TERM`, `INT`, `KILL` (Windows maps to
process termination; the reply carries `mapped`).

## Output fidelity

- UTF-8 is pinned both directions; locale defaults to `C.UTF-8` on non-Windows.
- Over the cap the runner spills to a file and returns
  `{truncated:true, spill_path, bytes_total, head}`; nothing is dropped
  silently.
- `read` `{path,offset,limit}` returns `{offset,next_offset,eof,encoding,data}`
  and is path-guarded.
- Binary output is `encoding:"base64"` with `binary:true`.

## Transfer

```json
{"op":"put","request_id":"...","path":"C:\\tmp\\file.bin","size":9142231,
 "sha256":"...","mode":420}
{"op":"get","request_id":"...","path":"C:\\tmp\\file.bin","offset":0,"limit":65536}
```

Chunk frames carry `{op:"transfer.chunk",transfer_id,offset,encoding,data}` and
end with `{op:"transfer.done",transfer_id,bytes,sha256}`. The receiver verifies
SHA-256 and atomically renames the partial file. `transfer.manifest` accepts
`{path,include,exclude}` for directory sync.

## Security and observability

- `audit.replay` pages the append-only, hash-chained runner audit log.
- `metrics.get` returns per-op latency, throughput, failure rates and health.
- `heartbeat` replies `{op:"heartbeat.ok",time}`.
- Output is provenance-marked (`provenance:"untrusted"`), secrets are redacted
  when `runner.redact` is on, and `runner.profile.allow/deny` can deny commands
  before approval.
- Privilege is reported in the handshake and per exec (`elevation`), never
  inferred.

## Tracing and health

One request is one trace. Every reply carries a ULID `trace_id` alongside
`request_id`:

```json
{"op":"heartbeat.ok","request_id":"01J...","trace_id":"01J...","time":"..."}
```

The runner keeps a bounded in-process ring buffer of trace records
(`span.start`, `span.end`, and `event`), each with a monotonic `seq`, the
`trace_id`/`span_id`, its `op` or `event` name, and a timestamp. Records are
sanitised before they enter the ring, so every record is safe to
`JSON.stringify`.

- `trace.list` `{since,limit,trace_id}` → `{op:"trace.list",events,
  next_since,dropped}` returns records oldest-first so a client can replay a
  trace from the beginning. `since` is exclusive and `next_since` is the last
  returned `seq` (or `since` when nothing matched), so polling is
  `{since: next_since}`. `dropped` is cumulative, not a per-page delta.
  `trace_id` filters to a single trace.
- `trace.clear` → `{op:"trace.clear",cleared:true}` empties the ring. `seq` is
  never reused, not even after a clear.
- `health.get` → `{op:"health.get",health}` where `health` is
  `{ok,reasons[],disk,processes,uptime_ms,memory,sessions,execs,running}`. It
  probes free disk space, process count, and runner RSS. `reasons` contains a
  stable string for each failed check: `low-disk`, `too-many-processes`,
  `high-memory`. When a probe cannot answer, the value is reported as
  unavailable (`count:null`, `method:"unavailable"`, an `error` on a volume)
  and is **not** treated as unhealthy: an unknown process count never makes
  `ok` false.

Both are advertised in `hello`/`capabilities` `features` as `tracing` and
`health`.

## Hosts

`hosts.list` returns configured `local`/`ssh`/`winrm`/`serial` entries.
`exec` may target `host` or `hosts` (fan-out selector), and each result is
keyed by host name; one host failing does not fail the others.

## Errors

```json
{"op":"error","request_id":"01J...","error":{"code":"EACCES",
 "message":"Path is outside the allowed roots","hint":"Add the root in Settings"}}
```

Codes: `EINVAL`, `ENOENT`, `EACCES`, `EDENIED`, `EUNSUPPORTED`, `ETIMEOUT`,
`ETOOBIG`, `ERANGE`, `ECONFLICT`, `ENOTFOUND`, `EHOST`, `EAUTH`, `EPROTO`,
`EINTERNAL`, `ECANCELED`.
