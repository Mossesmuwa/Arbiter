/* Security-focused tests for the runner audit chain, policy and metrics. */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RunnerAudit, MAX_LINE_BYTES } from '../src/runner/audit.js';
import {
  decide,
  checkProfile,
  classify,
  redactText,
  markProvenance,
  describePolicy,
  PROVENANCE,
} from '../src/runner/policy.js';
import { RunnerMetrics } from '../src/runner/metrics.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const SAMPLE_TS = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function makeAudit(dir, name = 'runner-audit.jsonl') {
  return new RunnerAudit(path.join(dir, name), { logger: silent, clock: () => SAMPLE_TS });
}

async function dispose(t, audit, dir) {
  t.after(async () => {
    await audit.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

/* ------------------------------------------------------------------ audit -- */

test('audit: appends a hash chain, pages replay, and verifies', async (t) => {
  const dir = tempDir('runner-audit');
  const audit = makeAudit(dir);
  await dispose(t, audit, dir);

  const first = await audit.append({ op: 'exec', command: 'Get-Date' });
  const second = await audit.append({ op: 'exec', command: 'Get-Process' });
  const third = await audit.append({ op: 'metrics.get' });

  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(third.seq, 3);
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  assert.equal(first.ts, new Date(SAMPLE_TS).toISOString());

  const page1 = await audit.replay({ limit: 2 });
  assert.deepEqual(page1.entries.map((entry) => entry.seq), [1, 2]);
  assert.equal(page1.next_since, 2);
  assert.equal(page1.entries[0].prev_hash, 'genesis');
  assert.equal(page1.entries[0].hash, first.hash);
  assert.equal(page1.entries[1].prev_hash, first.hash);
  assert.equal(page1.entries[1].hash, second.hash);

  const page2 = await audit.replay({ since: page1.next_since, limit: 2 });
  assert.deepEqual(page2.entries.map((entry) => entry.seq), [3]);
  assert.equal(page2.next_since, 3);
  assert.equal(page2.entries[0].entry.op, 'metrics.get');

  const done = await audit.replay({ since: page2.next_since });
  assert.deepEqual(done.entries, []);
  assert.equal(done.next_since, 3);

  const verified = await audit.verify();
  assert.deepEqual(verified, { ok: true, entries: 3, first_bad_seq: null });
});

test('audit: concurrent appends are serialised with strictly increasing seq', async (t) => {
  const dir = tempDir('runner-audit');
  const audit = makeAudit(dir);
  await dispose(t, audit, dir);

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, index) => audit.append({ index })),
  );
  assert.deepEqual(results.map((result) => result.seq), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(new Set(results.map((result) => result.hash)).size, 20);

  const page = await audit.replay({ limit: 100 });
  assert.equal(page.entries.length, 20);
  assert.deepEqual(page.entries.map((entry) => entry.entry.index), Array.from({ length: 20 }, (_, i) => i));
  assert.equal((await audit.verify()).ok, true);
});

test('audit: verify reports the first tampered seq', async (t) => {
  const dir = tempDir('runner-audit');
  const file = path.join(dir, 'runner-audit.jsonl');
  const audit = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });
  await audit.append({ n: 1 });
  await audit.append({ n: 2 });
  await audit.append({ n: 3 });
  await audit.close();

  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const record = JSON.parse(lines[1]);
  record.entry.n = 99;
  lines[1] = JSON.stringify(record);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

  const verifier = new RunnerAudit(file, { logger: silent });
  await dispose(t, verifier, dir);

  const result = await verifier.verify();
  assert.equal(result.ok, false);
  assert.equal(result.entries, 1);
  assert.equal(result.first_bad_seq, 2);
});

