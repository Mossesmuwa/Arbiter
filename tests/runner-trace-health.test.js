/* Integration tests for runner tracing and health over the op protocol.
 *
 * These drive `Runner.handle()` directly with an authenticated client, so no
 * WebSocket is involved. The contract under test is the one documented in
 * docs/RUNNER-PROTOCOL.md: every reply is correlated by `request_id` and
 * carries a ULID `trace_id`, the handshake advertises `tracing` and `health`,
 * and those features are reachable through `trace.list`, `trace.clear` and
 * `health.get`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Config } from '../src/config.js';
import { isUlid, ulid } from '../src/runner/ids.js';
import { createRunner } from '../src/runner/protocol.js';

const DRY_RUN = { mode: 'sync', dry_run: true, command: 'echo arbiter-trace' };

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arbiter-trace-health-'));
  const config = new Config({ dataDir: dir });
  config.load();
  // Bound the OS process probe so the suite stays fast. The implementation is
  // free to ignore this; the documented defaults still apply if it does.
  config.runner.health = { ...(config.runner.health || {}), timeoutMs: 750 };
  return { config, dir };
}

function startRunner(t) {
  const { config, dir } = tempConfig();
  const runner = createRunner({ config, logger: null, platform: null });
  t.after(async () => {
    await runner.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { runner, config, dir };
}

// A mutable client object: hello records proto/hello on it, exactly as the
// WebSocket server does for a real connection.
function authenticatedClient() {
  return { client: { authenticated: true } };
}

async function request(runner, client, op, fields = {}) {
  const requestId = fields.request_id || ulid();
  return runner.handle({ op, request_id: requestId, ...fields }, client);
}

async function hello(runner, client) {
  const requestId = ulid();
  const reply = await request(runner, client, 'hello', { request_id: requestId, proto: '1.0' });
  assert.equal(reply.op, 'hello.ok');
  return { reply, requestId };
}

function healthPayload(reply) {
  // Accept either a nested `health` object or a flattened payload.
  return reply.health && typeof reply.health === 'object' ? reply.health : reply;
}

test('runner: hello advertises tracing/health and carries a ULID trace_id', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();

  const { reply, requestId } = await hello(runner, client);

  assert.equal(reply.request_id, requestId, 'hello.ok must echo the request_id');
  assert.ok(Array.isArray(reply.runner?.features), 'hello.ok.runner.features must be an array');
  assert.ok(reply.runner.features.includes('tracing'), 'hello.ok.runner.features must include "tracing"');
  assert.ok(reply.runner.features.includes('health'), 'hello.ok.runner.features must include "health"');
  assert.ok(isUlid(reply.trace_id), `hello.ok.trace_id must be a ULID, got ${JSON.stringify(reply.trace_id)}`);
  assert.ok(isUlid(reply.request_id), 'hello.ok.request_id must be a ULID');
});

test('runner: trace.list is oldest-first, strictly increasing and pageable by since', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();
  await hello(runner, client);

  // Two dry-run execs guarantee more than one traceable request.
  for (let i = 0; i < 2; i += 1) {
    const exec = await request(runner, client, 'exec', DRY_RUN);
    assert.equal(exec.op, 'exec.result');
  }

  const first = await request(runner, client, 'trace.list', { since: 0, limit: 100 });
  assert.equal(first.op, 'trace.list');
  assert.ok(Array.isArray(first.events), 'trace.list.events must be an array');
  assert.ok(first.events.length >= 2, `expected at least 2 trace events, got ${first.events.length}`);
  assert.ok(Number.isInteger(first.next_since), 'trace.list.next_since must be an integer');

  const seqs = first.events.map((event) => event.seq);
  for (let i = 1; i < seqs.length; i += 1) {
    assert.ok(seqs[i] > seqs[i - 1], `seq must strictly increase: ${seqs[i - 1]} then ${seqs[i]}`);
  }
  assert.equal(first.next_since, seqs[seqs.length - 1], 'next_since must be the last returned seq');

  // A one-record page must return the very first record, not skip past it.
  const head = await request(runner, client, 'trace.list', { since: 0, limit: 1 });
  assert.equal(head.events.length, 1);
  assert.equal(head.events[0].seq, seqs[0], 'paging must not skip the first event');
  assert.equal(head.next_since, seqs[0]);

  // Resuming from that cursor returns only strictly newer events.
  const page = await request(runner, client, 'trace.list', { since: head.next_since, limit: 100 });
  assert.ok(page.events.length >= 1, 'the second page must contain the remaining events');
  assert.ok(page.events.every((event) => event.seq > head.next_since), 'since is exclusive');
  assert.equal(page.next_since, page.events[page.events.length - 1].seq);

  // Resuming at the newest seq never re-delivers older records. The call may
  // itself add a newer event, so an empty page is not required.
  const tail = await request(runner, client, 'trace.list', { since: first.next_since, limit: 100 });
  assert.ok(tail.events.every((event) => event.seq > first.next_since), 'since must be exclusive');
  assert.ok(tail.next_since >= first.next_since, 'next_since must never move backwards');
});

test('runner: trace.clear empties the buffer without reusing seq numbers', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();
  await hello(runner, client);
  await request(runner, client, 'exec', DRY_RUN);

  const before = await request(runner, client, 'trace.list', { since: 0, limit: 1000 });
  assert.equal(before.op, 'trace.list', `trace.list failed: ${JSON.stringify(before)}`);
  assert.ok(Array.isArray(before.events) && before.events.length >= 1, 'expected trace events before clear');
  const highestBefore = before.events[before.events.length - 1].seq;

  const cleared = await request(runner, client, 'trace.clear');
  assert.equal(cleared.op, 'trace.clear');

  const empty = await request(runner, client, 'trace.list', { since: 0, limit: 100 });
  assert.equal(empty.op, 'trace.list', `trace.list failed: ${JSON.stringify(empty)}`);
  // The buffer is empty of everything recorded before the clear. A tracer that
  // also records the trace.list/trace.clear calls themselves may show newer
  // records here; those are fine, pre-clear records are not.
  const survivors = empty.events.filter((event) => event.seq <= highestBefore);
  assert.deepEqual(survivors, [], 'trace.clear must drop every event recorded before the clear');

  await request(runner, client, 'exec', DRY_RUN);

  const after = await request(runner, client, 'trace.list', { since: 0, limit: 100 });
  assert.ok(after.events.length >= 1, 'new events must be recorded after clear');
  // Documented Tracer contract: seq is never reused, not even across clear().
  assert.ok(
    after.events.every((event) => event.seq > highestBefore),
    `seq must keep increasing after clear (highest before was ${highestBefore}, saw ${JSON.stringify(after.events.map((event) => event.seq))})`,
  );
});

test('runner: health.get returns the complete shape and never throws', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();
  await hello(runner, client);

  let reply;
  await assert.doesNotReject(async () => {
    reply = await request(runner, client, 'health.get');
  }, 'health.get must never throw');

  assert.equal(reply.op, 'health.get', `health.get failed: ${JSON.stringify(reply)}`);
  const health = healthPayload(reply);

  assert.equal(typeof health.ok, 'boolean', 'health.ok must be a boolean');
  assert.ok(Array.isArray(health.reasons), 'health.reasons must be an array');
  assert.ok(health.disk && typeof health.disk === 'object', 'health.disk must be an object');
  assert.ok(Array.isArray(health.disk.volumes), 'health.disk.volumes must be an array');
  assert.ok(
    health.processes && typeof health.processes === 'object' && !Array.isArray(health.processes),
    'health.processes must be an object',
  );
  assert.equal(typeof health.processes.ok, 'boolean');

  // Windows may legitimately be unable to count processes; both an integer
  // count and method:"unavailable" with count:null are accepted.
  if (health.processes.method === 'unavailable') {
    assert.equal(health.processes.count, null);
  } else {
    assert.ok(['tasklist', 'ps'].includes(health.processes.method));
    assert.ok(Number.isInteger(health.processes.count), 'a live process probe must report an integer count');
  }

  assert.equal(typeof health.sessions, 'number', 'health.sessions must be numeric');
  assert.equal(typeof health.execs, 'number', 'health.execs must be numeric');
  assert.ok(Number.isFinite(health.sessions));
  assert.ok(Number.isFinite(health.execs));
});

test('runner: an unknown op is EINVAL and still carries request_id and trace_id', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();
  await hello(runner, client);

  const requestId = ulid();
  const reply = await request(runner, client, 'definitely.not.an.op', { request_id: requestId });

  assert.equal(reply.op, 'error');
  assert.equal(reply.error.code, 'EINVAL');
  assert.equal(reply.request_id, requestId);
  assert.ok(isUlid(reply.trace_id), `error.trace_id must be a ULID, got ${JSON.stringify(reply.trace_id)}`);
});

test('runner: a wrong protocol major is EPROTO and carries a ULID trace_id', async (t) => {
  const { runner } = startRunner(t);
  const client = authenticatedClient();

  const requestId = ulid();
  const reply = await runner.handle(
    { op: 'hello', request_id: requestId, proto: '2.0' },
    client,
  );

  assert.equal(reply.op, 'error');
  assert.equal(reply.error.code, 'EPROTO');
  assert.equal(reply.request_id, requestId);
  assert.ok(isUlid(reply.trace_id), `EPROTO reply must carry a ULID trace_id, got ${JSON.stringify(reply.trace_id)}`);
  // The connection-close marker is transport-level and intentionally not asserted.
});
