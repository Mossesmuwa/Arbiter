import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TestClient, startService } from './harness.js';

const IS_WIN = process.platform === 'win32';
const RUNTIME = IS_WIN ? 'powershell' : 'bash';
const READ_ONLY_COMMAND = IS_WIN ? 'Write-Output hello' : 'echo hello';
const MUTATING_COMMAND = IS_WIN ? 'New-Item made.txt -ItemType File | Out-Null' : 'touch made.txt';
const LONG_RUNNING = IS_WIN ? 'Start-Sleep -Seconds 60' : 'sleep 60';

/**
 * End-to-end checks that the access mode (ask / read / full) is honored by every
 * kind of action that can ask for approval: commands, terminals and file changes.
 * Before this existed, only commands and terminals honored it, so Full access
 * still produced approval cards for everything else.
 */

let service;
let client;

test.before(async () => {
  service = await startService({ name: 'access-modes' });
  client = new TestClient(service.url, service.token);
  await client.connect('extension', 'access-mode tests');
});

test.after(async () => {
  client?.close();
  await service?.stop();
  service?.cleanup();
});

const approvalsFor = (from, id) =>
  client.messages.slice(from).filter((m) => m.type === 'approval.request' && m.requestId === id);

async function exec(command, access, extra = {}) {
  const requestId = randomUUID();
  const from = client.messages.length;
  client.send({
    type: 'exec.request',
    requestId,
    runtime: RUNTIME,
    command,
    cwd: service.workspace,
    timeoutMs: 20_000,
    ...(access === undefined ? {} : { access }),
    ...extra,
  });
  // Whichever comes first: a final result, or an approval card the run is parked on.
  const first = await client.waitFor(
    (m) =>
      m.requestId === requestId &&
      ['exec.exit', 'exec.denied', 'exec.error', 'approval.request'].includes(m.type),
    { from, label: `exec result (${String(access)})`, timeoutMs: 30_000 },
  );
  const terminal = first.type === 'approval.request' ? { type: 'pending', approval: first } : first;
  return { requestId, from, terminal, approvals: approvalsFor(from, requestId) };
}

async function fsOp(message, access) {
  const opId = randomUUID();
  const from = client.messages.length;
  client.send({ ...message, opId, ...(access === undefined ? {} : { access }) });
  const result = await client.waitFor(
    (m) => (m.type === 'fs.result' || m.type === 'fs.error') && m.opId === opId,
    { from, label: `${message.type} (${access})`, timeoutMs: 8_000 },
  ).catch(() => null);
  return { opId, from, result, approvals: approvalsFor(from, opId) };
}

test('full access: commands run without an approval card', async () => {
  const { terminal, approvals } = await exec(MUTATING_COMMAND, 'full');
  assert.equal(approvals.length, 0, 'no approval card in full access');
  assert.equal(terminal.type, 'exec.exit');
  assert.equal(terminal.code, 0);
  assert.ok(fs.existsSync(path.join(service.workspace, 'made.txt')), 'the command really ran');
});

// Only genuinely dangerous commands interrupt Full access. These commands merely
// print a destructive-looking string, so they are harmless even if the policy
// ever regressed and one of them ran.
const CRITICAL_LOOKING = "echo 'mkfs.ext4 /dev/sda1'";

test('full access: a critical command stops, is flagged, and waits for you', { skip: IS_WIN }, async () => {
  const { terminal, approvals } = await exec(CRITICAL_LOOKING, 'full');
  assert.equal(terminal.type, 'pending', 'full access must not auto-run a critical command');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].risk.level, 'critical');
  assert.ok(
    approvals[0].risk.reasons.some((reason) => /critical/i.test(reason) && /full access/i.test(reason)),
    'the card explains why Full access still asked',
  );
  client.send({ type: 'approval.decision', approvalId: approvals[0].approvalId, decision: 'deny' });
});

test('full access: approving the critical card runs it, and the approval is not remembered', { skip: IS_WIN }, async () => {
  const first = await exec(CRITICAL_LOOKING, 'full');
  assert.equal(first.terminal.type, 'pending');
  const exit = client.waitFor(
    (m) => m.type === 'exec.exit' && m.requestId === first.requestId,
    { from: first.from, label: 'approved critical exit', timeoutMs: 20_000 },
  );
  client.send({ type: 'approval.decision', approvalId: first.approvals[0].approvalId, decision: 'approve', scope: 'session' });
  assert.equal((await exit).code, 0);

  const again = await exec(CRITICAL_LOOKING, 'full');
  assert.equal(again.terminal.type, 'pending', 'even "approve for session" never auto-approves a critical command');
  client.send({ type: 'approval.decision', approvalId: again.approvals[0].approvalId, decision: 'deny' });
});