test('audit: a truncated final line is reported as bad, not thrown', async (t) => {
  const dir = tempDir('runner-audit');
  const file = path.join(dir, 'runner-audit.jsonl');
  const audit = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });
  await audit.append({ n: 1 });
  await audit.append({ n: 2 });
  await audit.close();

  const original = fs.readFileSync(file);
  fs.writeFileSync(file, original.subarray(0, original.length - 5));

  const verifier = new RunnerAudit(file, { logger: silent });
  await dispose(t, verifier, dir);

  const result = await verifier.verify();
  assert.equal(result.ok, false);
  assert.equal(result.entries, 1);
  assert.equal(result.first_bad_seq, 2);
});

test('audit: missing file replays empty and verifies clean', async (t) => {
  const dir = tempDir('runner-audit');
  const file = path.join(dir, 'runner-audit.jsonl');
  const audit = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });
  await audit.close();
  fs.rmSync(file, { force: true });

  const page = await audit.replay({ since: 0, limit: 10 });
  assert.deepEqual(page, { entries: [], next_since: 0 });
  assert.deepEqual(await audit.verify(), { ok: true, entries: 0, first_bad_seq: null });

  await dispose(t, audit, dir);
});

test('audit: oversized fields are capped per line and still verify', async (t) => {
  const dir = tempDir('runner-audit');
  const file = path.join(dir, 'runner-audit.jsonl');
  const audit = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });

  const payload = 'x'.repeat(200_000);
  await audit.append({ op: 'exec', payload, note: 'kept' });

  for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    assert.ok(Buffer.byteLength(line, 'utf8') < MAX_LINE_BYTES, 'line must stay under the cap');
  }

  const { entries } = await audit.replay();
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].entry.payload, { truncated: true, bytes: 200_000 });
  assert.equal(entries[0].entry.note, 'kept');
  assert.equal((await audit.verify()).ok, true);

  await dispose(t, audit, dir);
});

test('audit: reopening resumes the chain instead of restarting it', async (t) => {
  const dir = tempDir('runner-audit');
  const file = path.join(dir, 'runner-audit.jsonl');
  const first = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });
  await first.append({ n: 1 });
  await first.append({ n: 2 });
  await first.close();

  const second = new RunnerAudit(file, { logger: silent, clock: () => SAMPLE_TS });
  await dispose(t, second, dir);
  const third = await second.append({ n: 3 });
  assert.equal(third.seq, 3);

  const verified = await second.verify();
  assert.deepEqual(verified, { ok: true, entries: 3, first_bad_seq: null });
});

/* ----------------------------------------------------------------- policy -- */

test('policy: deny beats allow; substring and regex matching', () => {
  const denied = checkProfile('Remove-Item C:\\temp\\x.txt', { allow: ['remove-item'], deny: ['remove-item'] });
  assert.equal(denied.allowed, false);
  assert.equal(denied.matched, 'remove-item');

  assert.equal(checkProfile('Get-Date', { deny: ['get-date'] }).allowed, false);
  assert.equal(checkProfile('Get-Date', { deny: ['/^get-/'] }).allowed, false);
  assert.equal(checkProfile('GET-DATE', { deny: ['get-date'] }).allowed, false);
  assert.equal(checkProfile('Get-Date', { allow: ['git', '/^get-/'] }).allowed, true);
  assert.equal(checkProfile('nmap 10.0.0.1', { allow: ['git', 'get-'] }).allowed, false);
  assert.equal(checkProfile('anything', { deny: [], allow: [] }).allowed, true);
  assert.doesNotThrow(() => checkProfile('anything', { deny: ['/[/'] }));
});

test('policy: critical commands are blocked only when configured', () => {
  const blocked = decide({ command: 'Stop-Computer -Force', shell: 'powershell', blockCritical: true });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'EDENIED');
  assert.match(blocked.reason, /critical/);
  assert.equal(blocked.level, 'critical');

  const allowed = decide({ command: 'Stop-Computer -Force', shell: 'powershell', blockCritical: false });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.level, 'critical');

  const profile = decide({ command: 'Stop-Computer', blockCritical: false, profile: { deny: ['stop-'] } });
  assert.equal(profile.allowed, false);
  assert.match(profile.reason, /profile denied/);
  assert.equal(profile.code, 'EDENIED');
});

