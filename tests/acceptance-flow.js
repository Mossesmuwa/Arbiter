import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpClient, TestClient, startService } from './harness.js';

const IS_WIN = process.platform === 'win32';
const SHELL_RUNTIME = IS_WIN ? 'powershell' : 'bash';
const SHELL_LABEL = IS_WIN ? 'PowerShell' : 'Bash';
const MARKER_PREFIX = IS_WIN ? 'arbiter-ps' : 'arbiter-bash';

// Small helpers keep the Windows assertions byte-for-byte identical while
// giving Linux a real bash path through the same approval and execution flow.
function shellCommand(windows, linux) {
  return IS_WIN ? windows : linux;
}

function request(overrides = {}) {
  return {
    requestId: randomUUID(),
    runtime: SHELL_RUNTIME,
    timeoutMs: 30_000,
    reason: 'Arbiter acceptance test',
    ...overrides,
  };
}

async function executeWithApproval(client, req, { decision = 'approve', scope = 'once' } = {}) {
  const from = client.messages.length;
  client.send({ type: 'exec.request', ...req });
  const queued = await client.waitFor(
    (m) => m.type === 'exec.queued' && m.requestId === req.requestId,
    { from, label: 'exec.queued' },
  );
  const approval = await client.waitFor(
    (m) => m.type === 'approval.request' && m.requestId === req.requestId,
    { from, label: 'approval.request' },
  );
  client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision, scope });
  const terminal = await client.waitFor(
    (m) => ['exec.exit', 'exec.denied', 'exec.error'].includes(m.type) && m.requestId === req.requestId,
    { from, label: 'execution result', timeoutMs: 45_000 },
  );
  const output = client.messages
    .slice(from)
    .filter((m) => m.type === 'exec.output' && m.requestId === req.requestId)
    .map((m) => m.data)
    .join('');
  return { queued, approval, terminal, output, from };
}

async function startSessionWithApproval(client, input, { decision = 'approve' } = {}) {
  const requestId = input.requestId || randomUUID();
  const from = client.messages.length;
  client.send({ type: 'session.start', ...input, requestId });
  const queued = await client.waitFor(
    (m) => m.type === 'session.queued' && m.requestId === requestId,
    { from, label: 'session.queued' },
  );
  const approval = await client.waitFor(
    (m) => m.type === 'approval.request' && m.requestId === requestId,
    { from, label: 'session approval' },
  );
  client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision });
  if (decision !== 'approve') {
    const denied = await client.waitFor(
      (m) => m.type === 'session.denied' && m.requestId === requestId,
      { from, label: 'session denied' },
    );
    return { requestId, queued, approval, denied, from };
  }
  const started = await client.waitFor(
    (m) => m.type === 'session.started' && m.requestId === requestId,
    { from, label: 'session.started', timeoutMs: 20_000 },
  );
  return { requestId, queued, approval, started, from };
}

function sessionOutput(client, sessionId, from = 0) {
  return client.messages
    .slice(from)
    .filter((m) => m.type === 'session.output' && m.sessionId === sessionId)
    .map((m) => m.data)
    .join('');
}

async function waitForOutput(client, sessionId, needle, from, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (sessionOutput(client, sessionId, from).includes(needle)) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`${label}: output did not contain ${JSON.stringify(needle)}`);
}

