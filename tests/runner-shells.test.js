import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SessionRegistry,
  availableShells,
  findExecutable,
  navigateTarget,
} from '../src/runner/session.js';
import { decide } from '../src/runner/policy.js';

const IS_WIN = process.platform === 'win32';

function tempDir(prefix = 'arbiter-shells-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
  return dir;
}

function hasCommand(name) {
  try {
    return spawnSync(IS_WIN ? 'where.exe' : 'which', [name], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

function makeConfig(root) {
  return {
    runner: {
      defaultTimeoutMs: 10_000,
      maxTimeoutMs: 20_000,
      signalGraceMs: 500,
      maxSessions: 4,
    },
    runnerSessionDir: path.join(root, 'sessions'),
    runnerSpillDir: path.join(root, 'spill'),
  };
}

const SHELL = IS_WIN ? (hasCommand('powershell.exe') ? 'powershell' : 'cmd') : 'bash';
const SHELL_AVAILABLE = IS_WIN ? hasCommand('powershell.exe') || hasCommand('cmd.exe') : hasCommand('bash');

function cdFor(shell, target) {
  if (shell === 'cmd') return `cd /d "${target}"`;
  if (shell === 'bash') return `cd "${target}"`;
  return `Set-Location -LiteralPath '${target.replace(/'/g, "''")}'`;
}

test('platform shell detection is PATH-based and candidate-only', () => {
  assert.ok(findExecutable('node', process.platform), 'node must be on PATH');
  const shells = availableShells();
  assert.ok(Array.isArray(shells));
  if (IS_WIN) {
    assert.ok(shells.includes('powershell') || shells.includes('cmd'));
    assert.ok(!shells.includes('bash') || findExecutable('bash', 'win32'));
  } else {
    for (const shell of shells) assert.ok(['bash', 'sh', 'zsh'].includes(shell));
    assert.ok(shells.length > 0, 'a POSIX host should expose at least sh');
  }
});

test('navigateTarget tracks simple moves and refuses ambiguous ones', () => {
  const root = tempDir();
  const child = path.join(root, 'sub');
  fs.mkdirSync(child);

  assert.equal(navigateTarget(`cd "${child}"`, 'bash', root), child);
  assert.equal(navigateTarget('cd sub', 'bash', root), child);
  assert.equal(navigateTarget(`cd 'sub'`, 'bash', root), child);
  assert.equal(navigateTarget('cd sub; ls', 'bash', root), null);
  assert.equal(navigateTarget('cd sub && make', 'bash', root), null);
  assert.equal(navigateTarget('cd missing-dir', 'bash', root), null);
  assert.equal(navigateTarget('$env:HOME', 'bash', root), null);
  assert.equal(navigateTarget('Get-ChildItem', 'powershell', root), null);
  assert.equal(navigateTarget(`Set-Location -LiteralPath '${child}'`, 'powershell', root), child);
  assert.equal(navigateTarget(`cd /d "${child}"`, 'cmd', root), child);
  // A vehicle for relative navigation must stay inside the resolved base.
  assert.equal(navigateTarget('cd ..', 'bash', child), root);
});

test('read mode allows POSIX inspection commands', () => {
  const allowed = [
    'ls -la',
    'cat README.md',
    'grep -rn "needle" src',
    'wc -l file.txt',
    'stat file.txt',
    'ps aux',
    'ss -ltn',
    'git status --short',
    'git branch -a',
    'git remote -v',
    'git config --get user.name',
    'sort file.txt',
    'uname -a',
    'df -h',
  ];
  for (const command of allowed) {
    const result = decide({ command, shell: 'bash', mode: 'read' });
    assert.equal(result.allowed, true, `${command} should be allowed in read mode: ${result.reason}`);
  }
});

test('read mode fails closed on write-capable flags and mutations', () => {
  const denied = [
    'find . -delete',
    'find . -exec rm {} \\;',
    'sort -o out.txt in.txt',
    'tree -o tree.txt',
    'date -s "2020-01-01"',
    'hostname -F /tmp/name',
    'git branch -D main',
    'git branch feature-x',
    'git remote add origin https://example.com/x.git',
    'git show --output=log.txt HEAD',
    'npm test',
    'mkdir new-dir',
    'tee out.txt',
    'sed -i s/a/b/ file.txt',
  ];
  for (const command of denied) {
    const result = decide({ command, shell: 'bash', mode: 'read' });
    assert.equal(result.allowed, false, `${command} must be denied in read mode`);
    assert.equal(result.reason, 'read-only', `unexpected reason for ${command}: ${result.reason}`);
  }
});

test('a lone cd updates the reported session cwd', { skip: !SHELL_AVAILABLE }, async () => {
  const root = tempDir();
  const registry = new SessionRegistry({ config: makeConfig(root), logger: null });
  const info = await registry.create({ shell: SHELL });
  const session = registry.get(info.session_id);
  try {
    const target = tempDir('arbiter-shells-target-');
    const result = await session.exec({ command: cdFor(SHELL, target), timeoutMs: 10_000 });
    assert.equal(result.exit_code, 0);
    assert.equal(path.resolve(session.cwd), path.resolve(target));
    const snapshot = await session.snapshot();
    assert.equal(path.resolve(snapshot.cwd), path.resolve(target));
  } finally {
    await registry.kill(session.id, { graceMs: 300 });
  }
});
