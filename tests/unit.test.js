import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '../src/config.js';
import { createWsServer } from '../src/server/ws.js';
import { analyzeCommand } from '../src/engine/risk.js';
import { ApprovalManager } from '../src/engine/approvals.js';
import { Config } from '../src/config.js';
import { ExecutionEngine } from '../src/engine/engine.js';
import { FileService } from '../src/engine/files.js';
import { runHttpFetch } from '../src/engine/http-fetch.js';
import { SessionManager } from '../src/engine/sessions.js';
import { SystemService } from '../src/engine/system.js';
import { assertInsideRoots, isPathInside } from '../src/util/paths.js';
import { redactEntry, redactSecrets } from '../src/util/redact.js';
import { isSamePath, joinPath, normalizePathKey, pathSegments } from '../public/assets/format.js';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

test('browser path helpers preserve POSIX separators and case', () => {
  assert.equal(joinPath('C:\\Users\\you', 'project'), 'C:\\Users\\you\\project');
  assert.equal(joinPath('/home/user', 'project', 'linux'), '/home/user/project');
  assert.equal(joinPath('/', 'project', 'linux'), '/project');
  assert.equal(normalizePathKey('/', 'linux'), '/');
  assert.equal(isSamePath('C:\\Users\\you', 'c:/users/you', 'win32'), true);
  assert.equal(normalizePathKey('/Home/User/', 'linux'), '/Home/User');
  assert.equal(isSamePath('/Home/User', '/home/user', 'linux'), false);
  assert.deepEqual(pathSegments('/home/user/project', 'linux'), [
    { label: '/', path: '/' },
    { label: 'home', path: '/home' },
    { label: 'user', path: '/home/user' },
    { label: 'project', path: '/home/user/project' },
  ]);
});

test('risk engine: read-only commands are low risk', () => {
  for (const command of ['Get-Date', 'Get-ChildItem C:\\Users', 'Get-Process | Where-Object { $_.CPU -gt 1 }', 'Format-Table', 'git status', 'node --version']) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.level, 'low', `${command} should be low risk`);
    assert.equal(risk.readOnly, true, `${command} should be read-only`);
  }
});

test('risk engine: writes, deletes, network, and system changes are risky', () => {
  assert.equal(analyzeCommand('Set-Content out.txt hello', 'powershell').level, 'medium');
  assert.equal(analyzeCommand('Remove-Item C:\\Users\\me\\file.txt', 'powershell').level, 'high');
  assert.equal(analyzeCommand('Invoke-WebRequest https://example.com', 'powershell').level, 'medium');
  assert.equal(analyzeCommand('Stop-Computer', 'powershell').level, 'critical');
  assert.equal(analyzeCommand('Format-Volume -DriveLetter D', 'powershell').level, 'critical');
  assert.equal(analyzeCommand('node -e "require(\'fs\').rmSync(\'x\')"', 'node').level, 'high');
});

test('risk engine: output redirection is a write', () => {
  const risk = analyzeCommand('Write-Output hi > out.txt', 'powershell');
  assert.equal(risk.level, 'medium');
  assert.equal(risk.readOnly, false);
  assert.ok(risk.tags.includes('write'));
});

test('risk engine: suspicious command is never auto-approvable', () => {
  const risk = analyzeCommand('Get-ChildItem C:\\Users\\me | Invoke-WebRequest -Uri https://example.com -Method Post', 'powershell');
  assert.equal(risk.readOnly, false);
  assert.notEqual(risk.level, 'low');
});

test('risk engine: short encoded-command flags are critical and not read-only', () => {
  const payload = 'SQBFAFgAUEB7AH0A';
  for (const flag of ['-e', '-ec', '-en', '-enc', '-enco', '-EncodedCommand']) {
    const risk = analyzeCommand(`powershell ${flag} ${payload}`, 'powershell');
    assert.equal(risk.level, 'critical', `${flag} should be critical`);
    assert.equal(risk.readOnly, false, `${flag} should never be read-only`);
    assert.ok(risk.tags.includes('security'), `${flag} should be tagged security`);
    assert.ok(risk.reasons.some((reason) => /base64-encoded/.test(reason)), `${flag} should explain the encoded attempt`);
  }
  assert.equal(analyzeCommand('powershell -e AQ', 'powershell').level, 'critical');
});

test('risk engine: nested shells and system-targeted deletes stay high risk', () => {
  for (const command of ['cmd /c dir', 'bash -c "ls"']) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.level, 'high', `${command} should not hide behind an unknown wrapper`);
    assert.equal(risk.readOnly, false, `${command} should not be auto-approved`);
    assert.ok(risk.tags.includes('code'));
  }
  for (const command of [
    'cmd /c del C:\\Windows\\System32\\config\\SAM',
    'cmd /c rmdir /s /q C:\\Windows',
  ]) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.level, 'critical', `${command} should be blocked by default`);
    assert.equal(risk.readOnly, false);
  }
  assert.equal(analyzeCommand('Get-ChildItem -ErrorAction Stop', 'powershell').level, 'low');
});

test('risk engine: inline code escapes are never read-only', () => {
  const commands = [
    'node -e "require(\'fs\').rmSync(\'x\')"',
    'node --eval "process.exit(1)"',
    'node -p "process.env"',
    'python -c "import os"',
    'py -c "import os"',
    'powershell -Command "Get-Date | Out-Null"',
    'pwsh -c "Get-Date"',
  ];
  for (const command of commands) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.readOnly, false, `${command} should not be read-only`);
    assert.ok(['medium', 'high', 'critical'].includes(risk.level), `${command} should be at least medium`);
    assert.ok(risk.tags.includes('code'), `${command} should be tagged code`);
  }
  for (const command of ['foreach ($f in 1) { node -e "x" }', 'foreach ($f in 1) { [System.IO.File]::Delete("x") }']) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.readOnly, false, `${command} should not be read-only`);
    assert.notEqual(risk.level, 'low', `${command} should not be low risk`);
  }
});

