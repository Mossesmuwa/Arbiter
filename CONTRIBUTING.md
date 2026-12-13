# Contributing to Arbiter

Thanks for helping. Arbiter is a small, security-sensitive codebase; the best contributions are focused, tested, and explicit about tradeoffs.

By participating, you agree to be respectful and constructive. There is no separate code of conduct document yet; the expectation is ordinary professional courtesy.

## Setup

Requirements:

- Windows 10/11 for the full integration/acceptance suite.
- Node.js 20.11 or newer.
- PowerShell 5.1 (built in). Optional: `pwsh`, Python, Git.
- Firefox 115+ for extension work.

```powershell
git clone <repository-url>
cd arbiter
npm install
npm start
```

Open <http://127.0.0.1:17373/>. The service logs the data directory and pairing token. Use `ARBITER_HOME` to keep test data out of your real profile:

```powershell
$env:ARBITER_HOME = "$env:TEMP\arbiter-dev"
node src/index.js
```

There is no TypeScript build, no bundler, and no transpile step. Edit the source and restart. The only runtime dependency is `ws`; do not add dependencies casually — discuss the need in an issue or PR first.

## Repository map

| Path | What lives there |
| --- | --- |
| `src/index.js` | CLI, service lifecycle, composition root |
| `src/config.js` | Defaults, token, roots, limits, persistence |
| `src/server/` | HTTP and WebSocket transports |
| `src/engine/` | Execution, approvals, risk, sessions, files, system, audit |
| `src/platform/` | OS adapter contract and Windows implementation |
| `src/mcp/` | stdio MCP bridge |
| `public/` | Control panel, static and dependency-free |
| `extension/` | Firefox MV3 add-on |
| `tests/` | Unit, integration, acceptance harness |
| `scripts/` | Install, uninstall, build, launch helpers |
| `installer/` | Inno Setup script and packaging assets |
| `desktop/` | Tauri scaffold (not built in 0.1) |
| `docs/` | Protocol, architecture, security, acceptance, quick start |

## Style

- **Plain ESM.** `import`/`export`, `node:` built-ins, top-level `await` where appropriate. No CommonJS in `src/`.
- **No TypeScript, no build step.** JSDoc is welcome for contracts and non-obvious shapes.
- **Node code:** 2-space indentation, single quotes, semicolons, trailing commas in multiline literals. Follow the surrounding file.
- **Extension code:** classic content scripts (no modules), double quotes in `content/`, `"use strict"` at the top of IIFEs, no external libraries.
- **Control panel:** static HTML/CSS/JS, no framework, no inline scripts (the CSP forbids them). Keep it keyboard-accessible and screen-reader-friendly.
- **Naming:** `camelCase` for values/functions, `PascalCase` for classes, `SCREAMING_SNAKE_CASE` for module constants.
- **Errors:** fail closed. A denied or invalid action must not spawn a process or touch disk. Include a stable `code` where the UI needs to branch.
- **Comments:** explain *why* a limit or guard exists, not what the next line does.

Keep diffs focused. Do not reformat unrelated files. Do not commit `dist/`, `node_modules/`, `tests/tmp/`, `%USERPROFILE%\.arbiter` data, tokens, audit logs, or screenshots containing secrets.

## Tests

Run the full suite from the repository root:

```powershell
npm test
npm run test:acceptance
```

- `npm test` runs `tests/unit.test.js` and `tests/integration.test.js` with Node's built-in `node:test` runner (`node --test`); there is no separate test framework.
- The integration test launches a real service with a temp data directory and a free port, then drives the real WebSocket protocol against PowerShell, Node, Python (if installed), file writes, path guards, and MCP.
- `npm run test:acceptance` runs the same end-to-end flow as a standalone PASS/FAIL script.
- Unit tests cover risk classification, path containment, approval timeouts, config persistence, and file mutations.
- Tests must clean up their temp directories and child processes. Do not leave a service listening after a test run.

Add a test for every behavior change, especially:

