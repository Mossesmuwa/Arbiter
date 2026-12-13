/* WebSocket transport for the runner protocol (`/runner`).
 *
 * Authentication uses the same pairing token as the extension protocol. The
 * first frame must be `hello`; every later frame is dispatched as an op.
 */
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { timingSafeEqualText } from '../util/id.js';
import { createRunner, RUNNER_PROTO } from './protocol.js';

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const AUTH_TIMEOUT_MS = 10_000;

function frameToWire(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const type = frame.type;
  if (type === 'exec.output' || type === 'stream') {
    const { type: _type, ...rest } = frame;
    return { op: 'stream', ...rest };
  }
  if (type === 'exec.exit') {
    const { type: _type, ...rest } = frame;
    return { op: 'exec.exit', ...rest };
  }
  if (typeof frame.op === 'string') return frame;
  return null;
}

export function createRunnerServer({ config, logger, platform }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: true,
  });
  const runner = createRunner({ config, logger, platform });
  const clients = new Set();
  let closed = false;

  const unsubscribe = runner.attach((frame, requestId) => {
    if (closed) return;
    const wire = frameToWire(frame);
    if (!wire) return;
    if (requestId && !wire.request_id) wire.request_id = requestId;
    broadcast(wire);
  });

  function broadcast(payload) {
    const data = JSON.stringify(payload);
    for (const client of clients) {
      if (!client.authenticated) continue;
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      try {
        client.ws.send(data);
      } catch (error) {
        logger?.debug('runner send failed', error.message);
      }
    }
  }

  function send(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (error) {
      logger?.debug('runner send failed', error.message);
    }
  }

  function closeWith(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  function handleUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      return false;
    }
    if (pathname !== '/runner') return false;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    return true;
  }

  wss.on('connection', (ws, req) => {
    const client = {
      ws,
      authenticated: false,
      proto: null,
      hello: false,
      remote: req.socket.remoteAddress || 'unknown',
      authTimer: null,
    };
    clients.add(client);
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    client.authTimer = setTimeout(() => {
      if (!client.authenticated) closeWith(ws, 4001, 'Authentication timeout');
    }, AUTH_TIMEOUT_MS);
    client.authTimer.unref?.();

    ws.on('message', async (data, isBinary) => {
      if (isBinary) {
        send(ws, { op: 'error', request_id: null, error: { code: 'EINVAL', message: 'Binary frames are not supported' } });
        return;
      }
      if (data.length > MAX_MESSAGE_BYTES) {
        closeWith(ws, 1009, 'Message too large');
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        send(ws, { op: 'error', request_id: null, error: { code: 'EINVAL', message: 'Message must be valid JSON' } });
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        send(ws, { op: 'error', request_id: null, error: { code: 'EINVAL', message: 'Message must be a JSON object' } });
        return;
      }

      if (!client.authenticated) {
        if (message.op !== 'hello') {
          send(ws, {
            op: 'error',
            request_id: message.request_id ?? null,
            error: { code: 'EAUTH', message: 'hello with the pairing token is required first' },
          });
          closeWith(ws, 4003, 'Expected hello');
          return;
        }
        const token = typeof message.token === 'string' ? message.token : '';
        if (token.length > 512 || !timingSafeEqualText(config.token, token)) {
          send(ws, {
            op: 'error',
            request_id: message.request_id ?? null,
            error: { code: 'EAUTH', message: 'Invalid pairing token' },
          });
          setTimeout(() => closeWith(ws, 4003, 'Invalid token'), 50);
          return;
        }
        client.authenticated = true;
        if (client.authTimer) clearTimeout(client.authTimer);
      }

      let response;
      try {
        response = await runner.handle(message, { client });
      } catch (error) {
        logger?.error('runner dispatch failed', error);
        response = {
          op: 'error',
          request_id: message.request_id ?? null,
          error: { code: 'EINTERNAL', message: 'Internal runner error' },
        };
      }
      if (response && response.op === 'hello.ok') {
        client.hello = true;
        send(ws, { ...response, runner: { ...response.runner, proto: RUNNER_PROTO } });
        return;
      }
      send(ws, response);
      if (response && response.close) closeWith(ws, response.close, 'Protocol mismatch');
    });

    ws.on('error', (error) => logger?.debug('runner socket error', error.message));
    ws.on('close', () => {
      if (client.authTimer) clearTimeout(client.authTimer);
      clients.delete(client);
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.authenticated) continue;
      if (!client.ws.isAlive) {
        try { client.ws.terminate(); } catch { /* ignore */ }
        clients.delete(client);
        continue;
      }
      client.ws.isAlive = false;
      try { client.ws.ping(); } catch { /* ignore */ }
    }
  }, 30_000);
  heartbeat.unref?.();

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    for (const client of clients) {
      try { client.ws.close(1001, 'Service shutting down'); } catch { /* ignore */ }
    }
    clients.clear();
    await runner.close();
    await new Promise((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return {
    handleUpgrade,
    close,
    runner,
    get capabilityInfo() {
      return runner.capabilityInfo();
    },
  };
}
