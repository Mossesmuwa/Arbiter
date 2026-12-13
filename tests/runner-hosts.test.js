import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectPrivilege,
  injectionFor,
  describeElevation,
  refresh,
} from '../src/runner/privilege.js';
import { HostRegistry } from '../src/runner/hosts.js';
import { describeSandbox, applySandbox, sandboxHealth } from '../src/runner/sandbox.js';

function makeConfig(hosts = []) {
  return { runner: { hosts } };
}

function stubExec(handler) {
  const calls = [];
  return {
    calls,
    async submit(op) {
      calls.push(op);
      return handler ? handler(op, calls.length) : { exit_code: 0, stdout: 'ok' };
    },
  };
}

/* ------------------------------------------------------------------ */
/* Privilege                                                           */
/* ------------------------------------------------------------------ */

test('privilege: shape is valid on the current OS', async () => {
  refresh();
  const result = await detectPrivilege();
  assert.ok(['low', 'medium', 'high', 'system'].includes(result.current));
  assert.equal(typeof result.can_elevate, 'boolean');
  assert.equal(typeof result.user, 'string');
  assert.ok(result.sid === null || typeof result.sid === 'string');
  assert.equal(typeof result.admin, 'boolean');
  assert.ok(Array.isArray(result.notes));
  assert.ok(result.notes.every((note) => typeof note === 'string'));
});

test('privilege: successful and failed probes never throw', async () => {
  refresh();
  const current = await detectPrivilege();
  // An unsupported platform still has to produce a complete, conservative result.
  const other = await detectPrivilege({ platform: 'plan9' });
  // Unspecialized platforms are conservative, but a real root user is still reported as such.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  assert.equal(other.current, isRoot ? 'high' : 'medium');
  assert.equal(other.can_elevate, false);
  assert.equal(other.sid, null);
  assert.ok(other.notes.length > 0);
  assert.equal(typeof current.user, 'string');
});

test('privilege: caching returns the same result until refresh', async () => {
  refresh();
  const first = await detectPrivilege();
  const second = await detectPrivilege();
  assert.equal(first, second, 'a second probe within 30s should reuse the cache');

  refresh();
  const third = await detectPrivilege();
  assert.notEqual(first, third, 'refresh() should force a fresh probe');
});

test('privilege: injectionFor projects exactly the handshake fields', async () => {
  refresh();
  const privilege = await detectPrivilege();
  const injection = injectionFor(privilege);
  assert.deepEqual(Object.keys(injection).sort(), ['admin', 'can_elevate', 'current', 'sid', 'user']);
  assert.equal(injection.current, privilege.current);
  assert.equal(injection.can_elevate, privilege.can_elevate);
  assert.equal(injection.user, privilege.user);
  assert.equal(injection.sid, privilege.sid);
  assert.equal(injection.admin, privilege.admin);
});

test('privilege: injectionFor tolerates missing input', () => {
  const injection = injectionFor(null);
  assert.equal(injection.current, 'medium');
  assert.equal(injection.can_elevate, false);
  assert.equal(injection.sid, null);
  assert.equal(injection.admin, false);
});

test('privilege: describeElevation documents UAC and sudo prompts', () => {
  for (const kind of ['uac', 'sudo']) {
    const described = describeElevation(kind);
    assert.equal(described.method, kind);
    assert.equal(typeof described.documented_prompt, 'string');
    assert.ok(described.documented_prompt.length > 20, `${kind} needs a documented prompt`);
    assert.equal(typeof described.supported, 'boolean');
  }
  assert.match(describeElevation('uac').documented_prompt, /User Account Control/i);
  assert.match(describeElevation('sudo').documented_prompt, /password/i);

  const none = describeElevation('none');
  assert.equal(none.method, 'none');
  assert.equal(none.supported, false);

  const unknown = describeElevation('teleport');
  assert.equal(unknown.method, 'none');
  assert.equal(unknown.supported, false);
});