- a new risk pattern or a change to read-only classification;
- a new path-guard edge case;
- a new approval policy or scope;
- a new protocol message or field;
- a new MCP tool;
- a fix for a bug that could cause an unapproved execution.

The manual release checklist is [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md). UI and chat-site changes usually need a manual check as well.

## Adding a platform adapter

Arbiter 0.1 ships only the Windows adapter. The seam is `src/platform/adapter.js`; `src/platform/factory.js` selects an implementation.

1. Create `src/platform/<platform>.js` and extend `PlatformAdapter`.
2. Implement the contract:

   ```js
   import { PlatformAdapter } from './adapter.js';

   export class ExampleAdapter extends PlatformAdapter {
     get id() { return 'example'; }
     get name() { return 'Example OS'; }
     get capabilities() { return ['files', 'mcp', 'notifications', 'startup', 'cmd']; }

     async init() {
       // detect available runtimes; populate this.tools
       return this;
     }

     buildSpawn(runtime, command, { cwd }) {
       // return { file, args, cleanup? }
     }

     buildPersistent(runtime, { cwd }) {
       // return { file, args }
     }

     spawnOptions(cwd, { stdin = false } = {}) {
       // return child_process.spawn options; scrub ARBITER_TOKEN/ARBITER_HOME
     }

     killTree(pid, child) {
       // best effort; never throw
     }

     async notify(notification) { /* best effort */ }
     async openPath(target) { /* reveal in file manager */ }
     async getSystemInfo() { /* plain object */ }
     async getStartup() { /* { enabled, command } */ }
     async setStartup(enabled) { /* { enabled, command } */ }
     async dispose() {}
   }
   ```

3. Register it in `factory.js` for the platform check.
4. Advertise only runtimes that actually work. The engine rejects anything not in `capabilities`.
5. Keep `killTree` reliable: timeouts, cancellation, emergency stop, and shutdown all depend on it.
6. Do not request elevation. Arbiter runs as the user.
7. Add tests or a documented manual test matrix. Windows remains the release gate for 0.1.

The engine, server, MCP bridge, and control panel should not need platform-specific branches. If they do, the seam is incomplete.

## Adding an AI site adapter

Site adapters live in `extension/content/adapters.js`. They are intentionally heuristic because chat sites change their DOM often.

1. Add a `makeAdapter` entry with conservative selectors:

   ```js
   makeAdapter({
     id: "example-chat",
     name: "Example Chat",
     composerSelectors: [
       "form textarea",
       "[contenteditable='true'][role='textbox']",
     ],
     sendSelectors: [
       "form button[type='submit']",
       "button[aria-label*='send' i]",
     ],
     containerSelectors: ["main", "[role='main']"],
   })
   ```

2. Add a hostname branch in `detect()`:

   ```js
   if (host === "example.com" || host.endsWith(".example.com")) return adapters[N];
   ```

3. Keep the generic adapter as the fallback. Do not rely on private, generated class names or unstable `data-testid` values as the only path.
4. Verify these behaviors manually:
   - finding the composer and send button;
   - detecting a streaming reply (or safely waiting);
   - reading an assistant message containing an `arbiter` block;
   - injecting the agent prompt and sending it;
   - rendering the HUD and result card without breaking the page;
   - sending the result follow-up.
5. Avoid broad selectors that target Arbiter's own UI. `inArbiterUI()` exists for this; keep using it.
6. Do not execute plain code fences. Only `arbiter` fences are allowed. Preserve the 5-command cap and the baseline scan.
7. Update [README](README.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) if you add a first-class site. Generic coverage does not need a README change.

## Adding an MCP tool

The MCP bridge is a client of the local service and must never execute commands itself. That property is what keeps approvals, audit, emergency stop, and history consistent.

1. Add a schema object to the `TOOLS` array in `src/mcp/mcp-server.js`:

   ```js
   {
     name: 'example_tool',
     description: 'What it does. Mention that it requires approval if it does.',
     inputSchema: {
       type: 'object',
       properties: { path: { type: 'string' } },
       required: ['path'],
     },
   }
   ```

