import dns from 'node:dns';
import net from 'node:net';

/**
 * First-class HTTP fetch for the `http.fetch` tool.
 *
 * This never spawns a shell. It validates the destination (protocol, port,
 * credentials, host allow-list, every resolved address), follows redirects
 * manually so every hop is validated, and streams a bounded response body.
 */

const ALLOWED_METHODS = new Set(['GET', 'POST']);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const SELECTED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'location',
  'etag',
  'last-modified',
];

// A request cannot override the connection itself; Node sets these.
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'expect',
  'cookie',
  'set-cookie',
]);

const MAX_URL_LENGTH = 2_048;
const MAX_HEADER_COUNT = 50;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BODY_LENGTH = 1_000_000;

const DEFAULTS = Object.freeze({
  maxBytes: 524_288,
  timeoutMs: 20_000,
  followRedirects: 3,
});

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  const host = value.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  if (host.startsWith('*.')) {
    const rest = host.slice(2);
    return isHostname(rest) ? `*.${rest}` : '';
  }
  return isHostname(host) ? host : '';
}

function isHostname(host) {
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host);
}

export function normalizeAllowHosts(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const hosts = [];
  for (const value of values) {
    const host = normalizeHost(value);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

function normalizeOptions(options = {}) {
  const allowHosts = normalizeAllowHosts(options.allowHosts);
  const testOrigins = new Set();
  if (Array.isArray(options.testAllowedOrigins)) {
    for (const value of options.testAllowedOrigins) {
      try {
        const parsed = new URL(String(value));
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          testOrigins.add(parsed.origin.toLowerCase());
        }
      } catch {
        /* ignored: test-only hint */
      }
    }
  }
  return {
    allowHosts,
    maxBytes: clampInt(options.maxBytes, 1, 16_000_000, DEFAULTS.maxBytes),
    timeoutMs: clampInt(options.timeoutMs, 100, 120_000, DEFAULTS.timeoutMs),
    followRedirects: clampInt(options.followRedirects, 0, 10, DEFAULTS.followRedirects),
    signal: options.signal && typeof options.signal === 'object' ? options.signal : null,
    testOrigins,
  };
}

function hostAllowed(host, allowHosts) {
  if (!allowHosts.length) return true;
  const target = host.toLowerCase().replace(/\.$/, '');
  return allowHosts.some((entry) => {
    if (entry.startsWith('*.')) return target.endsWith(entry.slice(1));
    return entry === target;
  });
}

function isBlockedIpv4(address) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function isBlockedIpv6(address) {
  const value = address.toLowerCase().split('%')[0];
  const mappedDotted = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedDotted) return isBlockedIpv4(mappedDotted[1]);
  const mappedHex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16);
    const low = Number.parseInt(mappedHex[2], 16);
    return isBlockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (value === '::' || value === '::1') return true;
  if (/^f[cd][0-9a-f]{0,2}:/.test(value)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]{0,2}:/.test(value)) return true; // fe80::/10
  if (/^ff[0-9a-f]{0,2}:/.test(value)) return true; // multicast
  return false;
}

function isBlockedAddress(address) {
  const value = String(address ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!value) return true;
  if (net.isIPv4(value)) return isBlockedIpv4(value);
  if (value.includes(':')) return isBlockedIpv6(value);
  return true;
}

function originOf(url) {
  return `${url.protocol}//${url.host}`.toLowerCase();
}

function stripBrackets(hostname) {
  return String(hostname ?? '').replace(/^\[|\]$/g, '');
}