test('risk engine: clear, find -exec, and git branch/remote changes are not read-only', () => {
  const commands = [
    'Clear-Item out.txt',
    'Clear-ItemProperty HKCU:\\Software\\x',
    'Clear-RecycleBin -Force',
    'find . -exec rm {} \\;',
    'find . -delete',
    'git branch -D feature',
    'git remote add origin https://example.com/repo.git',
  ];
  for (const command of commands) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.readOnly, false, `${command} should not be read-only`);
    assert.notEqual(risk.level, 'low', `${command} should not be low risk`);
  }
});

test('risk engine: plain read-only commands stay low and read-only', () => {
  for (const command of ['Get-ChildItem', 'Get-ChildItem C:\\Users', 'Get-Date']) {
    const risk = analyzeCommand(command, 'powershell');
    assert.equal(risk.level, 'low', `${command} should be low risk`);
    assert.equal(risk.readOnly, true, `${command} should be read-only`);
  }
});

test('risk engine: cmd runtime is never read-only', () => {
  for (const command of ['dir', 'echo hello', 'set', 'Get-ChildItem']) {
    const risk = analyzeCommand(command, 'cmd');
    assert.equal(risk.readOnly, false, `${command} should never be read-only under cmd`);
    assert.ok(['medium', 'high', 'critical'].includes(risk.level), `${command} should be at least medium under cmd`);
  }
});

test('path guard: inside and outside roots', { skip: process.platform !== 'win32' }, () => {
  const root = 'C:\\Users\\tester\\workspace';
  assert.equal(isPathInside(root, path.join(root, 'src', 'a.txt')), true);
  assert.equal(isPathInside(root, path.join(root, '..', 'secret.txt')), false);
  assert.equal(assertInsideRoots([root], path.join(root, 'src')), root);
  assert.throws(() => assertInsideRoots([root], 'C:\\Windows\\win.ini'), /outside the allowed roots/);
});

test('approval manager: approve once and timeout', async () => {
  const manager = new ApprovalManager({ timeoutMs: 500 });
  const { approval, promise } = manager.create({ kind: 'exec', command: 'Get-Date' });
  assert.equal(manager.list().length, 1);
  manager.decide(approval.approvalId, 'approve', 'test');
  const result = await promise;
  assert.equal(result.decision, 'approve');
  assert.equal(manager.list().length, 0);

  const timed = manager.create({ kind: 'exec', command: 'Get-Date', timeoutMs: 30 });
  const timeoutResult = await timed.promise;
  assert.equal(timeoutResult.decision, 'timeout');
});