test('full access: everything that is not critical still runs without a card', { skip: IS_WIN }, async () => {
  for (const command of ['echo hello', 'touch noncritical.txt', 'rm -rf ./does-not-exist-dir']) {
    const { terminal, approvals } = await exec(command, 'full');
    assert.equal(approvals.length, 0, command);
    assert.equal(terminal.type, 'exec.exit', command);
  }
});

test('read access: read-only commands run, anything else is refused without a card', async () => {
  const ok = await exec(READ_ONLY_COMMAND, 'read');
  assert.equal(ok.terminal.type, 'exec.exit');
  assert.equal(ok.approvals.length, 0);

  const refused = await exec(MUTATING_COMMAND, 'read');
  assert.equal(refused.terminal.type, 'exec.denied');
  assert.equal(refused.terminal.reason, 'read-only');
  assert.equal(refused.approvals.length, 0);
});

test('ask access: a command that changes things waits for an approval card', async () => {
  const { terminal, approvals } = await exec(MUTATING_COMMAND, 'ask');
  assert.equal(terminal.type, 'pending');
  assert.equal(approvals.length, 1);
  client.send({ type: 'approval.decision', approvalId: approvals[0].approvalId, decision: 'deny' });
});

test('a missing or unknown access value is treated as ask, never as full', async () => {
  for (const access of [undefined, '', 'root', 'admin', 'FULLY', null, 42]) {
    const { terminal, approvals } = await exec(MUTATING_COMMAND, access);
    assert.equal(terminal.type, 'pending', `access=${JSON.stringify(access)}`);
    assert.equal(approvals.length, 1, `access=${JSON.stringify(access)}`);
    client.send({ type: 'approval.decision', approvalId: approvals[0].approvalId, decision: 'deny' });
  }
});

test('terminals follow the access mode too', async () => {
  const start = async (access) => {
    const requestId = randomUUID();
    const from = client.messages.length;
    client.send({ type: 'session.start', requestId, runtime: RUNTIME, command: LONG_RUNNING, cwd: service.workspace, access });
    return { requestId, from };
  };

  const full = await start('full');
  const started = await client.waitFor(
    (m) => m.type === 'session.started' && m.requestId === full.requestId,
    { from: full.from, label: 'full-access terminal', timeoutMs: 20_000 },
  );
  assert.equal(approvalsFor(full.from, full.requestId).length, 0, 'no card for a full-access terminal');
  client.send({ type: 'session.stop', sessionId: started.sessionId, reason: 'test done' });

  const read = await start('read');
  const denied = await client.waitFor(
    (m) => m.type === 'session.denied' && m.requestId === read.requestId,
    { from: read.from, label: 'read-only terminal' },
  );
  assert.ok(denied);
  assert.equal(approvalsFor(read.from, read.requestId).length, 0);

  const ask = await start('ask');
  await client.waitFor(
    (m) => m.type === 'approval.request' && m.requestId === ask.requestId,
    { from: ask.from, label: 'ask-mode terminal card' },
  );
  const card = approvalsFor(ask.from, ask.requestId)[0];
  client.send({ type: 'approval.decision', approvalId: card.approvalId, decision: 'deny' });
});

