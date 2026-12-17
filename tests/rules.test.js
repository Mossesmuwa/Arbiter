import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PROTECTED_PATHS,
  commandTouchesProtectedPath,
  evaluateCommandRules,
  isSimpleCommand,
  matchesPattern,
  normalizeProtectedPaths,
  normalizeRules,
  pathIsProtected,
} from '../src/engine/rules.js';
import { TestClient, startService } from './harness.js';

const IS_WIN = process.platform === 'win32';

// Every command these tests run is harmless: `echo`, `touch`, `ls`. Rules are
// matched on the command text, so nothing here ever needs a dangerous command.

// ---------------------------------------------------------------- unit tests

test('normalizeRules drops junk, duplicates and bad effects', () => {
  const rules = normalizeRules([
    { effect: 'allow', pattern: '  git   status  ' },
    { effect: 'allow', pattern: 'git status' },
    { effect: 'deny', pattern: 'git push*' },
    { effect: 'maybe', pattern: 'ls' },
    { effect: 'allow', pattern: '' },
    { effect: 'deny', pattern: 'x'.repeat(500) },
    null,
    'nope',
  ]);
  assert.deepEqual(rules, [
    { effect: 'allow', pattern: 'git status' },
    { effect: 'deny', pattern: 'git push*' },
  ]);
  assert.deepEqual(normalizeRules(undefined), []);
  assert.deepEqual(normalizeRules('x'), []);
});

test('normalizeProtectedPaths defaults when missing and trims when given', () => {
  assert.deepEqual(normalizeProtectedPaths(undefined), [...DEFAULT_PROTECTED_PATHS]);
  assert.deepEqual(normalizeProtectedPaths([' ~/a ', '~/a', '', '~/b']), ['~/a', '~/b']);
  assert.deepEqual(normalizeProtectedPaths([]), [], 'an empty list is respected');
});

test('matchesPattern: whole-string match with * wildcards', () => {
  assert.equal(matchesPattern('git status', 'git status'), true);
  assert.equal(matchesPattern('git status', 'git   status'), true, 'whitespace collapses');
  assert.equal(matchesPattern('git status', 'git status -s'), false, 'no implicit prefix match');
  assert.equal(matchesPattern('git status*', 'git status -s'), true);
  assert.equal(matchesPattern('npm run *', 'npm run build'), true);
  assert.equal(matchesPattern('npm run *', 'npm test'), false);
  assert.equal(matchesPattern('a.b', 'aXb'), false, 'regex characters are literal');
  assert.equal(matchesPattern('', 'ls'), false);
  assert.equal(matchesPattern('ls', ''), false);
});

test('isSimpleCommand rejects every way to chain or substitute', () => {
  for (const ok of ['git status', 'ls -la src', 'npm run build']) assert.equal(isSimpleCommand(ok), true, ok);
  for (const bad of ['a; b', 'a && b', 'a || b', 'a | b', 'a & b', 'a > f', 'a < f', 'a `b`', 'a $(b)', 'a $HOME', 'a\nb', '', '  ']) {
    assert.equal(isSimpleCommand(bad), false, JSON.stringify(bad));
  }
});

test('deny rules beat allow rules and match any segment of a compound command', () => {
  const rules = normalizeRules([
    { effect: 'allow', pattern: 'git *' },
    { effect: 'deny', pattern: 'git push*' },
  ]);
  assert.equal(evaluateCommandRules(rules, 'git push origin main').verdict, 'deny');
  assert.equal(evaluateCommandRules(rules, 'ls && git push').verdict, 'deny');
  assert.equal(evaluateCommandRules(rules, 'echo hi; git push -f').verdict, 'deny');
  assert.equal(evaluateCommandRules(rules, 'git status').verdict, 'allow');
});

test('an allow rule can never approve a compound or substituted command', () => {
  const rules = normalizeRules([{ effect: 'allow', pattern: 'git status*' }]);
  assert.equal(evaluateCommandRules(rules, 'git status').verdict, 'allow');
  assert.equal(evaluateCommandRules(rules, 'git status -s').verdict, 'allow');
  for (const sneaky of [
    'git status; echo second',
    'git status && echo second',
    'git status | cat',
    'git status > out.txt',
    'git status $(echo second)',
    'git status `echo second`',
    'git status\necho second',
  ]) {
    assert.equal(evaluateCommandRules(rules, sneaky).verdict, null, sneaky);
  }
});