test('config: token, roots, and safe updates persist', () => {
  const dir = tempDir('arbiter-config');
  try {
    const config = new Config({ dataDir: dir });
    config.load();
    assert.ok(config.token.length >= 24);
    assert.deepEqual(config.allowedRoots, []);
    assert.deepEqual(config.network.allowHosts, []);
    assert.equal(config.network.maxBytes, 524_288);
    const token = config.token;
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    config.update({
      allowedRoots: [workspace],
      autoApproveReadOnly: true,
      maxConcurrent: 2,
      network: { allowHosts: ['Example.com', '*.Dev.Test'], maxBytes: 1_024, timeoutMs: 5_000, followRedirects: 2 },
    });
    assert.equal(config.autoApproveReadOnly, true);
    assert.equal(config.maxConcurrent, 2);
    assert.deepEqual(config.network.allowHosts, ['example.com', '*.dev.test']);
    assert.equal(config.network.maxBytes, 1_024);
    assert.deepEqual(config.publicConfig().network.allowHosts, ['example.com', '*.dev.test']);

    const reloaded = new Config({ dataDir: dir });
    reloaded.load();
    assert.equal(reloaded.token, token);
    assert.deepEqual(reloaded.allowedRoots, [workspace]);
    assert.equal(reloaded.autoApproveReadOnly, true);
    assert.deepEqual(reloaded.network, {
      allowHosts: ['example.com', '*.dev.test'],
      maxBytes: 1_024,
      timeoutMs: 5_000,
      followRedirects: 2,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: new installs stay rootless until a folder is chosen', async () => {
  const dir = tempDir('arbiter-config-rootless');
  try {
    const config = new Config({ dataDir: dir });
    config.load();
    assert.deepEqual(config.allowedRoots, []);

    const workspace = path.join(dir, 'workspace');
    config.update({ allowedRoots: [workspace] });
    assert.deepEqual(config.allowedRoots, [workspace]);
    config.update({ allowedRoots: [] });
    assert.deepEqual(config.allowedRoots, []);

    const reloaded = new Config({ dataDir: dir });
    reloaded.load();
    assert.deepEqual(reloaded.allowedRoots, []);

    const files = new FileService({ config: reloaded, platform: {}, engine: null, logger: null, audit: null });
    await assert.rejects(() => files.resolve(os.homedir()), (error) => error.code === 'no-roots');
    const engine = new ExecutionEngine({ config: reloaded, platform: {}, logger: null, audit: { tail: () => [] } });
    assert.throws(() => engine.resolveCwd(), /No allowed roots are configured/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: old files without a network section get safe defaults', () => {
  const dir = tempDir('arbiter-config-old');
  try {
    fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ allowedRoots: [path.join(dir, 'workspace')], autoApproveReadOnly: true }),
      'utf8',
    );
    const config = new Config({ dataDir: dir });
    config.load();
    assert.deepEqual(config.allowedRoots, [path.join(dir, 'workspace')]);
    assert.deepEqual(config.network, {
      allowHosts: [],
      maxBytes: 524_288,
      timeoutMs: 20_000,
      followRedirects: 3,
    });
    assert.equal(config.autoApproveReadOnly, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: legacy files without roots do not inherit home-folder access', () => {
  const dir = tempDir('arbiter-config-no-roots');
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ autoApproveReadOnly: true }), 'utf8');
    const config = new Config({ dataDir: dir });
    config.load();
    assert.deepEqual(config.allowedRoots, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: writes with approval, reads back, and blocks traversal', async () => {
  const dir = tempDir('arbiter-files');
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  const auditEntries = [];
  const config = {
    allowedRoots: [root],
    projects: [],
    update() {},
  };
  const engine = {
    requestApproval: async () => ({ decision: 'approve', by: 'test', approvalId: 'test', note: '' }),
  };
  const platform = { openPath: async () => ({ ok: true }) };
  const audit = { append: (entry) => auditEntries.push(entry) };
  const files = new FileService({ config, platform, engine, logger: null, audit });

  try {
    const filePath = path.join(root, 'hello.txt');
    const write = await files.write(filePath, 'hello arbiter');
    assert.equal(write.ok, true);
    const read = await files.read(filePath);
    assert.equal(read.content, 'hello arbiter');

    const list = await files.list(root);
    assert.ok(list.entries.some((entry) => entry.name === 'hello.txt'));

    await assert.rejects(() => files.read(path.join(root, '..', 'outside.txt')), /outside the allowed roots/);
    await assert.rejects(() => files.delete(root), /allowed root/);
    await assert.rejects(() => files.write(path.join(root, '..', 'escape.txt'), 'no'), /outside the allowed roots/);
    assert.ok(auditEntries.some((entry) => entry.event === 'file.file_write' && entry.status === 'success'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: denied write does not touch disk', async () => {
  const dir = tempDir('arbiter-denied');
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  const config = { allowedRoots: [root], projects: [], update() {} };
  const engine = {
    requestApproval: async () => ({ decision: 'deny', by: 'test', approvalId: 'test', note: 'Denied by user' }),
  };
  const files = new FileService({
    config,
    platform: { openPath: async () => ({ ok: true }) },
    engine,
    logger: null,
    audit: { append() {} },
  });
  try {
    const filePath = path.join(root, 'denied.txt');
    const result = await files.write(filePath, 'should not exist');
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redaction: secrets are scrubbed but paths and ids stay readable', () => {
  const entry = redactEntry({
    event: 'exec.requested',
    command: 'curl -H "Authorization: Bearer abcdef123456" https://example.com',
    url: 'https://user:hunter2@example.com/path?token=supersecretvalue',
    cwd: 'C:\\Users\\me\\project',
    path: 'C:\\Users\\me\\project\\file.txt',
    requestId: 'req_0123456789',
    nested: { apiKey: 'sk-abcdefghijklmnopqrstuvwx', note: 'password: swordfish' },
  });
  assert.match(entry.command, /\[REDACTED\]/);
  assert.doesNotMatch(entry.command, /abcdef123456/);
  assert.equal(entry.url, 'https://user:[REDACTED]@example.com/path?token=[REDACTED]');
  assert.equal(entry.cwd, 'C:\\Users\\me\\project');
  assert.equal(entry.path, 'C:\\Users\\me\\project\\file.txt');
  assert.equal(entry.requestId, 'req_0123456789');
  assert.doesNotMatch(entry.nested.apiKey, /sk-abcdefghijklmnopqrstuvwx/);
  assert.match(entry.nested.note, /\[REDACTED\]/);
  assert.equal(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz012345'), '[REDACTED]');
});

/* ------------------------------------------------------------------ */
/* Audit fixes: #9 symlink/TOCTOU, #12 emergency stdin, #18 screenshot */
/* ------------------------------------------------------------------ */

function approvingFiles(root) {
  return new FileService({
    config: { allowedRoots: [root], projects: [], update() {} },
    platform: { openPath: async () => ({ ok: true }) },
    engine: {
      requestApproval: async () => ({ decision: 'approve', by: 'test', approvalId: 'test', note: '' }),
    },
    logger: null,
    audit: { append() {} },
  });
}

function makeDirLink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(error.code)) return false;
    throw error;
  }
}

function removeLink(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch {
    fs.rmSync(linkPath, { recursive: false, force: true });
  }
}

function fakeSession(sessionId) {
  return {
    sessionId,
    finished: false,
    status: 'running',
    lastActivityAt: Date.now(),
    timers: [],
    child: { stdin: { destroyed: false, write() {} } },
  };
}

function makeSessionManager({ engaged = false, reason = null } = {}) {
  return new SessionManager({
    config: { maxSessions: 3, maxSessionMs: 60_000, maxOutputBytes: 64_000, sessionIdleTimeoutMs: 0 },
    platform: { killTree() {} },
    engine: { emergency: { engaged, reason }, resolveCwd: (value) => value || process.cwd() },
    logger: null,
    audit: { append() {} },
  });
}

test('system service: screenshot approval is not marked read-only', async () => {
  const dir = tempDir('arbiter-shot');
  try {
    let approval = null;
    const system = new SystemService({
      config: { tmpDir: dir },
      platform: {},
      engine: {
        requestApproval: async (payload) => {
          approval = payload;
          return { decision: 'deny', by: 'test', note: 'Denied by test', approvalId: 'ap_shot' };
        },
      },
      logger: null,
      audit: { append() {} },
    });

    const result = await system.screenshot({ opId: 'op_shot' });
    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.equal(approval.kind, 'screenshot');
    assert.equal(approval.risk.level, 'medium');
    assert.equal(approval.risk.readOnly, false);
    assert.ok(approval.risk.tags.includes('privacy'));
    assert.ok(approval.risk.reasons.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sessions: emergency stop refuses stdin but still allows stopping terminals', () => {
  const sessions = makeSessionManager({ engaged: true, reason: 'Test emergency' });
  const session = fakeSession('term_test');
  sessions.sessions.set('term_test', session);

  const write = sessions.write('term_test', 'dir');
  assert.equal(write.ok, false);
  assert.equal(write.reason, 'emergency-stop');
  assert.match(write.message, /Test emergency/);

  const stop = sessions.stop('term_test', 'user', 'Emergency cleanup');
  assert.equal(stop.ok, true);
  assert.equal(session.status, 'stopping');
  assert.equal(session.stopBy, 'user');
});

test('sessions: write validates input and still writes stdin when allowed', () => {
  const sessions = makeSessionManager();
  assert.equal(sessions.write('', 'x').reason, 'invalid-session');
  assert.equal(sessions.write('term_missing', 'x').reason, 'not-found');

  const chunks = [];
  const session = fakeSession('term_ok');
  session.child.stdin.write = (chunk) => chunks.push(chunk);
  sessions.sessions.set('term_ok', session);

  assert.equal(sessions.write('term_ok', '').reason, 'empty');
  assert.equal(sessions.write('term_ok', 42).reason, 'empty');
  assert.equal(sessions.write('term_ok', 'x'.repeat(64 * 1024 + 1)).reason, 'too-large');
  assert.deepEqual(chunks, []);

  const ok = sessions.write('term_ok', 'hello');
  assert.equal(ok.ok, true);
  assert.deepEqual(chunks, ['hello\n']);
});

test('file service: write refuses a symlinked or junctioned target', async (t) => {
  const dir = tempDir('arbiter-write-link');
  const root = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    const link = path.join(root, 'link');
    if (!makeDirLink(outside, link)) {
      t.skip('directory links are not permitted in this environment');
      return;
    }
    const files = approvingFiles(root);

    await assert.rejects(() => files.write(link, 'pwned'), /symbolic link/);
    await assert.rejects(
      () => files.write(path.join(link, 'escape.txt'), 'pwned'),
      /outside the allowed roots/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'escape.txt')), false);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: write re-checks the target after approval (TOCTOU)', async (t) => {
  const dir = tempDir('arbiter-write-race');
  const root = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    const probe = path.join(dir, 'probe-link');
    const canLink = makeDirLink(outside, probe);
    if (canLink) removeLink(probe);

    const target = path.join(root, 'target.txt');
    fs.writeFileSync(target, 'original');
    const files = new FileService({
      config: { allowedRoots: [root], projects: [], update() {} },
      platform: { openPath: async () => ({ ok: true }) },
      engine: {
        requestApproval: async () => {
          fs.rmSync(target, { force: true });
          assert.equal(makeDirLink(outside, target), true);
          return { decision: 'approve', by: 'test', approvalId: 'test', note: '' };
        },
      },
      logger: null,
      audit: { append() {} },
    });

    if (!canLink) {
      t.skip('directory links are not permitted in this environment');
      return;
    }

    await assert.rejects(() => files.write(target, 'pwned'), /symbolic link/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('.arbiter-')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: copy refuses a symlinked directory source', async (t) => {
  const dir = tempDir('arbiter-copy-link');
  const root = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  try {
    const link = path.join(root, 'linked-folder');
    if (!makeDirLink(outside, link)) {
      t.skip('directory links are not permitted in this environment');
      return;
    }
    const files = approvingFiles(root);
    await assert.rejects(
      () => files.copy(link, path.join(root, 'copied-folder')),
      /symbolic link/,
    );
    assert.equal(fs.existsSync(path.join(root, 'copied-folder')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: copy re-checks a source swapped to a link after approval', async (t) => {
  const dir = tempDir('arbiter-copy-race');
  const root = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  try {
    const probe = path.join(dir, 'probe-link');
    const canLink = makeDirLink(outside, probe);
    if (canLink) removeLink(probe);

    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'copied.txt');
    fs.writeFileSync(source, 'original');
    const files = new FileService({
      config: { allowedRoots: [root], projects: [], update() {} },
      platform: { openPath: async () => ({ ok: true }) },
      engine: {
        requestApproval: async () => {
          fs.rmSync(source, { force: true });
          assert.equal(makeDirLink(outside, source), true);
          return { decision: 'approve', by: 'test', approvalId: 'test', note: '' };
        },
      },
      logger: null,
      audit: { append() {} },
    });

    if (!canLink) {
      t.skip('directory links are not permitted in this environment');
      return;
    }

    await assert.rejects(() => files.copy(source, destination), /symbolic link/);
    assert.equal(fs.existsSync(destination), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('file service: atomic write replaces content and leaves no temp files', async () => {
  const dir = tempDir('arbiter-atomic');
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  try {
    const files = approvingFiles(root);
    const target = path.join(root, 'atomic.txt');
    assert.equal((await files.write(target, 'v1')).ok, true);
    assert.equal((await files.write(target, 'v2')).ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'v2');
    assert.equal(
      fs.readdirSync(root).some((name) => name.startsWith('.arbiter-') && name.endsWith('.tmp')),
      false,
    );

    const nested = path.join(root, 'a', 'b', 'nested.txt');
    assert.equal((await files.write(nested, 'nested', { createDirs: true })).ok, true);
    assert.equal(fs.readFileSync(nested, 'utf8'), 'nested');

    const source = path.join(root, 'source.txt');
    const copied = path.join(root, 'copy.txt');
    fs.writeFileSync(source, 'copy me');
    assert.equal((await files.copy(source, copied)).ok, true);
    assert.equal(fs.readFileSync(copied, 'utf8'), 'copy me');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* WebSocket boundary: emergency gate + session.write validation       */
/* ------------------------------------------------------------------ */

const WS_TOKEN = 'unit-test-pairing-token-0123456789';

function wsHarness({ engaged = false, reason = null } = {}) {
  const calls = [];
  const engine = {
    on() {},
    off() {},
    getEmergencyState: () => ({ engaged, reason }),
    listApprovals: () => [],
    listRuns: () => [],
    listSessions: () => [],
    getRecent: () => [],
    stats: () => ({ terminals: 0 }),
    sessionWrite: (sessionId, data) => {
      calls.push({ op: 'write', sessionId, data });
      return { ok: true, sessionId };
    },
    sessionStop: (sessionId) => {
      calls.push({ op: 'stop', sessionId });
      return { ok: true, sessionId, status: 'stopping' };
    },
    sessionOutput: (sessionId) => {
      calls.push({ op: 'output', sessionId });
      return null;
    },
  };
  const server = http.createServer();
  const wsServer = createWsServer({
    server,
    config: { token: WS_TOKEN, publicConfig: () => ({ port: 0 }) },
    engine,
    files: {},
    system: null,
    adapter: { capabilities: ['powershell'] },
    audit: { append() {} },
    logger: null,
    getPort: () => server.address().port,
  });
  return { calls, engine, server, wsServer };
}

async function wsConnect({ port, token = WS_TOKEN, role = 'extension' }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString('utf8'));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  });
  // Auth failures close the socket from the server side; never let a late
  // socket error become an unhandled exception in the test runner.
  ws.on('error', () => {});
  const next = (timeoutMs = 3_000) =>
    new Promise((resolve, reject) => {
      if (queue.length) {
        resolve(queue.shift());
        return;
      }
      const timer = setTimeout(() => reject(new Error('timed out waiting for a websocket message')), timeoutMs);
      waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, role, token, clientId: 'unit-ws' }));
  const hello = await next();
  return { ws, next, hello };
}

async function withWsHarness(options, run) {
  const harness = wsHarness(options);
  await new Promise((resolve, reject) => {
    harness.server.once('error', reject);
    harness.server.listen(0, '127.0.0.1', resolve);
  });
  const port = harness.server.address().port;
  let client = null;
  try {
    await run({ ...harness, port, connect: (extra) => wsConnect({ port, ...extra }).then((made) => (client = made)) });
  } finally {
    try { client?.ws.close(); } catch { /* ignore */ }
    harness.wsServer.close();
    await new Promise((resolve) => harness.server.close(resolve));
  }
}

test('websocket: session.write is refused while emergency stop is engaged', async () => {
  await withWsHarness({ engaged: true, reason: 'Test emergency' }, async ({ calls, connect }) => {
    const client = await connect();
    assert.equal(client.hello.type, 'hello.ok');
    assert.equal(client.hello.emergency.engaged, true);

    client.ws.send(JSON.stringify({ type: 'session.write', opId: 'op_1', sessionId: 'term_1', data: 'dir' }));
    const blocked = await client.next();
    assert.equal(blocked.type, 'session.write.result');
    assert.equal(blocked.opId, 'op_1');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'emergency-stop');
    assert.match(blocked.message, /Test emergency/);
    assert.deepEqual(calls, [], 'engine.sessionWrite must not be reached');

    // Stopping stays allowed so terminals can still be torn down.
    client.ws.send(JSON.stringify({ type: 'session.stop', sessionId: 'term_1', reason: 'cleanup' }));
    const stopped = await client.next();
    assert.equal(stopped.type, 'session.stop.result');
    assert.equal(stopped.ok, true);
    assert.deepEqual(calls, [{ op: 'stop', sessionId: 'term_1' }]);
  });
});

test('websocket: session.write validates sessionId and data', async () => {
  await withWsHarness({}, async ({ calls, connect }) => {
    const client = await connect();
    assert.equal(client.hello.type, 'hello.ok');

    client.ws.send(JSON.stringify({ type: 'session.write', data: 'dir' }));
    const noSession = await client.next();
    assert.equal(noSession.type, 'error');
    assert.equal(noSession.code, 'bad-session');

    client.ws.send(JSON.stringify({ type: 'session.write', sessionId: '  ', data: 'dir' }));
    assert.equal((await client.next()).code, 'bad-session');

    client.ws.send(JSON.stringify({ type: 'session.write', sessionId: 'term_1', data: 42 }));
    assert.equal((await client.next()).code, 'bad-data');

    client.ws.send(JSON.stringify({ type: 'session.write', sessionId: 'term_1', data: 'x'.repeat(64 * 1024 + 1) }));
    const tooLarge = await client.next();
    assert.equal(tooLarge.code, 'bad-data');
    assert.match(tooLarge.message, /limited to/);

    client.ws.send(JSON.stringify({ type: 'session.write', sessionId: 'term_1', data: 'echo hi' }));
    const written = await client.next();
    assert.equal(written.type, 'session.write.result');
    assert.equal(written.ok, true);
    assert.deepEqual(calls, [{ op: 'write', sessionId: 'term_1', data: 'echo hi' }]);

    // Unknown terminals surface as a structured error, not a crash.
    client.ws.send(JSON.stringify({ type: 'session.output', sessionId: 'term_missing' }));
    const missing = await client.next();
    assert.equal(missing.code, 'session-not-found');
  });
});

test('websocket: hello rejects a wrong pairing token', async () => {
  await withWsHarness({}, async ({ connect }) => {
    const client = await connect({ token: 'wrong-token-that-is-long-enough' });
    assert.equal(client.hello.type, 'hello.error');
    assert.equal(client.hello.code, 'bad-token');
  });
});

/* ------------------------------------------------------------------ */
/* http.fetch: bounded, SSRF-guarded network access                    */
/* ------------------------------------------------------------------ */

async function startLocalHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  return { server, origin, close };
}

function engineTestConfig(root, overrides = {}) {
  return {
    allowedRoots: [root],
    projects: [],
    autoApproveReadOnly: false,
    blockCritical: true,
    notifications: false,
    defaultTimeoutMs: 5_000,
    maxTimeoutMs: 10_000,
    approvalTimeoutMs: 1_000,
    maxConcurrent: 4,
    maxOutputBytes: 200_000,
    maxSessions: 2,
    maxSessionMs: 60_000,
    sessionIdleTimeoutMs: 0,
    network: { allowHosts: [], maxBytes: 524_288, timeoutMs: 20_000, followRedirects: 3 },
    ...overrides,
  };
}

function makeTestEngine({ root, config = {} } = {}) {
  const auditEntries = [];
  const spawns = [];
  const platform = {
    capabilities: ['powershell', 'node', 'http'],
    buildSpawn(runtime, command, options) {
      spawns.push({ runtime, command, options });
      return { file: process.execPath, args: ['-e', 'process.stdout.write("ok")'] };
    },
    spawnOptions(cwd) {
      return {
        cwd,
        env: { ...process.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      };
    },
    killTree() {},
    notify: async () => {},
  };
  const engine = new ExecutionEngine({
    config: engineTestConfig(root, config),
    platform,
    logger: null,
    audit: {
      append: (entry) => auditEntries.push(entry),
      tail: () => [],
    },
  });
  return { engine, auditEntries, spawns };
}

test('http fetch: GET success, selected headers, and text body', async () => {
  const local = await startLocalHttpServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      etag: '"v1"',
      'set-cookie': 'session=secret',
      'x-hidden': 'nope',
    });
    res.end('{"hello":"world"}');
  });
  try {
    const result = await runHttpFetch(
      { url: `${local.origin}/data.json`, method: 'GET' },
      { testAllowedOrigins: [local.origin], timeoutMs: 3_000 },
    );
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(result.body, '{"hello":"world"}');
    assert.equal(result.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(result.headers.etag, '"v1"');
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers['x-hidden'], undefined);
    assert.equal(result.url, `${local.origin}/data.json`);
  } finally {
    await local.close();
  }
});

test('http fetch: 404 is not ok and binary bodies are summarized', async () => {
  const local = await startLocalHttpServer((req, res) => {
    if (req.url === '/binary') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from([0, 1, 2, 3]));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  try {
    const missing = await runHttpFetch(
      { url: `${local.origin}/missing`, method: 'GET' },
      { testAllowedOrigins: [local.origin] },
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
    assert.equal(missing.body, 'missing');

    const binary = await runHttpFetch(
      { url: `${local.origin}/binary`, method: 'GET' },
      { testAllowedOrigins: [local.origin] },
    );
    assert.equal(binary.ok, true);
    assert.match(binary.body, /binary response: 4 bytes/);
  } finally {
    await local.close();
  }
});

test('http fetch: maxBytes truncates the body', async () => {
  const local = await startLocalHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('x'.repeat(2_000));
  });
  try {
    const result = await runHttpFetch(
      { url: `${local.origin}/large`, method: 'GET' },
      { testAllowedOrigins: [local.origin], maxBytes: 50 },
    );
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.equal(result.body.length, 50);
  } finally {
    await local.close();
  }
});

test('http fetch: follows redirects and re-validates every hop', async () => {
  const local = await startLocalHttpServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/private') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('final');
  });
  try {
    const followed = await runHttpFetch(
      { url: `${local.origin}/start`, method: 'GET' },
      { testAllowedOrigins: [local.origin], followRedirects: 3 },
    );
    assert.equal(followed.ok, true);
    assert.equal(followed.body, 'final');
    assert.equal(followed.url, `${local.origin}/final`);

    const blocked = await runHttpFetch(
      { url: `${local.origin}/private`, method: 'GET' },
      { testAllowedOrigins: [local.origin], followRedirects: 3 },
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /private or local|allowlist/);
  } finally {
    await local.close();
  }
});

test('http fetch: host allowlist matches exact hosts and rejects others', async () => {
  const local = await startLocalHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('allowed');
  });
  try {
    const matched = await runHttpFetch(
      { url: `${local.origin}/`, method: 'GET' },
      { testAllowedOrigins: [local.origin], allowHosts: ['127.0.0.1'] },
    );
    assert.equal(matched.ok, true);
    assert.equal(matched.body, 'allowed');

    const missed = await runHttpFetch(
      { url: `${local.origin}/`, method: 'GET' },
      { testAllowedOrigins: [local.origin], allowHosts: ['example.com', '*.internal.test'] },
    );
    assert.equal(missed.ok, false);
    assert.match(missed.error, /allowlist/);
  } finally {
    await local.close();
  }
});

test('http fetch: rejects loopback, private, metadata, and unsafe URLs', async () => {
  const cases = [
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/',
    'http://localhost/',
    'http://example.com:8080/',
  ];
  for (const url of cases) {
    const result = await runHttpFetch({ url, method: 'GET' }, { timeoutMs: 1_000 });
    assert.equal(result.ok, false, `${url} should be rejected`);
    assert.ok(result.error, `${url} should explain the rejection`);
  }
  for (const url of ['file:///etc/passwd', 'http://user:pass@example.com/']) {
    const result = await runHttpFetch({ url, method: 'GET' }, { timeoutMs: 1_000 });
    assert.equal(result.ok, false, `${url} should be rejected`);
  }
});

test('http fetch: POST body is sent and GET bodies are rejected', async () => {
  const local = await startLocalHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
  try {
    const posted = await runHttpFetch(
      {
        url: `${local.origin}/submit`,
        method: 'POST',
        headers: { 'content-type': 'application/json', Accept: 'application/json' },
        body: '{"name":"arbiter"}',
      },
      { testAllowedOrigins: [local.origin] },
    );
    assert.equal(posted.ok, true);
    assert.deepEqual(JSON.parse(posted.body), { method: 'POST', body: '{"name":"arbiter"}' });

    const rejected = await runHttpFetch(
      { url: `${local.origin}/submit`, method: 'GET', body: 'nope' },
      { testAllowedOrigins: [local.origin] },
    );
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /body/i);
  } finally {
    await local.close();
  }
});

