import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME, APP_VERSION, PROTOCOL_VERSION, ROOT_DIR } from '../config.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.xpi': 'application/x-xpinstall',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function securityHeaders(res, { html = false } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (html) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; " +
      "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function sendText(res, status, value) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(value);
}

function safePublicPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const relative = decoded.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative || 'index.html');
  const rel = path.relative(PUBLIC_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

function isSameOrExtensionOrigin(origin, host) {
  if (!origin) return { ok: true, extension: false };
  if (origin === `http://${host}` || origin === `https://${host}`) return { ok: true, extension: false };
  if (/^(?:moz|chrome)-extension:\/\//i.test(origin)) return { ok: true, extension: true };
  return { ok: false, extension: false };
}

function allowedHost(host, port) {
  if (!host) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function streamFile(req, res, filePath, { downloadName = null } = {}) {
  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'no-cache');
    if (downloadName) res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) sendText(res, 500, 'Read failed');
      else res.destroy();
    });
    stream.pipe(res);
  });
}

export function createHttpServer({ config, engine, files, adapter, logger, getPort }) {
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const isHtml = !url.pathname.startsWith('/api/') && !path.extname(url.pathname);
    securityHeaders(res, { html: isHtml });

    if (req.method === 'OPTIONS') {
      const host = req.headers.host || '';
      const origin = req.headers.origin;
      const port = getPort();
      if (url.pathname === '/api/bootstrap' && allowedHost(host, port)) {
        const check = isSameOrExtensionOrigin(origin, host);
        if (check.ok && check.extension) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.setHeader('Vary', 'Origin');
          res.statusCode = 204;
          res.end();
          return;
        }
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      return;
    }

    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        name: APP_NAME,
        version: APP_VERSION,
        protocol: PROTOCOL_VERSION,
        platform: process.platform,
        emergency: engine.getEmergencyState(),
        stats: engine.stats(),
        uptimeMs: Math.round(process.uptime() * 1000),
      });
      return;
    }

    if (url.pathname === '/api/bootstrap') {
      const host = req.headers.host || '';
      const port = getPort();
      if (!allowedHost(host, port)) {
        sendJson(res, 403, { ok: false, error: 'bad-host' });
        return;
      }
      const origin = req.headers.origin;
      const check = isSameOrExtensionOrigin(origin, host);
      if (!check.ok) {
        sendJson(res, 403, { ok: false, error: 'bad-origin' });
        return;
      }
      // Browsers label who initiated the request. Refuse cross-site callers so a
      // web page cannot read the pairing token from loopback.
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        sendJson(res, 403, { ok: false, error: 'bad-fetch-site' });
        return;
      }
      if (check.extension) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      sendJson(res, 200, {
        ok: true,
        token: config.token,
        port,
        version: APP_VERSION,
        protocol: PROTOCOL_VERSION,
        platform: process.platform,
        name: APP_NAME,
      });
      return;
    }

    if (url.pathname === '/download/extension.xpi') {
      const xpi = path.join(DIST_DIR, 'arbiter-extension.xpi');
      if (!fs.existsSync(xpi)) {
        sendText(res, 404, 'The extension package has not been built yet. Run: npm run build:xpi');
        return;
      }
      streamFile(req, res, xpi, { downloadName: 'arbiter-extension.xpi' });
      return;
    }

    if (url.pathname === '/download/guide') {
      const guide = path.join(ROOT_DIR, 'docs', 'INSTALL.md');
      if (!fs.existsSync(guide)) {
        sendText(res, 404, 'Install guide not found');
        return;
      }
      streamFile(req, res, guide);
      return;
    }

    if (url.pathname === '/favicon.ico') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const target = safePublicPath(url.pathname === '/' ? '/index.html' : url.pathname);
    if (!target) {
      sendText(res, 400, 'Bad path');
      return;
    }
    streamFile(req, res, target);
  });

  server.on('clientError', (error, socket) => {
    logger?.debug('http client error', error.message);
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return server;
}