test('policy: read mode is read-only, full mode allows writes but not critical', () => {
  const readDenied = decide({ command: 'Set-Content out.txt hi', shell: 'powershell', mode: 'read' });
  assert.equal(readDenied.allowed, false);
  assert.equal(readDenied.code, 'EDENIED');
  assert.equal(readDenied.reason, 'read-only');

  const readOk = decide({ command: 'Get-Date', shell: 'powershell', mode: 'read' });
  assert.equal(readOk.allowed, true);
  assert.equal(readOk.mode, 'read');

  assert.equal(decide({ command: 'Set-Content out.txt hi', mode: 'full' }).allowed, true);
  assert.equal(decide({ command: 'Set-Content out.txt hi', mode: 'full', blockCritical: true }).allowed, true);

  const critical = decide({ command: 'Stop-Computer', mode: 'full', blockCritical: true });
  assert.equal(critical.allowed, false);
  assert.equal(critical.code, 'EDENIED');
  assert.equal(decide({ command: 'Stop-Computer', mode: 'full', blockCritical: false }).allowed, true);
});

test('policy: argv is normalised and empty/oversized input is EINVAL', () => {
  const viaArgv = decide({ argv: ['git', 'status'], shell: 'powershell' });
  assert.equal(viaArgv.allowed, true);
  assert.deepEqual(viaArgv.argv, ['git', 'status']);
  assert.equal(viaArgv.command, 'git status');

  assert.equal(decide({}).code, 'EINVAL');
  assert.equal(decide({ command: '   ' }).code, 'EINVAL');
  assert.equal(decide({ command: 'Get-Date '.repeat(2000) }).code, 'EINVAL');
  assert.equal(decide({ argv: Array.from({ length: 600 }, () => 'x') }).code, 'EINVAL');
});