async function validateTarget(rawUrl, options) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error('Fetch URL is not valid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Fetch URLs must not contain credentials');
  }

  const testAllowed = options.testOrigins.has(originOf(parsed));
  const host = stripBrackets(parsed.hostname).toLowerCase();
  if (!testAllowed) {
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
      throw new Error('Only ports 80 and 443 are allowed');
    }
    if (!host || host === 'localhost' || host.endsWith('.localhost')) {
      throw new Error('Requests to localhost are blocked');
    }
  }
  if (!host) throw new Error('Fetch URL is missing a host');
  if (!hostAllowed(host, options.allowHosts)) {
    throw new Error(`Host ${host} is not in the network allowlist`);
  }

  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve host ${host}`);
  }
  if (!addresses.length) throw new Error(`Could not resolve host ${host}`);
  if (!testAllowed && addresses.some((entry) => isBlockedAddress(entry.address))) {
    throw new Error(`Requests to ${host} are blocked because it resolves to a private or local address`);
  }
  return parsed;
}

function sanitizeHeaders(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Fetch headers must be an object of strings');
  }
  const headers = {};
  let count = 0;
  let bytes = 0;
  for (const [rawName, rawValue] of Object.entries(raw)) {
    const name = String(rawName).trim().toLowerCase();
    if (!name) continue;
    if (!/^[a-z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) {
      throw new Error(`Fetch header "${rawName}" is not a valid header name`);
    }
    if (FORBIDDEN_REQUEST_HEADERS.has(name)) {
      throw new Error(`Fetch header "${name}" is not allowed`);
    }
    if (typeof rawValue !== 'string') {
      throw new Error('Fetch header values must be strings');
    }
    if (/[\r\n]/.test(rawValue)) {
      throw new Error(`Fetch header "${name}" contains an invalid value`);
    }
    count += 1;
    bytes += Buffer.byteLength(name, 'utf8') + Buffer.byteLength(rawValue, 'utf8');
    if (count > MAX_HEADER_COUNT) throw new Error(`Fetch supports at most ${MAX_HEADER_COUNT} headers`);
    if (bytes > MAX_HEADER_BYTES) throw new Error('Fetch headers are too large');
    headers[name] = rawValue;
  }
  return headers;
}

/**
 * Normalize and validate the shape of a fetch descriptor. When `fetch` is
 * absent, a `<METHOD> <URL>` command is parsed as a fallback.
 */
export function normalizeFetchSpec(raw, command = '') {
  let source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!source) {
    const match = String(command ?? '').trim().match(/^([A-Za-z]+)\s+(\S+)\s*$/);
    if (!match) return { ok: false, error: 'A fetch URL is required' };
    source = { method: match[1], url: match[2] };
  }

  const url = typeof source.url === 'string' ? source.url.trim() : '';
  if (!url) return { ok: false, error: 'A fetch URL is required' };
  if (url.length > MAX_URL_LENGTH) return { ok: false, error: `Fetch URLs are limited to ${MAX_URL_LENGTH} characters` };

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'Fetch URL is not valid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https URLs are allowed' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Fetch URLs must not contain credentials' };
  }

  const method = typeof source.method === 'string' && source.method.trim()
    ? source.method.trim().toUpperCase()
    : 'GET';
  if (!/^[A-Z]+$/.test(method) || !ALLOWED_METHODS.has(method)) {
    return { ok: false, error: `Fetch method ${method} is not allowed (GET or POST only)` };
  }

  let headers;
  try {
    headers = sanitizeHeaders(source.headers);
  } catch (error) {
    return { ok: false, error: error.message };
  }

  let body = null;
  if (source.body != null) {
    if (typeof source.body !== 'string') return { ok: false, error: 'Fetch body must be a string' };
    if (method !== 'POST') return { ok: false, error: 'Fetch body is only allowed with POST' };
    if (source.body.length > MAX_BODY_LENGTH) return { ok: false, error: 'Fetch body is too large' };
    body = source.body;
  }

  return { ok: true, spec: { url, method, headers, body } };
}

function failure(error, url = '') {
  return {
    ok: false,
    status: null,
    statusText: '',
    headers: {},
    body: '',
    truncated: false,
    url,
    error: String(error?.message || error || 'Network request failed'),
  };
}

function abortMessage(error, options, url) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    if (options.signal?.aborted) {
      return { ...failure('Request was cancelled', url) };
    }
    return { ...failure(`Request timed out after ${options.timeoutMs}ms`, url) };
  }
  return { ...failure(`Network request failed: ${error?.message || 'unknown error'}`, url) };
}

function selectHeaders(headers) {
  const selected = {};
  for (const name of SELECTED_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value != null) selected[name] = value;
  }
  return selected;
}

function isTextContentType(contentType) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!mime) return true;
  if (mime.startsWith('text/')) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;
  return [
    'application/json',
    'application/ld+json',
    'application/xml',
    'application/xhtml+xml',
    'application/javascript',
    'application/x-javascript',
    'application/x-www-form-urlencoded',
    'application/graphql',
    'application/yaml',
    'application/x-yaml',
    'image/svg+xml',
  ].includes(mime);
}

async function readBody(response, maxBytes) {
  if (!response.body) return { buffer: Buffer.alloc(0), bytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      const room = maxBytes - bytes;
      if (room <= 0) {
        truncated = true;
        try { await reader.cancel(); } catch { /* best effort */ }
        break;
      }
      if (value.byteLength > room) {
        chunks.push(Buffer.from(value.subarray(0, room)));
        bytes += room;
        truncated = true;
        try { await reader.cancel(); } catch { /* best effort */ }
        break;
      }
      chunks.push(Buffer.from(value));
      bytes += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* best effort */ }
  }
  return { buffer: Buffer.concat(chunks, bytes), bytes, truncated };
}

function redirectedRequest(current, status, nextUrl) {
  let method = current.method;
  let body = current.body;
  const headers = { ...current.headers };
  if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
    method = 'GET';
    body = null;
    delete headers['content-type'];
  }
  try {
    if (new URL(nextUrl).origin !== new URL(current.url).origin) {
      delete headers.authorization;
      delete headers.cookie;
      delete headers['proxy-authorization'];
    }
  } catch {
    /* validation in the next hop reports a useful error */
  }
  return { url: nextUrl, method, headers, body };
}

/**
 * Execute a single HTTP fetch with SSRF-sensitive validation.
 *
 * @param {{url: string, method?: string, headers?: object, body?: string|null}} spec
 * @param {{allowHosts?: string[], maxBytes?: number, timeoutMs?: number,
 *          followRedirects?: number, signal?: AbortSignal,
 *          testAllowedOrigins?: string[]}} [options]
 * @returns {Promise<{ok: boolean, status: number|null, statusText: string,
 *          headers: object, body: string, truncated: boolean, url: string,
 *          error: string|null}>}
 */
export async function runHttpFetch(spec, options = {}) {
  const normalized = normalizeFetchSpec(spec);
  if (!normalized.ok) return failure(normalized.error);
  const opts = normalizeOptions(options);

  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let current = normalized.spec;
  let currentUrl = current.url;
  const visited = new Set();
  let redirects = 0;

  try {
    for (;;) {
      if (visited.has(currentUrl)) throw new Error('Redirect loop detected');
      visited.add(currentUrl);

      const target = await validateTarget(currentUrl, opts);
      const init = {
        method: current.method,
        headers: current.headers,
        redirect: 'manual',
        signal,
      };
      if (current.body != null) init.body = current.body;

      const response = await fetch(target, init);
      if (REDIRECT_STATUS.has(response.status)) {
        const location = response.headers.get('location');
        if (location) {
          try { await response.body?.cancel(); } catch { /* best effort */ }
          if (redirects >= opts.followRedirects) {
            throw new Error(`Too many redirects (limit ${opts.followRedirects})`);
          }
          redirects += 1;
          const nextUrl = new URL(location, target).toString();
          current = redirectedRequest(current, response.status, nextUrl);
          currentUrl = nextUrl;
          continue;
        }
      }

      const headers = selectHeaders(response.headers);
      const read = await readBody(response, opts.maxBytes);
      const body = read.bytes === 0
        ? ''
        : isTextContentType(headers['content-type'])
          ? read.buffer.toString('utf8')
          : `[binary response: ${read.bytes} bytes${read.truncated ? ', truncated' : ''}]`;

      return {
        ok: response.status >= 200 && response.status < 400,
        status: response.status,
        statusText: response.statusText || '',
        headers,
        body,
        truncated: read.truncated,
        url: currentUrl,
        error: null,
      };
    }
  } catch (error) {
    return abortMessage(error, opts, currentUrl);
  }
}