/* ------------------------------------------------------------------ */
/* Hosts                                                               */
/* ------------------------------------------------------------------ */

test('hosts: local is synthesized and listed first', () => {
  const registry = new HostRegistry({ config: makeConfig(), exec: stubExec() });
  const list = registry.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'local');
  assert.equal(list[0].kind, 'local');
  assert.equal(registry.get('local').kind, 'local');
  assert.equal(registry.get('missing'), undefined);
});

test('hosts: duplicate configured names are not duplicated and local wins', () => {
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'web', kind: 'ssh', address: '10.0.0.1' },
      { name: 'web', kind: 'ssh', address: '10.0.0.2' },
      { name: 'local', kind: 'ssh', address: '10.0.0.3' },
    ]),
    exec: stubExec(),
  });
  const names = registry.list().map((host) => host.name);
  assert.deepEqual(names, ['local', 'web']);
  assert.equal(registry.get('web').address, '10.0.0.1');
  assert.equal(registry.get('local').kind, 'local');
});

test('hosts: descriptors do not expose proxyCommand secrets', () => {
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'legacy', kind: 'winrm', address: '10.0.0.9', proxyCommand: 'bridge --token supersecret' },
    ]),
    exec: stubExec(),
  });
  const descriptor = registry.get('legacy');
  assert.equal(descriptor.proxy, true);
  assert.equal('proxyCommand' in descriptor, false);
  assert.doesNotMatch(JSON.stringify(registry.list()), /supersecret/);
});

test('hosts: tag selectors require every tag, name selectors and "*" work', () => {
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'web1', kind: 'ssh', address: '10.0.0.1', tags: ['prod', 'web'] },
      { name: 'web2', kind: 'ssh', address: '10.0.0.2', tags: ['prod'] },
      { name: 'dev1', kind: 'ssh', address: '10.0.0.3', tags: ['dev', 'web'] },
    ]),
    exec: stubExec(),
  });

  assert.deepEqual(registry.resolve({ tags: ['prod', 'web'] }).map((host) => host.name), ['web1']);
  assert.deepEqual(registry.resolve({ tags: ['web'] }).map((host) => host.name), ['web1', 'dev1']);
  assert.deepEqual(registry.resolve({ names: ['web2', 'dev1', 'web2'] }).map((host) => host.name), ['web2', 'dev1']);
  assert.deepEqual(registry.resolve('dev1').map((host) => host.name), ['dev1']);
  assert.equal(registry.resolve('*').length, 4);

  assert.throws(() => registry.resolve('nope'), (error) => error.code === 'ENOTFOUND');
  assert.throws(() => registry.resolve({ tags: [] }), (error) => error.code === 'EINVAL');
});

test('hosts: local exec submits the op to the executor', async () => {
  const exec = stubExec(() => ({ exit_code: 0, stdout: 'hi' }));
  const registry = new HostRegistry({ config: makeConfig(), exec });
  const result = await registry.exec('local', { command: 'echo hi', cwd: '/tmp' }, { timeoutMs: 1234 });
  assert.equal(result.host, 'local');
  assert.equal(result.ok, true);
  assert.equal(result.result.stdout, 'hi');
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].command, 'echo hi');
  assert.equal(exec.calls[0].timeout_ms, 1234);
});

test('hosts: ssh argv uses BatchMode, the address and the port/jump', async () => {
  const exec = stubExec();
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'web1', kind: 'ssh', address: '10.0.0.5', user: 'root', port: 2222, jump: 'bastion' },
    ]),
    exec,
  });

  const result = await registry.exec('web1', { command: 'uname -a' });
  assert.equal(result.ok, true);
  assert.equal(exec.calls.length, 1);

  const { argv } = exec.calls[0];
  assert.equal(argv[0], 'ssh');
  assert.ok(argv.includes('BatchMode=yes'));
  assert.ok(argv.includes('ConnectTimeout=10'));
  assert.ok(argv.includes('root@10.0.0.5'));
  assert.ok(argv.some((token) => token.includes('10.0.0.5')));
  assert.deepEqual(argv.slice(argv.indexOf('-p'), argv.indexOf('-p') + 2), ['-p', '2222']);
  assert.deepEqual(argv.slice(argv.indexOf('-J'), argv.indexOf('-J') + 2), ['-J', 'bastion']);
  assert.equal(argv[argv.length - 2], '--');
  assert.equal(argv[argv.length - 1], 'uname -a');
});