2. Add a `case` in `callTool()`:

   ```js
   case 'example_tool': {
     if (!args.path) throw new Error('path is required');
     const result = await client.fs({ type: 'fs.stat', path: args.path });
     return textResult(`Type: ${result.type}\nSize: ${result.size}`);
   }
   ```

3. Use the existing service messages:
   - commands: `client.exec({ runtime, command, cwd, timeoutMs, reason })`;
   - files: `client.fs({ type: 'fs.*', ... })`;
   - terminals: `client.sessionStart`, `session.write`, `session.output`, `session.stop`;
   - machine actions: `system.*` / `process.kill` via `client.fs`.

4. Mutating or sensitive tools will block on approval by design. Do not add a bypass. The bridge waits up to `ARBITER_MCP_APPROVAL_WAIT_MS` (default 120 s), then returns `approval_required`.
5. Format results for a model: include the real exit code, stdout/stderr, and any truncation. Never invent output.
6. Add the tool to [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) if it creates a new capability group, and to [README](README.md) if it changes the user-facing feature list.
7. Test with a real MCP client: `initialize`, `tools/list`, `tools/call`, approval, denial, and no-UI timeout.

If a capability needs a new WebSocket message, add it to `src/server/ws.js`, document it in `docs/PROTOCOL.md` (the protocol source of truth), and cover both success and error paths. Keep the envelope shape (`type`, `ts`, request/op ids) consistent.

## Security-sensitive changes

Treat these as security changes and explain the threat model in the PR:

- token generation, comparison, storage, pairing, or origin checks;
- approval policy, session scope, auto-approval, or critical-risk classification;
- path canonicalization, containment, symlink handling, or mutation re-checks;
- process spawning, environment scrubbing, kill-tree behavior, or timeouts;
- audit fields, redaction, or log contents;
- MCP approval behavior or emergency-stop handling;
- anything that could execute before approval or outside the allowed roots.

Rules:

- Never log the pairing token or a bearer value.
- Never add an execution path that bypasses `ExecutionEngine` / `FileService` approvals.
- Fail closed on errors. Unknown commands, unknown runtimes, and unknown statuses must not be treated as safe.
- Keep the service loopback-only. Do not add a configurable public bind address.
- Do not add telemetry, analytics, or cloud calls without an explicit design discussion.
- Redact persisted secrets; do not silently redact the live command the user is approving.

Report vulnerabilities privately, not in a public issue. See [docs/SECURITY.md](docs/SECURITY.md#reporting-a-vulnerability).

## Pull request checklist

- [ ] The change is focused and described in the PR (problem, approach, tradeoffs).
- [ ] `npm test` passes on Windows.
- [ ] `npm run test:acceptance` passes, or the PR explains why it is not applicable.
- [ ] New behavior has tests, or a manual test plan with exact steps.
- [ ] Security-sensitive changes explain the threat model and fail closed.
- [ ] No token, secret, personal path, audit entry, or screenshot with secrets is committed.
- [ ] No `dist/`, `node_modules/`, `tests/tmp/`, or generated payload is committed.
- [ ] Docs are updated when behavior, protocol, MCP tools, adapters, or limits change.
- [ ] `CHANGELOG.md` has an entry for user-visible changes.
- [ ] UI changes are keyboard-accessible and do not break the CSP.
- [ ] Extension changes preserve the 5-command cap, tagged-block-only execution, and baseline scan.
- [ ] Platform changes do not require edits in the engine or server.

## Documentation contributions

Docs are part of the product. Keep claims verifiable:

- Do not invent benchmarks, coverage numbers, user counts, or screenshots.
- Say “scaffolded, not built” for the Tauri shell.
- Distinguish Windows-only 0.1 behavior from roadmap ideas.
- Use fenced code blocks for commands and JSON, tables for limits, and cross-links between docs.
- Keep security claims precise: Arbiter is an approval broker, not a sandbox.

Thank you for helping make local AI execution a little less reckless.