test('policy: dry-run reports the decision and never spawns', () => {
  const dry = decide({ command: 'Get-Date', dryRun: true });
  assert.equal(dry.allowed, true);
  assert.equal(dry.dryRun, true);

  const dryDenied = decide({ command: 'Stop-Computer', blockCritical: true, dryRun: true });
  assert.equal(dryDenied.allowed, false);
  assert.equal(dryDenied.dryRun, true);

  const source = fs.readFileSync(new URL('../src/runner/policy.js', import.meta.url), 'utf8');
  assert.equal(source.includes('child_process'), false);
  assert.equal(source.includes("from 'node:fs'"), false);
  assert.equal(/\bspawn\s*\(/.test(source), false);
});

test('policy: redaction scrubs tokens but keeps paths', () => {
  const token = `ghp_${'a'.repeat(30)}`;
  const input = `${token} C:\\Users\\me\\project\\file.txt`;
  const result = redactText(input);
  assert.equal(result.redacted, true);
  assert.ok(result.count >= 1);
  assert.ok(result.text.includes('[REDACTED]'));
  assert.ok(result.text.includes('C:\\Users\\me\\project\\file.txt'));
  assert.ok(!result.text.includes(token));

  const disabled = redactText(input, { enabled: false });
  assert.equal(disabled.text, input);
  assert.equal(disabled.redacted, false);
  assert.equal(disabled.count, 0);
  assert.doesNotThrow(() => redactText(null));

  assert.equal(PROVENANCE, 'untrusted');
  assert.equal(markProvenance('some output'), 'some output');
});

test('policy: classification and public policy summary', () => {
  const risk = classify('Get-Date', 'powershell');
  assert.deepEqual(Object.keys(risk).sort(), ['level', 'readOnly', 'reasons', 'score', 'tags']);
  assert.equal(risk.level, 'low');
  assert.equal(risk.readOnly, true);

  const summary = describePolicy({
    blockCritical: false,
    runner: { redact: false, dryRun: true, profile: { allow: ['git'], deny: ['/^rm/'] } },
  });
  assert.equal(summary.block_critical, false);
  assert.equal(summary.redact, false);
  assert.equal(summary.dry_run, true);
  assert.deepEqual(summary.profile, { allow: ['git'], deny: ['/^rm/'] });
  assert.deepEqual(summary.modes, ['read', 'full']);
  assert.equal(summary.provenance, 'untrusted');
  assert.equal(describePolicy(null).block_critical, true);
});

/* ---------------------------------------------------------------- metrics -- */

test('metrics: counts, error rate, percentiles and bytes', () => {
  const metrics = new RunnerMetrics({ now: () => 1_000 });
  for (let i = 1; i <= 100; i += 1) metrics.record('exec', i, i % 10 !== 0, { bytes: 10 });

  const snapshot = metrics.snapshot();
  const op = snapshot.ops.exec;
  assert.equal(op.count, 100);
  assert.equal(op.errors, 10);
  assert.equal(op.error_rate, 0.1);
  assert.equal(op.p50_ms, 50);
  assert.equal(op.p95_ms, 95);
  assert.equal(op.max_ms, 100);
  assert.equal(op.bytes, 1_000);
  assert.equal(op.samples, 100);

  assert.equal(snapshot.totals.ops, 1);
  assert.equal(snapshot.totals.count, 100);
  assert.equal(snapshot.totals.errors, 10);
  assert.equal(snapshot.totals.error_rate, 0.1);
  assert.equal(snapshot.started_at, new Date(1_000).toISOString());
  assert.equal(snapshot.uptime_ms, 0);
  assert.doesNotThrow(() => JSON.stringify(snapshot));

  let clock = 5_000;
  const timed = new RunnerMetrics({ now: () => clock });
  clock = 7_500;
  assert.equal(timed.snapshot().uptime_ms, 2_500);
});

test('metrics: health fails on a high recent error rate or low disk', () => {
  const unhealthy = new RunnerMetrics({ now: () => 0 });
  for (let i = 0; i < 20; i += 1) unhealthy.record('exec', 1, i >= 15);
  const bad = unhealthy.health({ sessions: 1, execs: 2, running: 1 });
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.includes('error_rate:exec'));
  assert.equal(bad.sessions, 1);
  assert.equal(bad.execs, 2);
  assert.equal(bad.running, 1);
  assert.equal(bad.disk_free_bytes, null);

  const healthy = new RunnerMetrics({ now: () => 0 });
  for (let i = 0; i < 20; i += 1) healthy.record('exec', 1, i >= 2);
  assert.equal(healthy.health().ok, true);
  assert.deepEqual(healthy.health().reasons, []);

  const lowDisk = healthy.health({ diskFreeBytes: 50 * 1024 * 1024 });
  assert.equal(lowDisk.ok, false);
  assert.deepEqual(lowDisk.reasons, ['disk_free_low']);
  assert.equal(lowDisk.disk_free_bytes, 50 * 1024 * 1024);
});

test('metrics: samples and op cardinality are bounded; reset clears', () => {
  const metrics = new RunnerMetrics({ now: () => 0 });
  for (let i = 0; i < 1_000; i += 1) metrics.record('exec', i % 101, true);

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.ops.exec.count, 1_000);
  assert.equal(snapshot.ops.exec.samples, 512);
  assert.ok(snapshot.ops.exec.p95_ms !== null);

  for (let i = 0; i < 100; i += 1) metrics.record(`op-${i}`, 1, true);
  const keys = Object.keys(metrics.snapshot().ops);
  assert.ok(keys.length <= 64, `expected at most 64 ops, got ${keys.length}`);
  assert.ok(keys.includes('other'));

  metrics.reset();
  const empty = metrics.snapshot();
  assert.deepEqual(empty.ops, {});
  assert.equal(empty.totals.count, 0);
  assert.equal(empty.totals.ops, 0);
});