test('hosts: ssh without an address is EINVAL', async () => {
  const registry = new HostRegistry({
    config: makeConfig([{ name: 'noaddr', kind: 'ssh' }]),
    exec: stubExec(),
  });
  await assert.rejects(
    () => registry.exec('noaddr', { command: 'echo hi' }),
    (error) => error.code === 'EINVAL',
  );
});

test('hosts: winrm/serial without a proxy are EUNSUPPORTED', async () => {
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'winhost', kind: 'winrm', address: '10.0.0.6' },
      { name: 'serialhost', kind: 'serial', address: 'COM3' },
    ]),
    exec: stubExec(),
  });
  for (const name of ['winhost', 'serialhost']) {
    await assert.rejects(
      () => registry.exec(name, { command: 'echo hi' }),
      (error) => error.code === 'EUNSUPPORTED',
    );
    assert.throws(() => registry.capabilities(name), (error) => error.code === 'EUNSUPPORTED');
  }
});

test('hosts: winrm with a proxyCommand uses it as the leading argv', async () => {
  const exec = stubExec();
  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'bridge', kind: 'winrm', proxyCommand: 'mytool --flag "two words"' },
    ]),
    exec,
  });
  const result = await registry.exec('bridge', { command: 'echo hi' });
  assert.equal(result.ok, true);
  assert.deepEqual(exec.calls[0].argv, ['mytool', '--flag', 'two words', 'echo hi']);
});

test('hosts: unknown host is ENOTFOUND', async () => {
  const registry = new HostRegistry({ config: makeConfig(), exec: stubExec() });
  await assert.rejects(
    () => registry.exec('ghost', { command: 'echo hi' }),
    (error) => error.code === 'ENOTFOUND',
  );
});

test('hosts: missing executor is EUNSUPPORTED', async () => {
  const registry = new HostRegistry({ config: makeConfig(), exec: null });
  await assert.rejects(
    () => registry.exec('local', { command: 'echo hi' }),
    (error) => error.code === 'EUNSUPPORTED',
  );
});

test('hosts: fanOut returns per-host results and isolates one failure', async () => {
  const exec = {
    async submit(op) {
      if (op.command === 'boom') throw new Error('host exploded');
      return { command: op.command, ok: true };
    },
  };
  // One of the three local aliases fails; the others must still succeed.
  let calls = 0;
  const flaky = {
    async submit(op) {
      calls += 1;
      if (calls === 2) throw new Error('host exploded');
      return { command: op.command };
    },
  };

  const registry = new HostRegistry({
    config: makeConfig([
      { name: 'a', kind: 'local' },
      { name: 'b', kind: 'local' },
      { name: 'c', kind: 'local' },
    ]),
    exec: flaky,
  });

  const result = await registry.fanOut({ names: ['a', 'b', 'c'] }, { command: 'run' });
  assert.equal(result.summary.total, 3);
  assert.equal(result.summary.ok, 2);
  assert.equal(result.summary.failed, 1);
  assert.deepEqual(Object.keys(result.results).sort(), ['a', 'b', 'c']);
  assert.equal(result.results.a.ok || result.results.b.ok || result.results.c.ok, true);

  const all = await new HostRegistry({
    config: makeConfig([{ name: 'a', kind: 'local' }]),
    exec,
  }).fanOut('*', { command: 'boom' });
  assert.equal(all.summary.total, 2, 'local plus the configured host');
  assert.equal(all.summary.failed, 2);

  await assert.rejects(
    () => registry.fanOut(null, { command: 'run' }),
    (error) => error.code === 'EINVAL',
  );
  await assert.rejects(
    () => registry.fanOut({ tags: [] }, { command: 'run' }),
    (error) => error.code === 'EINVAL',
  );
});