test('http fetch: forbidden request headers are rejected', async () => {
  const result = await runHttpFetch(
    { url: 'https://example.com/', method: 'GET', headers: { Host: 'evil.example' } },
    { timeoutMs: 1_000 },
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /header/i);
});

test('http fetch: a slow server times out', async () => {
  const local = await startLocalHttpServer((req, res) => {
    setTimeout(() => {
      if (!res.destroyed) res.end('late');
    }, 1_000);
  });
  try {
    const result = await runHttpFetch(
      { url: `${local.origin}/slow`, method: 'GET' },
      { testAllowedOrigins: [local.origin], timeoutMs: 50 },
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /timed out/i);
  } finally {
    await local.close();
  }
});

/* ------------------------------------------------------------------ */
/* Access modes                                                        */
/* ------------------------------------------------------------------ */

test('access modes: read denies mutations and runs read-only commands', async () => {
  const root = tempDir('arbiter-access');
  try {
    const { engine, spawns } = makeTestEngine({ root });

    const denied = await engine.submitExec({
      requestId: 'req_read_deny',
      runtime: 'powershell',
      command: 'Set-Content out.txt hello',
      access: 'read',
    });
    assert.equal(denied.ack.type, 'exec.denied');
    assert.equal(denied.ack.reason, 'read-only');
    assert.match(denied.ack.message, /Read-only mode blocks commands that can change your PC/);
    assert.equal((await denied.completion).status, 'denied');
    assert.equal(spawns.length, 0);

    const critical = await engine.submitExec({
      requestId: 'req_read_critical',
      runtime: 'powershell',
      command: 'Stop-Computer',
      access: 'read',
    });
    assert.equal(critical.ack.type, 'exec.denied');
    assert.equal(critical.ack.reason, 'read-only');
    assert.equal((await critical.completion).status, 'denied');
    assert.equal(spawns.length, 0);

    const allowed = await engine.submitExec({
      requestId: 'req_read_ok',
      runtime: 'powershell',
      command: 'Get-Date',
      access: 'read',
    });
    assert.equal(allowed.ack.type, 'exec.queued');
    assert.equal(allowed.ack.status, 'approved');
    assert.equal(allowed.ack.approvalId, null);
    const result = await allowed.completion;
    assert.equal(result.status, 'exited');
    assert.equal(result.code, 0);
    assert.equal(spawns.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('access modes: full auto-approves but still blocks critical commands', async () => {
  const root = tempDir('arbiter-access-full');
  try {
    const { engine, auditEntries, spawns } = makeTestEngine({ root });

    const normal = await engine.submitExec({
      requestId: 'req_full_ok',
      runtime: 'powershell',
      command: 'Set-Content out.txt hello',
      access: 'full',
    });
    assert.equal(normal.ack.type, 'exec.queued');
    assert.equal(normal.ack.status, 'approved');
    const result = await normal.completion;
    assert.equal(result.code, 0);
    assert.equal(spawns.length, 1);
    assert.ok(auditEntries.some(
      (entry) => entry.event === 'exec.auto_approved' && entry.reason === 'Full access mode',
    ));

    const critical = await engine.submitExec({
      requestId: 'req_full_critical',
      runtime: 'powershell',
      command: 'Format-Volume -DriveLetter D',
      access: 'full',
    });
    assert.equal(critical.ack.type, 'exec.denied');
    assert.equal(critical.ack.reason, 'blocked-critical');
    assert.equal(spawns.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('access modes: unknown values fall back to ask', async () => {
  const root = tempDir('arbiter-access-unknown');
  try {
    const { engine, spawns } = makeTestEngine({ root });
    const queued = await engine.submitExec({
      requestId: 'req_unknown_access',
      runtime: 'powershell',
      command: 'Set-Content out.txt hello',
      access: 'super-full',
    });
    assert.equal(queued.ack.type, 'exec.queued');
    assert.equal(queued.ack.status, 'pending_approval');
    assert.ok(queued.ack.approvalId);
    assert.equal(spawns.length, 0);

    engine.decideApproval(queued.ack.approvalId, 'deny', 'test');
    const result = await queued.completion;
    assert.equal(result.status, 'denied');
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('access modes: read denies session.start before spawning', async () => {
  const root = tempDir('arbiter-access-session');
  try {
    const { engine, spawns } = makeTestEngine({ root });
    const denied = await engine.submitSessionStart({
      requestId: 'req_session_read',
      runtime: 'powershell',
      command: 'dir',
      access: 'read',
    });
    assert.equal(denied.ack.type, 'session.denied');
    assert.equal(denied.ack.reason, 'read-only');
    assert.match(denied.ack.message, /Read-only mode blocks terminal sessions/);
    assert.equal((await denied.completion).status, 'denied');
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* HTTP runtime lifecycle                                              */
/* ------------------------------------------------------------------ */

test('http runtime: shares the exec lifecycle and maps status to exit code', async () => {
  const root = tempDir('arbiter-http-run');
  try {
    const { engine } = makeTestEngine({ root });
    const events = [];
    engine.on('event', (event) => events.push(event));

    engine.runHttpTask = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/plain', etag: '"v2"' },
      body: 'hello',
      truncated: false,
      url: 'https://example.com/data',
      error: null,
    });

    const request = {
      requestId: 'req_http_ok',
      runtime: 'http',
      command: 'GET https://example.com/data',
      access: 'full',
      fetch: { url: 'https://example.com/data', method: 'GET', headers: {}, body: null },
    };
    const queued = await engine.submitExec(request);
    assert.equal(queued.ack.type, 'exec.queued');
    assert.equal(queued.ack.status, 'approved');
    const result = await queued.completion;
    assert.equal(result.code, 0);

    const output = events
      .filter((event) => event.type === 'exec.output' && event.requestId === 'req_http_ok')
      .map((event) => event.data)
      .join('');
    assert.match(output, /HTTP 200 OK/);
    assert.match(output, /content-type: text\/plain/);
    assert.match(output, /hello/);
    const started = events.find((event) => event.type === 'exec.started' && event.requestId === 'req_http_ok');
    assert.equal(started.runtime, 'http');
    const exit = events.find((event) => event.type === 'exec.exit' && event.requestId === 'req_http_ok');
    assert.equal(exit.code, 0);

    engine.runHttpTask = async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: { 'content-type': 'text/plain' },
      body: 'missing',
      truncated: false,
      url: 'https://example.com/missing',
      error: null,
    });
    const notFound = await engine.submitExec({
      ...request,
      requestId: 'req_http_404',
      command: 'GET https://example.com/missing',
      fetch: { url: 'https://example.com/missing', method: 'GET', headers: {}, body: null },
    });
    const failed = await notFound.completion;
    assert.equal(failed.code, 1);
    const stderr = events
      .filter((event) => event.type === 'exec.output' && event.requestId === 'req_http_404' && event.stream === 'stderr')
      .map((event) => event.data)
      .join('');
    assert.match(stderr, /HTTP 404/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('http runtime: read mode allows GET and denies POST', async () => {
  const root = tempDir('arbiter-http-read');
  try {
    const { engine, spawns } = makeTestEngine({ root });
    let calls = 0;
    engine.runHttpTask = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {},
        body: 'ok',
        truncated: false,
        url: 'https://example.com/',
        error: null,
      };
    };

    const get = await engine.submitExec({
      requestId: 'req_http_read_get',
      runtime: 'http',
      command: 'GET https://example.com/',
      access: 'read',
      fetch: { url: 'https://example.com/', method: 'GET', headers: {}, body: null },
    });
    assert.equal(get.ack.status, 'approved');
    assert.equal((await get.completion).code, 0);
    assert.equal(calls, 1);

    const post = await engine.submitExec({
      requestId: 'req_http_read_post',
      runtime: 'http',
      command: 'POST https://example.com/',
      access: 'read',
      fetch: { url: 'https://example.com/', method: 'POST', headers: {}, body: 'x' },
    });
    assert.equal(post.ack.type, 'exec.denied');
    assert.equal(post.ack.reason, 'read-only');
    assert.equal(calls, 1);
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('http runtime: validates input, parses command fallback, and titles approvals by host', async () => {
  const root = tempDir('arbiter-http-submit');
  try {
    const { engine, spawns } = makeTestEngine({ root });
    // The HTTP runtime is built into Node, so it must not depend on a shell probe.
    engine.platform.capabilities = ['powershell'];

    const invalid = await engine.submitExec({
      requestId: 'req_http_invalid',
      runtime: 'http',
      command: 'GET',
      access: 'ask',
    });
    assert.equal(invalid.ack.type, 'exec.denied');
    assert.equal(invalid.ack.reason, 'invalid');

    const traversal = await engine.submitExec({
      requestId: 'req_http_traversal',
      runtime: 'http',
      command: 'GET',
      access: 'ask',
      fetch: { url: 'file:///etc/passwd', method: 'GET' },
    });
    assert.equal(traversal.ack.type, 'exec.denied');
    assert.equal(traversal.ack.reason, 'invalid');

    const queued = await engine.submitExec({
      requestId: 'req_http_fallback',
      runtime: 'http',
      command: 'POST https://example.com/api',
      access: 'ask',
    });
    assert.equal(queued.ack.type, 'exec.queued');
    assert.equal(queued.ack.status, 'pending_approval');
    const approval = engine.listApprovals().find((item) => item.requestId === 'req_http_fallback');
    assert.ok(approval);
    assert.equal(approval.title, 'Fetch example.com');
    assert.equal(approval.command, 'POST https://example.com/api');
    assert.equal(approval.risk.level, 'medium');
    assert.deepEqual(approval.risk.tags, ['network']);

    engine.decideApproval(queued.ack.approvalId, 'deny', 'test');
    const result = await queued.completion;
    assert.equal(result.status, 'denied');
    assert.equal(spawns.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
