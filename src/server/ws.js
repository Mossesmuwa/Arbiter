import os from 'node:os';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { APP_VERSION, PROTOCOL_VERSION } from '../config.js';
import { randomId, timingSafeEqualText } from '../util/id.js';
import { normalizeAccess } from '../engine/access.js';

const ROLES = new Set(['extension', 'control', 'desktop', 'cli']);
const CONTROL_ROLES = new Set(['control', 'desktop', 'cli']);
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_BUFFERED_OUTPUT = 4 * 1024 * 1024;
const MAX_SESSION_WRITE = 64 * 1024;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function safeSource(source) {
  if (!source || typeof source !== 'object') return {};
  return {
    site: text(source.site, 120),
    url: text(source.url, 500),
    conversationId: text(source.conversationId, 160),
    messageId: text(source.messageId, 160),
  };
}

function originAllowed(origin) {
  if (!origin) return true;
  if (/^(?:moz|chrome)-extension:\/\//i.test(origin)) return true;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)) return true;
  if (origin === 'tauri://localhost' || origin === 'https://tauri.localhost' || origin === 'http://tauri.localhost') return true;
  return false;
}

export function createWsServer({ server, config, engine, files, system, adapter, audit, logger, getPort, runner = null }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: true,
  });
  const clients = new Set();
  const authFailures = new Map();
  let closed = false;

  const onEngineEvent = (event) => {
    if (!closed) broadcast(event);
  };
  engine.on('event', onEngineEvent);

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      if (runner && typeof runner.handleUpgrade === 'function') {
        try {
          if (runner.handleUpgrade(req, socket, head)) return;
        } catch (error) {
          logger?.warn('runner upgrade failed', error);
          socket.destroy();
          return;
        }
      }
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!originAllowed(req.headers.origin)) {
      logger?.warn('rejected websocket origin', { origin: req.headers.origin });
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const client = {
      ws,
      role: null,
      clientId: null,
      name: null,
      authenticated: false,
      ip: req.socket.remoteAddress || 'unknown',
      isAlive: true,
      authTimer: null,
    };
    clients.add(client);
    ws.isAlive = true;
    ws.on('pong', () => {
      client.isAlive = true;
      ws.isAlive = true;
    });
    client.authTimer = setTimeout(() => {
      if (!client.authenticated) closeWith(ws, 4001, 'Authentication timeout');
    }, 10_000);
    client.authTimer.unref?.();

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        closeWith(ws, 1003, 'Binary frames are not supported');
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
        send(ws, { type: 'error', code: 'bad-json', message: 'Message must be valid JSON' });
        return;
      }
      if (!message || typeof message.type !== 'string') {
        send(ws, { type: 'error', code: 'bad-message', message: 'Message type is required' });
        return;
      }

      if (!client.authenticated) {
        if (message.type !== 'hello') {
          closeWith(ws, 4003, 'Expected hello');
          return;
        }
        handleHello(client, message);
        return;
      }

      handleMessage(client, message).catch((error) => {
        logger?.error('websocket message failed', error);
        send(ws, { type: 'error', code: 'internal', message: error.message });
      });
    });

    ws.on('error', (error) => {
      logger?.debug('websocket error', { client: client.clientId, message: error.message });
    });

    ws.on('close', () => {
      if (client.authTimer) clearTimeout(client.authTimer);
      clients.delete(client);
      logger?.debug('client disconnected', { client: client.clientId, role: client.role });
    });
  });

  function recordAuthFailure(ip) {
    const now = Date.now();
    const entry = authFailures.get(ip);
    if (!entry || entry.reset < now) {
      authFailures.set(ip, { count: 1, reset: now + 60_000 });
      return true;
    }
    entry.count += 1;
    return entry.count <= 12;
  }

  function handleHello(client, message) {
    if (message.v !== PROTOCOL_VERSION) {
      send(client.ws, { type: 'hello.error', code: 'protocol', message: `Protocol ${PROTOCOL_VERSION} required` });
      closeWith(client.ws, 4002, 'Protocol mismatch');
      return;
    }
    if (!ROLES.has(message.role)) {
      send(client.ws, { type: 'hello.error', code: 'role', message: 'Unknown client role' });
      closeWith(client.ws, 4002, 'Unknown role');
      return;
    }
    const token = typeof message.token === 'string' ? message.token : '';
    if (token.length > 256 || !timingSafeEqualText(config.token, token)) {
      const allowed = recordAuthFailure(client.ip);
      send(client.ws, {
        type: 'hello.error',
        code: allowed ? 'bad-token' : 'rate-limited',
        message: allowed ? 'Invalid pairing token' : 'Too many failed attempts',
      });
      setTimeout(() => closeWith(client.ws, 4003, 'Invalid token'), 60);
      return;
    }

    authFailures.delete(client.ip);
    if (client.authTimer) clearTimeout(client.authTimer);
    client.authenticated = true;
    client.role = message.role;
    client.clientId = text(message.clientId, 120) || randomId('client');
    client.name = text(message.client?.name, 80) || message.role;

    send(client.ws, {
      type: 'hello.ok',
      protocol: PROTOCOL_VERSION,
      server: {
        name: 'arbiter',
        version: APP_VERSION,
        platform: process.platform,
        hostname: os.hostname(),
        port: getPort(),
      },
      capabilities: adapter.capabilities,
      defaultRuntime: adapter.defaultRuntime || null,
      emergency: engine.getEmergencyState(),
      config: config.publicConfig(),
      pendingApprovals: engine.listApprovals(),
      running: engine.listRuns(),
      terminals: engine.listSessions(),
      recent: engine.getRecent(20),
      stats: engine.stats(),
    });
    logger?.info('client connected', { role: client.role, clientId: client.clientId, name: client.name });
  }

  async function handleMessage(client, message) {
    switch (message.type) {
      case 'ping':
        send(client.ws, { type: 'pong', nonce: message.nonce ?? null });
        return;

      case 'exec.request': {
        const { ack } = await engine.submitExec(message, {
          role: client.role,
          clientId: client.clientId,
        });
        send(client.ws, ack);
        return;
      }

      case 'exec.cancel': {
        const result = engine.cancel(message.requestId, client.role);
        send(client.ws, { type: 'exec.cancel.result', requestId: message.requestId, ...result });
        return;
      }

      case 'session.start': {
        const { ack } = await engine.submitSessionStart(message, {
          role: client.role,
          clientId: client.clientId,
        });
        send(client.ws, ack);
        return;
      }

      case 'session.write': {
        const opId = text(message.opId, 120) || null;
        const sessionId = text(message.sessionId, 120);
        const data = typeof message.data === 'string' ? message.data : '';
        if (!sessionId) {
          send(client.ws, { type: 'error', code: 'bad-session', message: 'sessionId is required', opId });
          return;
        }
        if (!data.length) {
          send(client.ws, { type: 'error', code: 'bad-data', message: 'data must be a non-empty string', opId });
          return;
        }
        if (data.length > MAX_SESSION_WRITE) {
          send(client.ws, { type: 'error', code: 'bad-data', message: `data is limited to ${MAX_SESSION_WRITE} characters`, opId });
          return;
        }
        // Emergency stop kills every terminal: no stdin is accepted until it is
        // reset. session.stop deliberately stays allowed (see below) so the
        // stop, shutdown and approval-denial paths can still tear terminals down.
        const emergency = engine.getEmergencyState();
        if (emergency?.engaged) {
          send(client.ws, {
            type: 'session.write.result',
            opId,
            sessionId,
            ok: false,
            reason: 'emergency-stop',
            message: emergency.reason || 'Emergency stop is engaged',
          });
          return;
        }
        const result = engine.sessionWrite(sessionId, data, {
          newline: message.newline !== false,
          echo: message.echo !== false,
        });
        send(client.ws, { type: 'session.write.result', opId, sessionId, ...result });
        return;
      }

      case 'session.stop': {
        const result = engine.sessionStop(message.sessionId, client.role, text(message.reason, 300) || 'Stopped by user');
        send(client.ws, { type: 'session.stop.result', opId: message.opId || null, sessionId: message.sessionId, ...result });
        return;
      }

      case 'session.list':
        send(client.ws, { type: 'session.list.result', opId: message.opId || null, sessions: engine.listSessions() });
        return;

      case 'session.output': {
        const result = engine.sessionOutput(message.sessionId, message.limit);
        if (!result) {
          send(client.ws, { type: 'error', code: 'session-not-found', message: 'Terminal not found', opId: message.opId || null });
          return;
        }
        send(client.ws, { type: 'session.output.result', opId: message.opId || null, ...result });
        return;
      }

      case 'approval.decision': {
        if (message.decision !== 'approve' && message.decision !== 'deny') {
          send(client.ws, { type: 'error', code: 'bad-decision', message: 'decision must be approve or deny' });
          return;
        }
        const result = engine.decideApproval(
          message.approvalId,
          message.decision,
          client.role,
          message.scope === 'session' ? 'session' : 'once',
          text(message.note, 300),
        );
        if (!result) {
          send(client.ws, { type: 'error', code: 'approval-not-found', message: 'Approval is no longer pending' });
          return;
        }
        send(client.ws, {
          type: 'approval.decision.result',
          approvalId: result.approvalId,
          decision: result.decision,
          scope: result.scope,
        });
        return;
      }

      case 'emergency.stop': {
        engine.setEmergency(Boolean(message.engage), text(message.reason, 300), client.role);
        return;
      }

      case 'approvals.list':
        send(client.ws, { type: 'approvals.list.result', opId: message.opId || null, approvals: engine.listApprovals() });
        return;

      case 'runs.list':
        send(client.ws, { type: 'runs.list.result', opId: message.opId || null, runs: engine.listRuns() });
        return;

      case 'history.list': {
        const entries = engine.getRecent(message.limit || 50);
        send(client.ws, { type: 'history.list.result', opId: message.opId || null, entries, history: entries });
        return;
      }

      case 'config.get':
        send(client.ws, {
          type: 'config.result',
          opId: message.opId || null,
          config: config.publicConfig(),
          server: {
            name: 'arbiter',
            version: APP_VERSION,
            platform: process.platform,
            hostname: os.hostname(),
            port: getPort(),
          },
        });
        return;

      case 'config.set': {
        if (!CONTROL_ROLES.has(client.role)) {
          send(client.ws, { type: 'error', code: 'forbidden', message: 'Only the control panel can change settings' });
          return;
        }
        try {
          const result = config.update(message.patch || {});
          const payload = { type: 'config.updated', config: result.config, requiresRestart: result.requiresRestart };
          broadcast(payload);
          send(client.ws, { type: 'config.result', opId: message.opId || null, config: result.config, requiresRestart: result.requiresRestart });
          audit?.append({ event: 'config.updated', patch: Object.keys(message.patch || {}), by: client.role });
        } catch (error) {
          send(client.ws, { type: 'error', code: 'bad-config', message: error.message });
        }
        return;
      }

      case 'startup.get': {
        const state = await adapter.getStartup();
        send(client.ws, { type: 'startup.result', opId: message.opId || null, ...state });
        return;
      }

      case 'startup.set': {
        if (!CONTROL_ROLES.has(client.role)) {
          send(client.ws, { type: 'error', code: 'forbidden', message: 'Only the control panel can change startup' });
          return;
        }
        try {
          const state = await adapter.setStartup(Boolean(message.enabled));
          send(client.ws, { type: 'startup.result', opId: message.opId || null, ...state });
          audit?.append({ event: 'startup.changed', enabled: state.enabled, by: client.role });
        } catch (error) {
          send(client.ws, { type: 'error', code: 'startup-failed', message: error.message });
        }
        return;
      }

      case 'system.info': {
        const info = await adapter.getSystemInfo();
        send(client.ws, { type: 'system.info.result', opId: message.opId || null, info, config: config.publicConfig() });
        return;
      }

      case 'system.git':
      case 'system.processes':
      case 'system.ports':
      case 'system.screenshot':
      case 'system.clipboard.read':
      case 'system.clipboard.write':
      case 'system.open':
      case 'process.kill':
        await handleSystem(client, message);
        return;

      case 'fs.list':
      case 'fs.read':
      case 'fs.stat':
      case 'fs.tree':
      case 'fs.search':
      case 'fs.roots':
      case 'fs.reveal':
      case 'fs.write':
      case 'fs.patch':
      case 'fs.copy':
      case 'fs.mkdir':
      case 'fs.move':
      case 'fs.delete':
      case 'project.list':
      case 'project.add':
      case 'project.remove':
        await handleFs(client, message);
        return;

      default:
        send(client.ws, { type: 'error', code: 'unknown-type', message: `Unknown message type: ${message.type}` });
    }
  }

  async function handleFs(client, message) {
    const opId = text(message.opId, 120) || randomId('op');
    const source = { ...safeSource(message.source), client: client.role };
    // The access mode the client is in (ask / read / full) decides whether this
    // action needs an approval card, exactly as it does for commands.
    const access = normalizeAccess(message.access, config.defaultAccess);
    try {
      switch (message.type) {
        case 'fs.list': {
          const result = await files.list(message.path);
          send(client.ws, { ...result, type: 'fs.list.result', opId });
          return;
        }
        case 'fs.read': {
          const result = await files.read(message.path, {
            maxBytes: message.maxBytes,
            startLine: message.startLine,
            endLine: message.endLine,
          });
          send(client.ws, { ...result, type: 'fs.read.result', opId });
          return;
        }
        case 'fs.stat': {
          const result = await files.stat(message.path);
          send(client.ws, { ...result, type: 'fs.stat.result', opId });
          return;
        }
        case 'fs.tree': {
          const result = await files.tree(message.path, {
            depth: message.depth,
            maxEntries: message.maxEntries,
            includeHidden: Boolean(message.includeHidden),
            includeIgnored: Boolean(message.includeIgnored),
          });
          send(client.ws, { ...result, type: 'fs.tree.result', opId });
          return;
        }
        case 'fs.search': {
          const result = await files.search(message.path, {
            query: message.query,
            regex: Boolean(message.regex),
            caseSensitive: Boolean(message.caseSensitive),
            include: message.include,
            maxResults: message.maxResults,
            contextLines: message.contextLines,
            includeIgnored: Boolean(message.includeIgnored),
            includeHidden: message.includeHidden !== false,
          });
          send(client.ws, { ...result, type: 'fs.search.result', opId });
          return;
        }
        case 'fs.roots':
        case 'project.list': {
          const info = files.listProjects();
          const type = message.type === 'fs.roots' ? 'fs.roots.result' : 'project.list.result';
          send(client.ws, { ...info, type, opId });
          return;
        }
        case 'fs.reveal': {
          const result = await files.reveal(message.path);
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.write': {
          const result = await files.write(message.path, message.content, {
            opId,
            createDirs: Boolean(message.createDirs),
            source,
            access,
          });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.patch': {
          const result = await files.patch(message.path, message.edits, { opId, source, access });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.copy': {
          const result = await files.copy(message.from, message.to, { opId, source, access });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.mkdir': {
          const result = await files.mkdir(message.path, { opId, source, access });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.move': {
          const result = await files.move(message.from, message.to, { opId, source, access });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'fs.delete': {
          const result = await files.delete(message.path, {
            recursive: Boolean(message.recursive),
            opId,
            source,
            access,
          });
          send(client.ws, { ...result, type: 'fs.result', opId });
          return;
        }
        case 'project.add': {
          const result = await files.addProject(message.path, message.name);
          send(client.ws, { ...result, type: 'project.result', opId });
          return;
        }
        case 'project.remove': {
          const result = await files.removeProject(message.path);
          send(client.ws, { ...result, type: 'project.result', opId });
          return;
        }
        default:
          return;
      }
    } catch (error) {
      send(client.ws, {
        type: 'fs.error',
        opId,
        code: error.code || 'fs-error',
        message: error.message || 'Filesystem operation failed',
      });
    }
  }

  async function handleSystem(client, message) {
    const opId = text(message.opId, 120) || randomId('op');
    const source = { ...safeSource(message.source), client: client.role };
    // The access mode the client is in (ask / read / full) decides whether this
    // action needs an approval card, exactly as it does for commands.
    const access = normalizeAccess(message.access, config.defaultAccess);
    if (!system) {
      send(client.ws, { type: 'system.error', opId, code: 'unavailable', message: 'System service unavailable' });
      return;
    }
    try {
      switch (message.type) {
        case 'system.git': {
          const result = await system.git(message.path);
          send(client.ws, { ...result, type: 'system.git.result', opId });
          return;
        }
        case 'system.processes': {
          const result = await system.processes({ filter: message.filter, limit: message.limit });
          send(client.ws, { ...result, type: 'system.processes.result', opId });
          return;
        }
        case 'system.ports': {
          const result = await system.ports();
          send(client.ws, { ...result, type: 'system.ports.result', opId });
          return;
        }
        case 'system.screenshot': {
          const result = await system.screenshot({ opId, source, access, allScreens: message.allScreens !== false });
          send(client.ws, { ...result, type: 'system.screenshot.result', opId });
          return;
        }
        case 'system.clipboard.read': {
          const result = await system.clipboardRead({ opId, source, access });
          send(client.ws, { ...result, type: 'system.clipboard.result', opId });
          return;
        }
        case 'system.clipboard.write': {
          const result = await system.clipboardWrite(message.content, { opId, source, access });
          send(client.ws, { ...result, type: 'system.clipboard.result', opId });
          return;
        }
        case 'system.open': {
          const result = await system.open(message.target || message.path || message.url, { opId, source, access });
          send(client.ws, { ...result, type: 'system.result', opId });
          return;
        }
        case 'process.kill': {
          const result = await system.killProcess(
            { pid: message.pid, name: message.name, force: message.force !== false },
            { opId, source, access },
          );
          send(client.ws, { ...result, type: 'process.kill.result', opId });
          return;
        }
        default:
          return;
      }
    } catch (error) {
      send(client.ws, {
        type: 'system.error',
        opId,
        code: error.code || 'system-error',
        message: error.message || 'System operation failed',
      });
    }
  }

  function send(ws, message) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ ts: Date.now(), ...message }));
    } catch (error) {
      logger?.debug('websocket send failed', error.message);
    }
  }

  function broadcast(message) {
    for (const client of clients) {
      if (!client.authenticated) continue;
      if (message.type === 'exec.output' && client.ws.bufferedAmount > MAX_BUFFERED_OUTPUT) continue;
      send(client.ws, message);
    }
  }

  function closeWith(ws, code, reason) {
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
      else ws.terminate();
    } catch {
      /* ignore */
    }
  }

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.isAlive) {
        try { client.ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      client.isAlive = false;
      try { client.ws.ping(); } catch { /* ignore */ }
    }
  }, 30_000);
  heartbeat.unref?.();

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    engine.off('event', onEngineEvent);
    for (const client of clients) {
      try { client.ws.close(1001, 'Service shutting down'); } catch { /* ignore */ }
    }
    clients.clear();
    wss.close();
  }

  return {
    wss,
    close,
    broadcast,
    get clientCount() { return [...clients].filter((client) => client.authenticated).length; },
  };
}