test('hosts: capabilities are honest per kind', () => {
  const registry = new HostRegistry({
    config: makeConfig([{ name: 'web1', kind: 'ssh', address: '10.0.0.1' }]),
    exec: stubExec(),
  });
  const local = registry.capabilities('local');
  assert.equal(local.kind, 'local');
  assert.ok(local.shells.length >= 1);
  assert.equal(local.pty, false);
  assert.equal(local.stdin, true);

  const ssh = registry.capabilities('web1');
  assert.equal(ssh.kind, 'ssh');
  assert.equal(ssh.pty, true);
  assert.equal(ssh.stdin, true);
});

test('hosts: shutdown refuses further execs', async () => {
  const registry = new HostRegistry({ config: makeConfig(), exec: stubExec() });
  await registry.shutdown();
  await assert.rejects(
    () => registry.exec('local', { command: 'echo hi' }),
    (error) => error.code === 'EUNSUPPORTED',
  );
});

/* ------------------------------------------------------------------ */
/* Sandbox                                                             */
/* ------------------------------------------------------------------ */

test('sandbox: Windows reports unavailable and never claims enforcement', {
  skip: process.platform !== 'win32',
}, () => {
  const described = describeSandbox({ platform: 'win32', config: { runner: { sandbox: { enabled: true } } } });
  assert.equal(described.available, false);
  assert.equal(described.kind, 'none');
  assert.deepEqual(described.enforced, []);
  assert.ok(described.notes.some((note) => /native job-object helper/i.test(note)));

  const applied = applySandbox({}, { platform: 'win32', config: { runner: { sandbox: { enabled: true } } } });
  assert.equal(applied.applied, false);
  assert.equal(applied.reason, 'unsupported');
  assert.deepEqual(applied.enforced, []);
});

test('sandbox: Linux reports a truthful kind', {
  skip: process.platform !== 'linux',
}, () => {
  const described = describeSandbox({ platform: 'linux', config: { runner: { sandbox: { enabled: false } } } });
  assert.ok(['cgroup-v2', 'none'].includes(described.kind));
  assert.deepEqual(described.enforced, []);
  assert.ok(described.notes.some((note) => note.includes('disabled in settings')));
  if (described.kind === 'cgroup-v2') assert.equal(described.available, true);
  else assert.equal(described.available, false);
});

test('sandbox: disabled setting is reflected in notes', () => {
  const described = describeSandbox({ platform: 'win32', config: { runner: { sandbox: { enabled: false } } } });
  assert.ok(described.notes.some((note) => note.includes('disabled in settings')));
});

test('sandbox: applySandbox never throws and never claims success', () => {
  const configs = [
    undefined,
    { runner: { sandbox: { enabled: true } } },
    { runner: { sandbox: { enabled: false } } },
  ];
  for (const platform of ['win32', 'linux', 'darwin', 'freebsd']) {
    for (const config of configs) {
      for (const child of [null, {}, { kill() {} }]) {
        const result = applySandbox(child, { platform, config });
        assert.equal(result.applied, false);
        assert.ok(Array.isArray(result.enforced));
        assert.equal(typeof result.kind, 'string');
        assert.ok(result.reason === null || typeof result.reason === 'string');
      }
    }
  }
});

test('sandbox: health is async and factual', async () => {
  const health = await sandboxHealth({ platform: 'linux', config: { runner: { sandbox: { enabled: false } } } });
  assert.equal(typeof health.available, 'boolean');
  assert.equal(typeof health.enabled, 'boolean');
  assert.equal(typeof health.ok, 'boolean');
  assert.deepEqual(health.enforced, []);
});
