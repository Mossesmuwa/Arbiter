#!/usr/bin/env node
/**
 * Arbiter runner CLI.
 *
 * Usage:
 *   node scripts/arbiter-runner.js hello
 *   node scripts/arbiter-runner.js exec -- Get-ChildItem C:\\Users
 *   node scripts/arbiter-runner.js exec --sync --command "Get-Date"
 *   node scripts/arbiter-runner.js session create --shell powershell --cwd C:\\work
 *   node scripts/arbiter-runner.js session list
 *   node scripts/arbiter-runner.js read <path> [--offset 0] [--limit 65536]
 *   node scripts/arbiter-runner.js put <local> <remote> [--sha256 <hash>]
 *   node scripts/arbiter-runner.js get <remote> <local>
 *   node scripts/arbiter-runner.js audit [--since 0] [--limit 100]
 *   node scripts/arbiter-runner.js metrics
 *   node scripts/arbiter-runner.js hosts
 *
 * Options: --port 17373, --token <token>, --json
 * The pairing token is read from the service config when not supplied.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { ulid } from '../src/runner/ids.js';

const BOOLEAN_FLAGS = new Set(['json', 'sync', 'dry-run', 'pty', 'overwrite']);

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      args._.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=', 2);
      if (inline !== undefined) args.flags[key] = inline;
      else if (BOOLEAN_FLAGS.has(key)) args.flags[key] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) args.flags[key] = argv[++i];
      else args.flags[key] = true;
    } else {
      args._.push(arg);
    }
  }
  return args;
}

function tokenFromConfig() {
  const home = process.env.ARBITER_HOME || path.join(os.homedir(), '.arbiter');
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    return typeof config.token === 'string' ? config.token : '';
  } catch {
    return '';
  }
}

function connect({ port, token }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/runner`);
    const waiters = new Map();
    const streams = [];
    let ready = false;

    const send = (payload) => ws.send(JSON.stringify(payload));

    const request = (op, fields = {}, timeoutMs = 120_000) => {
      const requestId = ulid();
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          waiters.delete(requestId);
          rej(new Error(`${op} timed out`));
        }, timeoutMs);
        waiters.set(requestId, { res, rej, timer, op });
        send({ op, request_id: requestId, ...fields });
      });
    };

    ws.on('open', async () => {
      try {
        const hello = await request('hello', { proto: '1.0', token, client: { name: 'cli', kind: 'cli' } }, 10_000);
        ready = true;
        resolve({ ws, hello, request, streams, send });
      } catch (error) {
        reject(error);
      }
    });

    ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (message.op === 'stream') {
        streams.push(message);
        const chunk = message.encoding === 'base64'
          ? Buffer.from(message.data || '', 'base64')
          : Buffer.from(message.data || '', 'utf8');
        const target = message.stream === 'stderr' ? process.stderr : process.stdout;
        target.write(chunk);
        return;
      }
      if (message.op === 'exec.exit') {
        streams.push(message);
        const waiter = waiters.get(message.request_id);
        if (waiter) {
          waiters.delete(message.request_id);
          clearTimeout(waiter.timer);
          waiter.res(message);
        }
        return;
      }
      if (message.request_id && waiters.has(message.request_id)) {
        const waiter = waiters.get(message.request_id);
        waiters.delete(message.request_id);
        clearTimeout(waiter.timer);
        if (message.op === 'error') {
          const error = new Error(message.error?.message || 'Runner error');
          error.code = message.error?.code;
          error.hint = message.error?.hint;
          waiter.rej(error);
        } else {
          waiter.res(message);
        }
        return;
      }
      if (message.op === 'exec.exit') {
        const waiter = waiters.get('*');
        if (waiter) {
          waiters.delete('*');
          clearTimeout(waiter.timer);
          waiter.res(message);
        }
      }
    });

    ws.on('error', (error) => {
      if (!ready) reject(error);
    });
    ws.on('close', () => {
      if (!ready) reject(new Error('Runner closed the connection'));
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const port = Number(args.flags.port || process.env.ARBITER_PORT || 17373);
  const token = String(args.flags.token || process.env.ARBITER_TOKEN || tokenFromConfig());
  const json = Boolean(args.flags.json);
  const [command, ...rest] = args._;
  if (!command) {
    process.stderr.write('usage: arbiter-runner <hello|exec|session|read|put|get|audit|metrics|hosts> [options]\n');
    process.exit(2);
  }

  const client = await connect({ port, token });
  const print = (value) => {
    if (json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  };

  try {
    if (command === 'hello') {
      if (json) print(client.hello);
      else {
        const runner = client.hello.runner || {};
        process.stdout.write(`arbiter ${runner.version} proto ${client.hello.proto}\n`);
        process.stdout.write(`os ${runner.os} arch ${runner.arch}\n`);
        process.stdout.write(`shells ${(runner.shells || []).join(', ')} pty ${runner.pty} stdin ${runner.stdin}\n`);
        process.stdout.write(`privilege ${runner.elevation?.current} can_elevate ${runner.elevation?.can_elevate}\n`);
        process.stdout.write(`features ${(runner.features || []).join(', ')}\n`);
      }
      return;
    }

    if (command === 'exec') {
      if (!rest.length && !args.flags.command) throw new Error('exec needs a command');
      const mode = args.flags.sync ? 'sync' : 'async';
      const fields = {
        mode,
        argv: rest,
        timeout_ms: args.flags.timeout ? Number(args.flags.timeout) : undefined,
        cwd: args.flags.cwd,
        session_id: args.flags.session,
        dry_run: Boolean(args.flags['dry-run']),
        idempotency_key: args.flags.key,
      };
      if (args.flags.command) {
        delete fields.argv;
        fields.command = String(args.flags.command);
      }
      const started = await client.request('exec', fields);
      if (json) print(started);
      if (started.op === 'exec.result') {
        const result = started.result || {};
        if (!json) {
          if (result.stdout) process.stdout.write(result.stdout);
          if (result.stderr) process.stderr.write(result.stderr);
        }
        process.exitCode = result.exit_code ?? (result.reason === 'exited' ? 0 : 1);
        return;
      }
      const waitTimeout = (fields.timeout_ms || 3_600_000) + 10_000;
      const exit = await client.request('exec.wait', { exec_id: started.exec_id, timeout_ms: waitTimeout }, waitTimeout);
      const result = exit.result || {};
      if (json) print(exit);
      if (result.reason === 'denied' || result.reason === 'spawn_failed') {
        process.stderr.write(`\n${result.reason}${result.error ? `: ${result.error}` : ''}\n`);
      }
      process.exitCode = result.exit_code ?? (result.reason === 'exited' ? 0 : 1);
      return;
    }

    if (command === 'session') {
      const sub = rest[0] || 'list';
      const map = {
        create: 'session.create',
        list: 'session.list',
        get: 'session.get',
        kill: 'session.kill',
        detach: 'session.detach',
        resume: 'session.resume',
        reset: 'session.reset',
        snapshot: 'session.snapshot',
      };
      const op = map[sub];
      if (!op) throw new Error(`unknown session subcommand: ${sub}`);
      const fields = {
        session_id: rest[1],
        shell: args.flags.shell,
        cwd: args.flags.cwd,
        pty: Boolean(args.flags.pty),
      };
      const response = await client.request(op, fields);
      if (json) print(response);
      else if (response.sessions) {
        for (const session of response.sessions) {
          process.stdout.write(`${session.session_id || session.id}\t${session.state}\t${session.shell}\t${session.cwd}\n`);
        }
      } else if (response.snapshot) print(response.snapshot);
      else print(response.session);
      return;
    }

    if (command === 'read') {
      const response = await client.request('read', {
        path: rest[0],
        offset: Number(args.flags.offset || 0),
        limit: Number(args.flags.limit || 65_536),
      });
      process.stdout.write(response.data || '');
      return;
    }

    if (command === 'put') {
      const [local, remote] = rest;
      const data = fs.readFileSync(local);
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      const begin = await client.request('put', { path: remote, size: data.length, sha256 });
      let offset = begin.offset || 0;
      const chunkMax = begin.chunk_max || 1_048_576;
      while (offset < data.length) {
        const slice = data.subarray(offset, offset + chunkMax);
        await client.request('transfer.chunk', {
          transfer_id: begin.transfer_id,
          offset,
          encoding: 'base64',
          data: slice.toString('base64'),
        });
        offset += slice.length;
      }
      const done = await client.request('transfer.done', { transfer_id: begin.transfer_id }, 60_000);
      if (json) print(done);
      else process.stdout.write(`${done.path} ${done.bytes} bytes sha256 ${done.sha256}\n`);
      return;
    }

    if (command === 'get') {
      const [remote, local] = rest;
      const begin = await client.request('get', { path: remote });
      const target = local || path.basename(remote);
      const tmp = `${target}.part`;
      fs.writeFileSync(tmp, Buffer.alloc(0));
      let offset = begin.offset || 0;
      for (;;) {
        const chunk = await client.request('get.chunk', { transfer_id: begin.transfer_id, offset, limit: begin.chunk_max || 1_048_576 });
        const text = chunk.encoding === 'base64' ? Buffer.from(chunk.data, 'base64') : Buffer.from(chunk.data, 'utf8');
        fs.appendFileSync(tmp, text);
        offset = chunk.next_offset;
        if (chunk.eof) break;
      }
      await client.request('get.end', { transfer_id: begin.transfer_id }).catch(() => null);
      fs.renameSync(tmp, target);
      if (json) print(begin);
      else process.stdout.write(`${target} ${begin.size} bytes\n`);
      return;
    }

    if (command === 'audit') {
      const response = await client.request('audit.replay', { since: Number(args.flags.since || 0), limit: Number(args.flags.limit || 100) });
      if (json) print(response);
      else {
        for (const entry of response.entries) {
          process.stdout.write(`${entry.seq}\t${entry.ts}\t${entry.hash.slice(0, 12)}\t${JSON.stringify(entry.entry).slice(0, 160)}\n`);
        }
      }
      return;
    }

    if (command === 'metrics') {
      const response = await client.request('metrics.get');
      print(response);
      return;
    }

    if (command === 'hosts') {
      const response = await client.request('hosts.list');
      if (json) print(response);
      else {
        for (const host of response.hosts) process.stdout.write(`${host.name}\t${host.kind}\t${host.address || ''}\n`);
      }
      return;
    }

    throw new Error(`unknown command: ${command}`);
  } finally {
    client.ws.close();
  }
}

main().catch((error) => {
  process.stderr.write(`arbiter-runner: ${error.code ? `[${error.code}] ` : ''}${error.message}${error.hint ? `\n  hint: ${error.hint}` : ''}\n`);
  process.exit(1);
});
