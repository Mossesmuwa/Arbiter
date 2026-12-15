import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectDoctorReport, formatDoctorReport, doctorExitCode, nodeIsSupported } from '../src/doctor.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const fakePlatform = (caps, def) => ({ capabilities: caps, defaultRuntime: def });
const fakeConfig = (extra = {}) => ({
  configPath: '/tmp/x/config.json', token: 'secret-token-value', allowedRoots: [], port: 1, defaultAccess: 'ask', ...extra,
});
const noService = async () => { throw new Error('refused'); };

test('doctor: node version gate', () => {
  assert.equal(nodeIsSupported('20.11.0'), true);
  assert.equal(nodeIsSupported('22.1.0'), true);
  assert.equal(nodeIsSupported('20.10.9'), false);
  assert.equal(nodeIsSupported('18.19.0'), false);
});

test('doctor: healthy machine reports ok, warns about missing roots, never prints the token', async () => {
  const checks = await collectDoctorReport({
    config: fakeConfig(), platform: fakePlatform(['bash', 'node'], 'bash'), rootDir: ROOT,
    appVersion: '9.9.9', platformName: 'linux', fetchImpl: noService,
  });
  const text = formatDoctorReport(checks);
  assert.match(text, /✓ Default shell: bash/);
  assert.match(text, /! No allowed folders yet/);
  assert.match(text, /! Service is not running on port 1/);
  assert.doesNotMatch(text, /secret-token-value/);
  assert.equal(doctorExitCode(checks), 0);
});

test('doctor: a missing shell or old node is a failure with a fix', async () => {
  const checks = await collectDoctorReport({
    config: fakeConfig(), platform: fakePlatform([], 'bash'), rootDir: ROOT,
    appVersion: '1', platformName: 'linux', nodeVersion: '18.0.0', fetchImpl: noService,
  });
  const text = formatDoctorReport(checks);
  assert.match(text, /✗ Node\.js 18\.0\.0 is too old/);
  assert.match(text, /✗ No command runtime found/);
  assert.match(text, /sudo apt install bash/);
  assert.equal(doctorExitCode(checks), 1);
});

test('doctor: a reachable service and an existing root are reported ok', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-doctor-'));
  try {
    const checks = await collectDoctorReport({
      config: fakeConfig({ allowedRoots: [root], port: 17373 }), platform: fakePlatform(['bash'], 'bash'),
      rootDir: ROOT, appVersion: '1', platformName: 'linux',
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    });
    const text = formatDoctorReport(checks);
    assert.match(text, /✓ 1 allowed folder\b/);
    assert.match(text, /✓ Service is running on 127\.0\.0\.1:17373/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor: the CLI command runs and exits cleanly on a fresh data dir', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-doctor-cli-'));
  try {
    const run = spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), 'doctor', '--data-dir', dataDir, '--port', '1'], {
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Arbiter doctor/);
    assert.match(run.stdout, /Pairing token exists/);
    assert.doesNotMatch(run.stdout, /[0-9a-f]{32}/i, 'the token must not be printed');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
