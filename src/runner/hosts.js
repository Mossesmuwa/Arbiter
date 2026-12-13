/* Host registry for the runner.
 *
 * `local` is always synthesized. Configured hosts come from
 * `config.runner.hosts` and are never duplicated. SSH hosts are driven through
 * the runner's own executor using the local `ssh` binary; the registry never
 * opens or proxies a socket of its own.
 *
 * Descriptors returned by list/get/resolve contain no secrets: a raw
 * `proxyCommand` (which may embed credentials) is reduced to a boolean `proxy`.
 */

import { runnerError, toErrorPayload } from './errors.js';
import { availableShells } from './session.js';

const SSH_CONNECT_TIMEOUT_SECONDS = 10;
const SUPPORTED_KINDS = new Set(['local', 'ssh', 'winrm', 'serial']);

function cloneDescriptor(host) {
  return {
    name: host.name,
    kind: host.kind,
    address: host.address,
    user: host.user,
    port: host.port,
    tags: host.tags.slice(),
    jump: host.jump,
    proxy: Boolean(host.proxyCommand),
  };
}

function normalizeRecord(raw) {
  const name = String(raw.name ?? '').trim().toLowerCase();
  const kind = SUPPORTED_KINDS.has(raw.kind) ? raw.kind : 'local';
  return {
    name,
    kind,
    address: typeof raw.address === 'string' ? raw.address.trim() : '',
    user: typeof raw.user === 'string' ? raw.user.trim() : '',
    port: Number.isInteger(raw.port) && raw.port > 0 ? raw.port : 0,
    tags: Array.isArray(raw.tags)
      ? [...new Set(raw.tags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter(Boolean))]
      : [],
    jump: typeof raw.jump === 'string' ? raw.jump.trim() : '',
    proxyCommand: typeof raw.proxyCommand === 'string' ? raw.proxyCommand.trim() : '',
  };
}

function localRecord() {
  return {
    name: 'local',
    kind: 'local',
    address: '',
    user: '',
    port: 0,
    tags: [],
    jump: '',
    proxyCommand: '',
  };
}

/** Split a proxy command string into argv, honouring single/double quotes. */
function splitCommandLine(input) {
  const text = String(input ?? '');
  const out = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current) {
        out.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current) out.push(current);
  return out;
}