test('pathIsProtected covers the path itself and anything inside it', () => {
  const home = path.join(os.tmpdir(), 'fake-home');
  const list = ['~/.ssh', '~/.aws'];
  assert.equal(pathIsProtected(path.join(home, '.ssh'), list, home), true);
  assert.equal(pathIsProtected(path.join(home, '.ssh', 'id_ed25519'), list, home), true);
  assert.equal(pathIsProtected('~/.aws/credentials', list, home), true);
  assert.equal(pathIsProtected(path.join(home, '.sshfoo'), list, home), false, 'siblings are not inside');
  assert.equal(pathIsProtected(path.join(home, 'projects', 'x'), list, home), false);
  assert.equal(pathIsProtected(path.join(home, '.ssh', '..', 'notes.txt'), list, home), false, 'dot-dot is resolved');
  assert.equal(pathIsProtected('', list, home), false);
  assert.equal(pathIsProtected('~/.ssh', [], home), false);
});

test('pathIsProtected sees through symlinks to a protected folder', { skip: IS_WIN }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-rules-link-'));
  try {
    const real = path.join(root, 'real-secrets');
    const alias = path.join(root, 'innocent-looking');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias);
    assert.equal(pathIsProtected(path.join(alias, 'key.pem'), [real], root), true, 'via the alias');
    assert.equal(pathIsProtected(path.join(real, 'key.pem'), [alias], root), true, 'protecting the alias covers the real folder');
    assert.equal(pathIsProtected(path.join(root, 'elsewhere', 'x'), [real], root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('commandTouchesProtectedPath recognises each way of spelling the path', () => {
  const home = path.join(os.tmpdir(), 'fake-home');
  const list = ['~/.ssh'];
  assert.equal(commandTouchesProtectedPath('cat ~/.ssh/id_rsa', list, home), '~/.ssh');
  assert.equal(commandTouchesProtectedPath('cat $HOME/.ssh/id_rsa', list, home), '~/.ssh');
  assert.equal(commandTouchesProtectedPath('cat ${HOME}/.ssh/id_rsa', list, home), '~/.ssh');
  assert.equal(commandTouchesProtectedPath(`cat ${path.join(home, '.ssh')}/id_rsa`, list, home), '~/.ssh');
  assert.equal(commandTouchesProtectedPath('ls ~/.ssh', list, home), '~/.ssh');
  assert.equal(commandTouchesProtectedPath('ls ~/.sshfoo', list, home), null, 'whole path component only');
  assert.equal(commandTouchesProtectedPath('echo hello', list, home), null);
});

// ------------------------------------------------------------- end to end

const RUNTIME = IS_WIN ? 'powershell' : 'bash';

async function withService(name, config, body, extra = {}) {
  const service = await startService({ name, config, ...extra });
  const client = new TestClient(service.url, service.token);
  try {
    await client.connect('extension', `rules ${name}`);
    await body({ service, client });
  } finally {
    client.close();
    await service.stop();
    service.cleanup();
  }
}

async function exec(client, service, command, access) {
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
  });
  const first = await client.waitFor(
    (m) =>
      m.requestId === requestId &&
      ['exec.exit', 'exec.denied', 'exec.error', 'approval.request'].includes(m.type),
    { from, label: `exec ${command} (${String(access)})`, timeoutMs: 30_000 },
  );
  const approvals = client.messages
    .slice(from)
    .filter((m) => m.type === 'approval.request' && m.requestId === requestId);
  return { first, approvals, requestId, from };
}

function deny(client, approval) {
  client.send({ type: 'approval.decision', approvalId: approval.approvalId, decision: 'deny' });
}

test('a deny rule blocks the command even in full access', { skip: IS_WIN }, async () => {
  await withService('rules-deny', { commandRules: [{ effect: 'deny', pattern: 'echo hello*' }] }, async ({ service, client }) => {
    const full = await exec(client, service, 'echo hello', 'full');
    assert.equal(full.first.type, 'exec.denied');
    assert.equal(full.first.reason, 'rule');
    assert.match(full.first.message, /echo hello/);
    assert.equal(full.approvals.length, 0, 'blocked, not queued');

    const compound = await exec(client, service, 'true && echo hello there', 'full');
    assert.equal(compound.first.type, 'exec.denied', 'matches any segment of a compound command');

    const other = await exec(client, service, 'echo something-else', 'full');
    assert.equal(other.first.type, 'exec.exit', 'unrelated commands still run');
  });
});

test('an allow rule skips the card in Ask mode, but only for the simple command', { skip: IS_WIN }, async () => {
  await withService('rules-allow', { commandRules: [{ effect: 'allow', pattern: 'echo hello*' }] }, async ({ service, client }) => {
    const simple = await exec(client, service, 'echo hello', 'ask');
    assert.equal(simple.approvals.length, 0, 'allowed by rule, no card');
    assert.equal(simple.first.type, 'exec.exit');
    assert.equal(simple.first.code, 0);

    const chained = await exec(client, service, 'echo hello; touch chained.txt', 'ask');
    assert.equal(chained.first.type, 'approval.request', 'a chained command still asks');
    assert.equal(fs.existsSync(path.join(service.workspace, 'chained.txt')), false, 'and has not run');
    deny(client, chained.first);

    const unrelated = await exec(client, service, 'touch other.txt', 'ask');
    assert.equal(unrelated.first.type, 'approval.request');
    deny(client, unrelated.first);
  });
});

test('an allow rule does not override Read-only mode or critical risk', { skip: IS_WIN }, async () => {
  await withService('rules-allow-limits', { commandRules: [{ effect: 'allow', pattern: '*' }] }, async ({ service, client }) => {
    const readOnly = await exec(client, service, 'touch nope.txt', 'read');
    assert.equal(readOnly.first.type, 'exec.denied');
    assert.equal(readOnly.first.reason, 'read-only');
    assert.equal(fs.existsSync(path.join(service.workspace, 'nope.txt')), false);

    // Only prints a destructive-looking string, so it is harmless even if it ran.
    const critical = await exec(client, service, "echo 'mkfs.ext4 /dev/sda1'", 'ask');
    assert.equal(critical.first.type, 'approval.request', 'a critical command still needs a human');
    assert.equal(critical.first.risk.level, 'critical');
    deny(client, critical.first);
  });
});

test('a protected path forces a card in full access and blocks in read-only', { skip: IS_WIN }, async () => {
  const protectedDir = path.join(os.tmpdir(), `arbiter-protected-${process.pid}`);
  fs.mkdirSync(protectedDir, { recursive: true });
  try {
    await withService('rules-protected', { protectedPaths: [protectedDir] }, async ({ service, client }) => {
      const full = await exec(client, service, `ls ${protectedDir}`, 'full');
      assert.equal(full.first.type, 'approval.request', 'full access still asks about protected paths');
      assert.ok(full.first.risk.reasons.some((reason) => /protected/i.test(reason)), 'the card says why');
      deny(client, full.first);

      const readOnly = await exec(client, service, `ls ${protectedDir}`, 'read');
      assert.equal(readOnly.first.type, 'exec.denied');
      assert.equal(readOnly.first.reason, 'protected-path');

      const elsewhere = await exec(client, service, 'echo hello', 'full');
      assert.equal(elsewhere.first.type, 'exec.exit', 'unprotected commands are unaffected');
    });
  } finally {
    fs.rmSync(protectedDir, { recursive: true, force: true });
  }
});

test('an allow rule does not approve a command that touches a protected path', { skip: IS_WIN }, async () => {
  const protectedDir = path.join(os.tmpdir(), `arbiter-protected-allow-${process.pid}`);
  fs.mkdirSync(protectedDir, { recursive: true });
  try {
    await withService(
      'rules-protected-allow',
      { protectedPaths: [protectedDir], commandRules: [{ effect: 'allow', pattern: 'ls *' }] },
      async ({ service, client }) => {
        const result = await exec(client, service, `ls ${protectedDir}`, 'ask');
        assert.equal(result.first.type, 'approval.request');
        deny(client, result.first);
      },
    );
  } finally {
    fs.rmSync(protectedDir, { recursive: true, force: true });
  }
});

test('a file write inside a protected folder asks even in full access', async () => {
  // File tools are sandboxed to allowed roots, so the protected folder has to
  // live inside one to prove the protected-path rule (not the sandbox) is what asks.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-rules-fs-'));
  const protectedDir = path.join(root, 'secrets');
  fs.mkdirSync(protectedDir, { recursive: true });
  try {
    await withService(
      'rules-protected-fs',
      { protectedPaths: [protectedDir] },
      async ({ client }) => {
        const target = path.join(protectedDir, 'secret.txt');
        const opId = randomUUID();
        const from = client.messages.length;
        client.send({ type: 'fs.write', opId, path: target, content: 'x', access: 'full' });
        const card = await client.waitFor((m) => m.type === 'approval.request' && m.requestId === opId, {
          from,
          label: 'approval for protected write',
          timeoutMs: 8_000,
        });
        assert.ok(card, 'the write waited for a human');
        assert.ok(card.risk.reasons.some((reason) => /protected/i.test(reason)), 'and the card says why');
        assert.equal(fs.existsSync(target), false, 'and has not happened');
        deny(client, card);

        const safe = path.join(root, 'fine.txt');
        const safeOp = randomUUID();
        const safeFrom = client.messages.length;
        client.send({ type: 'fs.write', opId: safeOp, path: safe, content: 'ok', access: 'full' });
        const done = await client.waitFor(
          (m) => (m.type === 'fs.result' || m.type === 'fs.error') && m.opId === safeOp,
          { from: safeFrom, label: 'unprotected write', timeoutMs: 8_000 },
        );
        assert.equal(done.type, 'fs.result');
        assert.equal(fs.readFileSync(safe, 'utf8'), 'ok');
      },
      { allowedRoots: [root] },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