test('full access: file changes run without an approval card', async () => {
  const file = path.join(service.workspace, 'notes.txt');
  const moved = path.join(service.workspace, 'moved.txt');
  const copied = path.join(service.workspace, 'copied.txt');
  const dir = path.join(service.workspace, 'sub');

  const write = await fsOp({ type: 'fs.write', path: file, content: 'alpha\nbeta\n' }, 'full');
  assert.equal(write.approvals.length, 0, 'fs.write needs no card in full access');
  assert.equal(write.result?.ok, true, JSON.stringify(write.result));
  assert.equal(fs.readFileSync(file, 'utf8'), 'alpha\nbeta\n');

  const patch = await fsOp({ type: 'fs.patch', path: file, edits: [{ find: 'beta', replace: 'gamma' }] }, 'full');
  assert.equal(patch.approvals.length, 0);
  assert.equal(patch.result?.ok, true, JSON.stringify(patch.result));
  assert.match(fs.readFileSync(file, 'utf8'), /gamma/);

  const mkdir = await fsOp({ type: 'fs.mkdir', path: dir }, 'full');
  assert.equal(mkdir.approvals.length, 0);
  assert.equal(mkdir.result?.ok, true, JSON.stringify(mkdir.result));

  const copy = await fsOp({ type: 'fs.copy', from: file, to: copied }, 'full');
  assert.equal(copy.approvals.length, 0);
  assert.equal(copy.result?.ok, true, JSON.stringify(copy.result));

  const move = await fsOp({ type: 'fs.move', from: copied, to: moved }, 'full');
  assert.equal(move.approvals.length, 0);
  assert.equal(move.result?.ok, true, JSON.stringify(move.result));
  assert.ok(fs.existsSync(moved) && !fs.existsSync(copied));

  const del = await fsOp({ type: 'fs.delete', path: moved }, 'full');
  assert.equal(del.approvals.length, 0);
  assert.equal(del.result?.ok, true, JSON.stringify(del.result));
  assert.ok(!fs.existsSync(moved));
});

test('read access: file changes are refused without a card and nothing is written', async () => {
  const file = path.join(service.workspace, 'read-mode.txt');
  const write = await fsOp({ type: 'fs.write', path: file, content: 'nope' }, 'read');
  assert.equal(write.approvals.length, 0);
  assert.equal(write.result?.ok, false);
  assert.equal(write.result?.denied, true);
  assert.match(String(write.result?.message), /read-only/i);
  assert.ok(!fs.existsSync(file));

  const del = await fsOp({ type: 'fs.delete', path: path.join(service.workspace, 'notes.txt') }, 'read');
  assert.equal(del.result?.denied, true);
  assert.ok(fs.existsSync(path.join(service.workspace, 'notes.txt')));
});

test('ask access (and no access at all): file changes need an approval card', async () => {
  for (const access of ['ask', undefined, 'bogus']) {
    const file = path.join(service.workspace, `ask-${String(access)}.txt`);
    const opId = randomUUID();
    const from = client.messages.length;
    client.send({ type: 'fs.write', opId, path: file, content: 'x', ...(access === undefined ? {} : { access }) });
    const card = await client.waitFor(
      (m) => m.type === 'approval.request' && m.requestId === opId,
      { from, label: `fs.write card (${access})` },
    );
    assert.ok(!fs.existsSync(file), 'nothing is written before approval');
    client.send({ type: 'approval.decision', approvalId: card.approvalId, decision: 'approve' });
    const done = await client.waitFor((m) => m.type === 'fs.result' && m.opId === opId, { from, label: 'fs.result after approval' });
    assert.equal(done.ok, true);
    assert.ok(fs.existsSync(file));
  }
});

test('full access still refuses to touch paths outside the allowed roots', async () => {
  const outside = path.join(path.dirname(service.workspace), 'outside.txt');
  const attempt = await fsOp({ type: 'fs.write', path: outside, content: 'escape' }, 'full');
  assert.equal(attempt.approvals.length, 0);
  assert.ok(!fs.existsSync(outside), 'a write outside the allowed roots must never happen');
});


test('default access: a request with no mode follows the configured default', async (t) => {
  const svc = await startService({ name: 'access-default', config: { defaultAccess: 'full' } });
  const c = new TestClient(svc.url, svc.token);
  t.after(async () => { c.close(); await svc.stop(); svc.cleanup(); });
  await c.connect('extension', 'default access tests');

  async function run(access) {
    const requestId = randomUUID();
    const from = c.messages.length;
    c.send({
      type: 'exec.request', requestId, runtime: RUNTIME, command: MUTATING_COMMAND,
      cwd: svc.workspace, timeoutMs: 20_000, ...(access === undefined ? {} : { access }),
    });
    const first = await c.waitFor(
      (m) => m.requestId === requestId && ['exec.exit', 'exec.denied', 'exec.error', 'approval.request'].includes(m.type),
      { from, label: `default access (${String(access)})`, timeoutMs: 30_000 },
    );
    return first.type;
  }

  assert.equal(await run(undefined), 'exec.exit', 'no mode -> configured default (full) runs without a card');
  fs.rmSync(path.join(svc.workspace, 'made.txt'), { force: true });
  assert.equal(await run('ask'), 'approval.request', 'an explicit mode is never overridden by the default');
  assert.equal(await run('bogus'), 'approval.request', 'an invalid mode is always Ask, never the default');
});