function quotePosix(token) {
  const value = String(token);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Build the single remote command string accepted by ssh / proxy tools. */
function commandFor(op) {
  if (op && typeof op.command === 'string' && op.command.trim()) return op.command;
  if (op && Array.isArray(op.argv) && op.argv.length) {
    return op.argv.map((token) => quotePosix(token)).join(' ');
  }
  throw runnerError('EINVAL', 'A command or argv is required', {
    hint: 'Pass command or argv in the exec op',
  });
}

function localShells(platform = process.platform) {
  return availableShells(platform);
}

export class HostRegistry {
  constructor({ config, logger, exec = null, canvas = {} } = {}) {
    this.config = config || {};
    this.logger = logger || null;
    this.execManager = exec || null;
    this.canvas = canvas || {};
    this.closed = false;

    this.hosts = new Map();
    this.hosts.set('local', localRecord());

    const configured = Array.isArray(this.config?.runner?.hosts) ? this.config.runner.hosts : [];
    for (const raw of configured) {
      if (!raw || typeof raw !== 'object') continue;
      const name = String(raw.name ?? '').trim().toLowerCase();
      // `local` is synthesized above and always wins; duplicate names are ignored.
      if (!name || name === 'local' || this.hosts.has(name)) continue;
      this.hosts.set(name, normalizeRecord({ ...raw, name }));
    }
  }

  /** Host descriptors; `local` is always first and always present. */
  list() {
    return [...this.hosts.values()].map(cloneDescriptor);
  }

  get(name) {
    const host = this.hosts.get(String(name ?? '').trim().toLowerCase());
    return host ? cloneDescriptor(host) : undefined;
  }

  resolve(selector) {
    if (selector === '*') return this.list();

    if (typeof selector === 'string') {
      const name = selector.trim().toLowerCase();
      if (!name) throw runnerError('EINVAL', 'A host selector is required');
      const host = this.hosts.get(name);
      if (!host) {
        throw runnerError('ENOTFOUND', `Unknown host: ${selector}`, {
          hint: 'Call hosts.list to see configured hosts',
        });
      }
      return [cloneDescriptor(host)];
    }

    if (Array.isArray(selector)) {
      const out = [];
      const seen = new Set();
      for (const item of selector) {
        for (const host of this.resolve(item)) {
          if (seen.has(host.name)) continue;
          seen.add(host.name);
          out.push(host);
        }
      }
      return out;
    }

    if (selector && typeof selector === 'object') {
      if (selector.tags !== undefined) {
        const tags = Array.isArray(selector.tags)
          ? selector.tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim())
          : [];
        if (!tags.length) throw runnerError('EINVAL', 'A tags selector needs at least one tag');
        return this.list().filter((host) => tags.every((tag) => host.tags.includes(tag)));
      }

      if (selector.names !== undefined) {
        const names = Array.isArray(selector.names) ? selector.names : [];
        if (!names.length) throw runnerError('EINVAL', 'A names selector needs at least one name');
        const out = [];
        const seen = new Set();
        for (const rawName of names) {
          const host = this.hosts.get(String(rawName ?? '').trim().toLowerCase());
          if (!host || seen.has(host.name)) continue;
          seen.add(host.name);
          out.push(cloneDescriptor(host));
        }
        return out;
      }
    }

    throw runnerError('EINVAL', 'Unsupported host selector', {
      hint: 'Use a host name, "*", {tags:[...]}, or {names:[...]}',
    });
  }

  capabilities(hostName) {
    const host = this.hosts.get(String(hostName ?? '').trim().toLowerCase());
    if (!host) {
      throw runnerError('ENOTFOUND', `Unknown host: ${hostName}`, {
        hint: 'Call hosts.list to see configured hosts',
      });
    }

    if (host.kind === 'local') {
      return { kind: 'local', shells: localShells(), pty: false, stdin: true };
    }
    if (host.kind === 'ssh') {
      return { kind: 'ssh', shells: ['sh', 'bash'], pty: true, stdin: true };
    }
    if (host.kind === 'winrm' || host.kind === 'serial') {
      if (!host.proxyCommand) {
        throw runnerError(
          'EUNSUPPORTED',
          `Host ${host.name} (${host.kind}) is not supported without a proxyCommand`,
          { hint: 'Add proxyCommand in Settings, or use local/ssh' },
        );
      }
      return { kind: host.kind, shells: [], pty: false, stdin: false };
    }
    return { kind: host.kind, shells: [], pty: false, stdin: false };
  }

  async exec(hostName, op, { timeoutMs } = {}) {
    if (this.closed) {
      throw runnerError('EUNSUPPORTED', 'The host registry has been shut down');
    }

    const name = String(hostName ?? '').trim().toLowerCase();
    const host = this.hosts.get(name);
    if (!host) {
      throw runnerError('ENOTFOUND', `Unknown host: ${hostName}`, {
        hint: 'Call hosts.list to see configured hosts',
      });
    }
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      throw runnerError('EINVAL', 'An exec op object is required');
    }

    const executor = this.execManager;
    if (!executor || typeof executor.submit !== 'function') {
      throw runnerError('EUNSUPPORTED', 'No local executor is available to run commands', {
        hint: 'Start the runner service before targeting hosts',
      });
    }

    let submission;
    if (host.kind === 'local') {
      submission = { ...op };
    } else if (host.kind === 'ssh') {
      if (!host.address) {
        throw runnerError('EINVAL', `Host ${host.name} has no address`, {
          hint: 'Set the SSH address in Settings',
        });
      }
      const argv = ['ssh', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`];
      if (host.port > 0) argv.push('-p', String(host.port));
      if (host.jump) argv.push('-J', host.jump);
      const target = host.user ? `${host.user}@${host.address}` : host.address;
      argv.push(target, '--', commandFor(op));
      submission = { ...op, argv, command: undefined };
    } else {
      // winrm / serial: there is no native transport here. A proxyCommand is
      // used as the leading argv, letting the user supply their own bridge.
      if (!host.proxyCommand) {
        throw runnerError(
          'EUNSUPPORTED',
          `Host ${host.name} (${host.kind}) is not supported without a proxyCommand`,
          { hint: 'Add proxyCommand in Settings, or use local/ssh' },
        );
      }
      const leading = splitCommandLine(host.proxyCommand);
      if (!leading.length) {
        throw runnerError('EINVAL', `Host ${host.name} has an empty proxyCommand`);
      }
      submission = { ...op, argv: [...leading, commandFor(op)], command: undefined };
    }

    if (timeoutMs !== undefined) submission.timeout_ms = timeoutMs;

    try {
      const submitted = await executor.submit(submission);
      const result = submitted && submitted.result !== undefined ? submitted.result : submitted;
      return { host: name, ok: true, exec_id: submitted?.exec_id ?? null, result };
    } catch (error) {
      return { host: name, ok: false, error: toErrorPayload(error) };
    }
  }

  async fanOut(selector, op, { timeoutMs, concurrency = 4 } = {}) {
    if (selector === undefined || selector === null || selector === '') {
      throw runnerError('EINVAL', 'A host selector is required for fan-out', {
        hint: 'Use a host name, "*", {tags:[...]}, or {names:[...]}',
      });
    }

    const resolved = this.resolve(selector);
    const unique = [];
    const seen = new Set();
    for (const host of resolved) {
      if (seen.has(host.name)) continue;
      seen.add(host.name);
      unique.push(host);
    }
    if (!unique.length) {
      throw runnerError('EINVAL', 'The host selector matched no hosts');
    }

    const requested = Number(concurrency);
    const limit = Math.max(1, Math.min(Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 4, unique.length));

    const results = {};
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= unique.length) return;
        const host = unique[index];
        try {
          results[host.name] = await this.exec(host.name, op, { timeoutMs });
        } catch (error) {
          results[host.name] = { host: host.name, ok: false, error: toErrorPayload(error) };
        }
      }
    };

    await Promise.all(Array.from({ length: limit }, () => worker()));

    let ok = 0;
    for (const name of Object.keys(results)) {
      if (results[name].ok) ok += 1;
    }
    return {
      results,
      summary: { total: unique.length, ok, failed: unique.length - ok },
    };
  }

  async shutdown() {
    this.closed = true;
  }
}

export default HostRegistry;
