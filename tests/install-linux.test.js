import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = path.join(ROOT, 'scripts', 'install.sh');
const UNINSTALL = path.join(ROOT, 'scripts', 'uninstall.sh');
const hasBash = spawnSync('bash', ['--version']).status === 0;
const skip = process.platform !== 'linux' || !hasBash ? 'Linux with bash only' : false;

function sandboxHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-install-'));
  const env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    ARBITER_HOME: path.join(home, '.arbiter'),
  };
  return { home, env };
}

function sh(script, args, env) {
  return spawnSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 120_000 });
}

test('install.sh: lifecycle in a throwaway HOME (install, startup entry, uninstall)', { skip }, () => {
  const { home, env } = sandboxHome();
  try {
    const prefix = path.join(home, '.local', 'share', 'arbiter');
    const launcher = path.join(home, '.local', 'bin', 'arbiter');
    // No network, no systemd, no service start: exercise the copy/launcher/startup logic only.
    const installed = sh(INSTALL, ['--allow-root', '--no-deps', '--no-start', '--startup'], env);
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);

    for (const file of ['src/index.js', 'public/index.html', 'package.json', 'dist/arbiter-extension.xpi', 'dist/chromium/manifest.json']) {
      assert.ok(fs.existsSync(path.join(prefix, file)), `${file} is installed`);
    }
    assert.equal(
      fs.readdirSync(path.join(prefix, 'scripts')).filter((name) => name.endsWith('.ps1')).length,
      0,
      'no PowerShell helpers',
    );

    // Reuse the checkout's dependencies instead of hitting the network.
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(prefix, 'node_modules'));
    const version = spawnSync(launcher, ['--version'], { env, encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /^arbiter \d+\.\d+\.\d+/);

    const unit = path.join(home, '.config', 'systemd', 'user', 'arbiter.service');
    const startupFile = fs.existsSync(unit) ? unit : path.join(home, '.config', 'autostart', 'arbiter.desktop');
    const startup = fs.readFileSync(startupFile, 'utf8');
    assert.ok(startup.includes(path.join(prefix, 'src', 'index.js')), 'startup entry points at the installed app');
    assert.ok(startup.includes('--background'));
    assert.equal(fs.statSync(startupFile).mode & 0o077, 0, 'startup entry is private to the user');

    // Data created by a previous run must survive a reinstall and an uninstall.
    fs.mkdirSync(env.ARBITER_HOME, { recursive: true });
    fs.writeFileSync(path.join(env.ARBITER_HOME, 'config.json'), '{"token":"keep-me"}');
    const again = sh(INSTALL, ['--allow-root', '--no-deps', '--no-start'], env);
    assert.equal(again.status, 0, again.stdout + again.stderr);

    const removed = sh(UNINSTALL, [], env);
    assert.equal(removed.status, 0, removed.stdout + removed.stderr);
    assert.ok(!fs.existsSync(prefix), 'app directory removed');
    assert.ok(!fs.existsSync(launcher), 'launcher removed');
    assert.ok(!fs.existsSync(startupFile), 'startup entry removed');
    assert.equal(
      fs.readFileSync(path.join(env.ARBITER_HOME, 'config.json'), 'utf8'),
      '{"token":"keep-me"}',
      'data kept',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install.sh: refuses root without --allow-root and rejects bad options', { skip }, () => {
  const { home, env } = sandboxHome();
  try {
    if (process.getuid?.() === 0) {
      const refused = sh(INSTALL, ['--no-deps', '--no-start'], env);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /refusing to install as root/);
    }
    const bad = sh(INSTALL, ['--definitely-not-an-option'], env);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /unknown option/);
    const danger = sh(INSTALL, ['--allow-root', '--no-deps', '--no-start', '--prefix', home], env);
    assert.notEqual(danger.status, 0);
    assert.match(danger.stderr, /refusing to install into/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('uninstall.sh: --purge removes data and refuses dangerous paths', { skip }, () => {
  const { home, env } = sandboxHome();
  try {
    fs.mkdirSync(env.ARBITER_HOME, { recursive: true });
    fs.writeFileSync(path.join(env.ARBITER_HOME, 'config.json'), '{}');
    const refused = sh(UNINSTALL, ['--prefix', '/'], env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /refusing to remove/);
    const purged = sh(UNINSTALL, ['--purge'], env);
    assert.equal(purged.status, 0, purged.stdout + purged.stderr);
    assert.ok(!fs.existsSync(env.ARBITER_HOME), 'data directory purged');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install.sh (one-line bootstrap): downloads, installs, and cleans up its temp folder', { skip: skip || (spawnSync('git', ['--version']).status === 0 && fs.existsSync(path.join(ROOT, '.git')) ? false : 'needs git and a git checkout') }, () => {
  const { home, env } = sandboxHome();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-bootstrap-tmp-'));
  try {
    const run = spawnSync('bash', [path.join(ROOT, 'install.sh'), '--allow-root', '--no-deps', '--no-start'], {
      env: { ...env, TMPDIR: tmp, ARBITER_URL: `file://${ROOT}`, ARBITER_REF: 'HEAD' },
      encoding: 'utf8', timeout: 180_000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const launcher = path.join(home, '.local', 'bin', 'arbiter');
    assert.ok(fs.existsSync(launcher), 'launcher written');
    assert.match(fs.readFileSync(launcher, 'utf8'), /arbiter doctor/);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the temporary download is removed');
    assert.ok(fs.statSync(launcher).mode & 0o111, 'launcher is executable');
    assert.match(fs.readFileSync(launcher, 'utf8'), /uninstall\)/);
    assert.ok(fs.existsSync(path.join(home, '.local', 'share', 'arbiter', 'src', 'doctor.js')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install.sh: ARBITER_NO_SYSTEMD forces XDG autostart and never leaves a half-enabled unit', { skip }, () => {
  const { home, env } = sandboxHome();
  try {
    const result = sh(INSTALL, ['--allow-root', '--no-deps', '--no-start', '--startup'], { ...env, ARBITER_NO_SYSTEMD: '1' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(fs.existsSync(path.join(home, '.config', 'autostart', 'arbiter.desktop')), 'autostart entry written');
    assert.ok(!fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'arbiter.service')), 'no systemd unit');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