export async function runAcceptance({ log = console.log } = {}) {
  const service = await startService({ name: 'acceptance' });
  const client = new TestClient(service.url, service.token);
  const results = [];
  let failed = false;

  const step = async (name, fn) => {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
      log(`PASS  ${name} (${Date.now() - started}ms)`);
    } catch (error) {
      results.push({ name, ok: false, ms: Date.now() - started, error });
      log(`FAIL  ${name}: ${error.message}`);
      failed = true;
      throw error;
    }
  };

  try {
    await step('WebSocket handshake and capability discovery', async () => {
      const hello = await client.connect('extension', 'Firefox acceptance harness');
      if (IS_WIN) {
        assert.ok(hello.capabilities.includes('powershell'), 'PowerShell capability is missing');
      } else {
        assert.ok(hello.capabilities.includes('bash'), 'Bash capability is missing');
      }
      assert.ok(hello.capabilities.includes('node'), 'Node capability is missing');
      assert.equal(hello.emergency.engaged, false);
      log(`      service ${hello.server.name} ${hello.server.version} on ${hello.server.platform}, ${SHELL_LABEL} ${hello.server.powershell || 'detected'}`);
    });

    const marker = Date.now().toString(36);

    await step(`Real ${SHELL_LABEL} command requires approval and streams real output`, async () => {
      const req = request({
        command: shellCommand(`Write-Output "${MARKER_PREFIX}-${marker}"`, `echo '${MARKER_PREFIX}-${marker}'`),
      });
      const result = await executeWithApproval(client, req);
      assert.equal(result.terminal.type, 'exec.exit');
      assert.equal(result.terminal.code, 0, `${SHELL_LABEL} exited ${result.terminal.code}`);
      assert.ok(result.output.includes(`${MARKER_PREFIX}-${marker}`), 'stdout was not streamed');
      assert.equal(result.approval.risk.level, 'low');
      assert.equal(result.approval.kind, 'exec');
    });

    await step('Deny prevents execution and produces no output', async () => {
      const req = request({
        command: shellCommand(`Write-Output "should-not-run-${marker}"`, `echo "should-not-run-${marker}"`),
      });
      const result = await executeWithApproval(client, req, { decision: 'deny' });
      assert.equal(result.terminal.type, 'exec.denied');
      assert.equal(result.terminal.reason, 'denied-by-user');
      assert.ok(!result.output.includes(`should-not-run-${marker}`));
      assert.ok(!client.messages.some((m) => m.type === 'exec.started' && m.requestId === req.requestId));
    });

    await step('Cancel stops a running process tree', async () => {
      const req = request({ command: shellCommand('Start-Sleep -Seconds 30', 'sleep 30'), timeoutMs: 60_000 });
      const from = client.messages.length;
      client.send({ type: 'exec.request', ...req });
      await client.waitFor((m) => m.type === 'exec.queued' && m.requestId === req.requestId, { from, label: 'queued' });
      const approval = await client.waitFor((m) => m.type === 'approval.request' && m.requestId === req.requestId, { from, label: 'approval' });
      client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'approve' });
      await client.waitFor((m) => m.type === 'exec.started' && m.requestId === req.requestId, { from, label: 'started' });
      client.send({ type: 'exec.cancel', requestId: req.requestId });
      const exit = await client.waitFor(
        (m) => m.type === 'exec.exit' && m.requestId === req.requestId,
        { from, label: 'cancelled exit', timeoutMs: 20_000 },
      );
      assert.equal(exit.cancelled, true);
    });

    await step('Global emergency stop kills work, blocks new work, and resets', async () => {
      const req = request({ command: shellCommand('Start-Sleep -Seconds 30', 'sleep 30'), timeoutMs: 60_000 });
      const from = client.messages.length;
      client.send({ type: 'exec.request', ...req });
      await client.waitFor((m) => m.type === 'exec.queued' && m.requestId === req.requestId, { from, label: 'queued' });
      const approval = await client.waitFor((m) => m.type === 'approval.request' && m.requestId === req.requestId, { from, label: 'approval' });
      client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'approve' });
      await client.waitFor((m) => m.type === 'exec.started' && m.requestId === req.requestId, { from, label: 'started' });

      const stopFrom = client.messages.length;
      client.send({ type: 'emergency.stop', engage: true, reason: 'Acceptance test' });
      const state = await client.waitFor(
        (m) => m.type === 'emergency.state' && m.engaged === true,
        { from: stopFrom, label: 'emergency engaged' },
      );
      assert.equal(state.engaged, true);
      const exit = await client.waitFor(
        (m) => m.type === 'exec.exit' && m.requestId === req.requestId,
        { from: stopFrom, label: 'emergency exit', timeoutMs: 20_000 },
      );
      assert.equal(exit.cancelled, true);

      const blockedId = randomUUID();
      const blockFrom = client.messages.length;
      client.send({ type: 'exec.request', requestId: blockedId, runtime: SHELL_RUNTIME, command: shellCommand('Write-Output "blocked"', 'echo "blocked"') });
      const blocked = await client.waitFor(
        (m) => m.type === 'exec.denied' && m.requestId === blockedId,
        { from: blockFrom, label: 'blocked while emergency engaged' },
      );
      assert.equal(blocked.reason, 'emergency-stop');

      const resetFrom = client.messages.length;
      client.send({ type: 'emergency.stop', engage: false, reason: 'Acceptance reset' });
      const reset = await client.waitFor(
        (m) => m.type === 'emergency.state' && m.engaged === false,
        { from: resetFrom, label: 'emergency reset' },
      );
      assert.equal(reset.engaged, false);
    });

    await step('Execution recovers after emergency reset', async () => {
      const req = request({ command: shellCommand(`Write-Output "after-reset-${marker}"`, `echo "after-reset-${marker}"`) });
      const result = await executeWithApproval(client, req);
      assert.equal(result.terminal.code, 0);
      assert.ok(result.output.includes(`after-reset-${marker}`));
    });

    await step('Node.js runtime executes real code', async () => {
      const req = request({ runtime: 'node', command: `console.log("node-ok-${marker}")` });
      const result = await executeWithApproval(client, req);
      assert.equal(result.terminal.code, 0);
      assert.ok(result.output.includes(`node-ok-${marker}`));
    });

    if (client.hello.capabilities.includes('python')) {
      await step('Python runtime executes real code', async () => {
        const req = request({ runtime: 'python', command: `print("python-ok-${marker}")` });
        const result = await executeWithApproval(client, req);
        assert.equal(result.terminal.code, 0);
        assert.ok(result.output.includes(`python-ok-${marker}`));
      });
    } else {
      log('SKIP  Python runtime (not installed)');
    }

    await step('Session approval remembers the exact command', async () => {
      const command = shellCommand(`Write-Output "session-${marker}"`, `echo "session-${marker}"`);
      const first = await executeWithApproval(client, request({ command }), { scope: 'session' });
      assert.equal(first.terminal.code, 0);

      const second = request({ command });
      const from = client.messages.length;
      client.send({ type: 'exec.request', ...second });
      const queued = await client.waitFor(
        (m) => m.type === 'exec.queued' && m.requestId === second.requestId,
        { from, label: 'session auto-approval' },
      );
      assert.equal(queued.status, 'approved');
      const exit = await client.waitFor(
        (m) => m.type === 'exec.exit' && m.requestId === second.requestId,
        { from, label: 'session command exit', timeoutMs: 20_000 },
      );
      assert.equal(exit.code, 0);
      assert.ok(!client.messages.slice(from).some((m) => m.type === 'approval.request' && m.requestId === second.requestId));
    });

    await step('Critical-risk commands stop and wait for explicit approval', async () => {
      // The Linux command only *prints* a destructive-looking string, so it is
      // harmless even if this policy ever regressed. The Windows one targets a
      // path that does not exist. Either way the card is denied, never approved.
      const criticalId = randomUUID();
      const from = client.messages.length;
      client.send({
        type: 'exec.request',
        requestId: criticalId,
        runtime: SHELL_RUNTIME,
        command: shellCommand(
          'Remove-Item -Recurse -Force C:\\Windows\\arbiter-acceptance-does-not-exist',
          "echo 'mkfs.ext4 /dev/sda'",
        ),
        reason: 'Policy check',
        access: 'full',
      });
      const card = await client.waitFor(
        (m) => m.type === 'approval.request' && m.requestId === criticalId,
        { from, label: 'critical approval card', timeoutMs: 10_000 },
      );
      assert.equal(card.risk.level, 'critical');
      assert.ok(!client.messages.slice(from).some((m) => m.type === 'exec.started' && m.requestId === criticalId), 'must not run before approval');
      client.send({ type: 'approval.decision', approvalId: card.approvalId, decision: 'deny' });
      await client.waitFor(
        (m) => m.type === 'exec.denied' && m.requestId === criticalId,
        { from, label: 'critical denied', timeoutMs: 10_000 },
      );
      assert.ok(!client.messages.slice(from).some((m) => m.type === 'exec.started' && m.requestId === criticalId));
    });

    await step('Persistent terminal: approval, initial command, stdin, and stop', async () => {
      const started = await startSessionWithApproval(client, {
        runtime: SHELL_RUNTIME,
        command: shellCommand('Write-Output "terminal-ready"', 'echo "terminal-ready"'),
        title: 'Acceptance terminal',
        reason: 'Persistent terminal acceptance test',
        source: { site: 'acceptance' },
      });
      assert.equal(started.queued.status, 'pending_approval');
      assert.equal(started.approval.kind, 'session');
      assert.ok(started.started.sessionId, 'sessionId missing');
      assert.ok(started.started.pid, 'pid missing');

      const sessionId = started.started.sessionId;
      await waitForOutput(client, sessionId, 'terminal-ready', started.from, 'initial terminal output');

      const writeOp = randomUUID();
      const writeFrom = client.messages.length;
      client.send({
        type: 'session.write',
        opId: writeOp,
        sessionId,
        data: shellCommand('Write-Output "terminal-stdin-ok"', 'echo "terminal-stdin-ok"'),
        newline: true,
      });
      const write = await client.waitFor(
        (m) => m.type === 'session.write.result' && m.opId === writeOp,
        { from: writeFrom, label: 'session write result' },
      );
      assert.equal(write.ok, true);
      await waitForOutput(client, sessionId, 'terminal-stdin-ok', writeFrom, 'stdin output');

      const listFrom = client.messages.length;
      const listOp = randomUUID();
      client.send({ type: 'session.list', opId: listOp });
      const list = await client.waitFor(
        (m) => m.type === 'session.list.result' && m.opId === listOp,
        { from: listFrom, label: 'session list' },
      );
      assert.ok(list.sessions.some((session) => session.sessionId === sessionId));

      const stopFrom = client.messages.length;
      const stopOp = randomUUID();
      client.send({ type: 'session.stop', opId: stopOp, sessionId, reason: 'Acceptance done' });
      const stop = await client.waitFor(
        (m) => m.type === 'session.stop.result' && m.opId === stopOp,
        { from: stopFrom, label: 'session stop result' },
      );
      assert.equal(stop.ok, true);
      const exit = await client.waitFor(
        (m) => m.type === 'session.exit' && m.sessionId === sessionId,
        { from: stopFrom, label: 'session exit', timeoutMs: 20_000 },
      );
      assert.equal(exit.cancelled, true);
    });

    await step('Workspace search, tree, stat, and approval-gated patch', async () => {
      const filePath = path.join(service.workspace, `search-${marker}.txt`);
      const opId = randomUUID();
      const from = client.messages.length;
      client.send({ type: 'fs.write', opId, path: filePath, content: 'alpha\nneedle-here\nomega\n', source: { site: 'acceptance' } });
      const approval = await client.waitFor(
        (m) => m.type === 'approval.request' && m.requestId === opId,
        { from, label: 'search fixture approval' },
      );
      client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'approve' });
      await client.waitFor((m) => m.type === 'fs.result' && m.opId === opId, { from, label: 'search fixture write' });

      const statFrom = client.messages.length;
      const statOp = randomUUID();
      client.send({ type: 'fs.stat', opId: statOp, path: filePath });
      const stat = await client.waitFor(
        (m) => m.type === 'fs.stat.result' && m.opId === statOp,
        { from: statFrom, label: 'fs.stat' },
      );
      assert.equal(stat.kind, 'file');
      assert.ok(stat.size > 0);

      const treeFrom = client.messages.length;
      const treeOp = randomUUID();
      client.send({ type: 'fs.tree', opId: treeOp, path: service.workspace, depth: 2 });
      const tree = await client.waitFor(
        (m) => m.type === 'fs.tree.result' && m.opId === treeOp,
        { from: treeFrom, label: 'fs.tree' },
      );
      assert.ok(tree.entries.some((entry) => entry.relative?.includes(path.basename(filePath))));

      const searchFrom = client.messages.length;
      const searchOp = randomUUID();
      client.send({ type: 'fs.search', opId: searchOp, path: service.workspace, query: 'needle-here' });
      const search = await client.waitFor(
        (m) => m.type === 'fs.search.result' && m.opId === searchOp,
        { from: searchFrom, label: 'fs.search' },
      );
      assert.ok(search.totalMatches >= 1);
      assert.ok(search.matches.some((match) => match.relative.includes(path.basename(filePath))));

      const patchOp = randomUUID();
      const patchFrom = client.messages.length;
      client.send({
        type: 'fs.patch',
        opId: patchOp,
        path: filePath,
        edits: [{ find: 'needle-here', replace: 'patched-needle' }],
      });
      const patchApproval = await client.waitFor(
        (m) => m.type === 'approval.request' && m.requestId === patchOp,
        { from: patchFrom, label: 'patch approval' },
      );
      assert.equal(patchApproval.kind, 'file_patch');
      client.send({ type: 'approval.decision', approvalId: patchApproval.approvalId, decision: 'approve' });
      const patch = await client.waitFor(
        (m) => m.type === 'fs.result' && m.opId === patchOp,
        { from: patchFrom, label: 'patch result' },
      );
      assert.equal(patch.ok, true);

      const readFrom = client.messages.length;
      const readOp = randomUUID();
      client.send({ type: 'fs.read', opId: readOp, path: filePath });
      const read = await client.waitFor(
        (m) => m.type === 'fs.read.result' && m.opId === readOp,
        { from: readFrom, label: 'patched read' },
      );
      assert.ok(read.content.includes('patched-needle'));
      assert.ok(!read.content.includes('needle-here'));
    });

    await step('Machine inspection: processes, ports, and git status', async () => {
      const processesFrom = client.messages.length;
      const processesOp = randomUUID();
      client.send({ type: 'system.processes', opId: processesOp, limit: 20 });
      const processes = await client.waitFor(
        (m) => m.type === 'system.processes.result' && m.opId === processesOp,
        { from: processesFrom, label: 'process list' },
      );
      assert.ok(Array.isArray(processes.processes));
      assert.ok(processes.processes.length > 0);

      const portsFrom = client.messages.length;
      const portsOp = randomUUID();
      client.send({ type: 'system.ports', opId: portsOp });
      const ports = await client.waitFor(
        (m) => m.type === 'system.ports.result' && m.opId === portsOp,
        { from: portsFrom, label: 'port list' },
      );
      assert.ok(Array.isArray(ports.ports));
      assert.ok(ports.ports.some((port) => port.port !== null && port.port !== undefined));

      const gitFrom = client.messages.length;
      const gitOp = randomUUID();
      client.send({ type: 'system.git', opId: gitOp, path: service.workspace });
      const git = await client.waitFor(
        (m) => m.type === 'system.git.result' && m.opId === gitOp,
        { from: gitFrom, label: 'git status' },
      );
      assert.equal(typeof git.ok, 'boolean');
    });

    await step('File write approval, real write, read-back, and path guard', async () => {
      const filePath = path.join(service.workspace, `acceptance-${marker}.txt`);
      const content = `hello from arbiter ${marker}`;
      const opId = randomUUID();
      const from = client.messages.length;
      client.send({
        type: 'fs.write',
        opId,
        path: filePath,
        content,
        createDirs: false,
        source: { site: 'acceptance' },
      });
      const approval = await client.waitFor(
        (m) => m.type === 'approval.request' && m.requestId === opId,
        { from, label: 'file approval' },
      );
      assert.equal(approval.kind, 'file_write');
      client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'approve' });
      const writeResult = await client.waitFor(
        (m) => m.type === 'fs.result' && m.opId === opId,
        { from, label: 'fs.write result' },
      );
      assert.equal(writeResult.ok, true);

      const readFrom = client.messages.length;
      const readOp = randomUUID();
      client.send({ type: 'fs.read', opId: readOp, path: filePath });
      const read = await client.waitFor(
        (m) => m.type === 'fs.read.result' && m.opId === readOp,
        { from: readFrom, label: 'fs.read result' },
      );
      assert.equal(read.content, content);

      const listFrom = client.messages.length;
      const listOp = randomUUID();
      client.send({ type: 'fs.list', opId: listOp, path: service.workspace });
      const list = await client.waitFor(
        (m) => m.type === 'fs.list.result' && m.opId === listOp,
        { from: listFrom, label: 'fs.list result' },
      );
      assert.ok(list.entries.some((entry) => entry.name === path.basename(filePath)));

      const guardFrom = client.messages.length;
      const guardOp = randomUUID();
      client.send({ type: 'fs.read', opId: guardOp, path: shellCommand('C:\\Windows\\win.ini', '/etc/passwd') });
      const guard = await client.waitFor(
        (m) => m.type === 'fs.error' && m.opId === guardOp,
        { from: guardFrom, label: 'path guard error' },
      );
      assert.equal(guard.code, 'outside-roots');
    });

    await step('MCP tool call goes through the same approval and execution path', async () => {
      const mcp = new McpClient({ port: service.port, dataDir: service.dataDir });
      try {
        const init = await mcp.initialize();
        assert.ok(init.capabilities.tools, 'MCP tools capability missing');
        const tools = await mcp.request('tools/list', {});
        assert.ok(tools.tools.some((tool) => tool.name === 'run_powershell'));

        const mcpMarker = `mcp-ok-${marker}`;
        const from = client.messages.length;
        const call = mcp.request('tools/call', IS_WIN
          ? {
            name: 'run_powershell',
            arguments: {
              command: `Write-Output "${mcpMarker}"`,
              reason: 'MCP acceptance test',
            },
          }
          : {
            name: 'run_command',
            arguments: {
              runtime: 'bash',
              command: `echo "${mcpMarker}"`,
              reason: 'MCP acceptance test',
            },
          });
        const approval = await client.waitFor(
          (m) => m.type === 'approval.request' && m.source?.site === 'mcp',
          { from, label: 'MCP approval', timeoutMs: 15_000 },
        );
        client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'approve' });
        const result = await call;
        const text = result.content?.[0]?.text || '';
        assert.match(text, /Exit code: 0/);
        assert.ok(text.includes(mcpMarker), 'MCP result did not contain real output');
      } finally {
        await mcp.close();
      }
    });

    await step('History and state reflect completed work', async () => {
      const from = client.messages.length;
      const opId = randomUUID();
      client.send({ type: 'history.list', opId, limit: 100 });
      const history = await client.waitFor(
        (m) => m.type === 'history.list.result' && m.opId === opId,
        { from, label: 'history result' },
      );
      assert.ok(history.entries.length > 0, 'History is empty');
      assert.ok(history.entries.some((entry) => entry.kind === 'exec' && entry.status === 'success'));

      const runsFrom = client.messages.length;
      const runsOp = randomUUID();
      client.send({ type: 'runs.list', opId: runsOp });
      const runs = await client.waitFor(
        (m) => m.type === 'runs.list.result' && m.opId === runsOp,
        { from: runsFrom, label: 'runs result' },
      );
      assert.equal(runs.runs.length, 0, 'A run was left behind');
    });

    log('');
    log(`Acceptance complete: ${results.length} checks passed.`);
    return results;
  } catch (error) {
    failed = true;
    error.message = `${error.message}\n\n--- service log ---\n${service.logs.join('')}`;
    throw error;
  } finally {
    client.close();
    await service.stop();
    if (!failed) service.cleanup();
  }
}
