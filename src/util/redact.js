/**
 * Redaction for anything that is persisted (audit log, history, diagnostics).
 * The live approval UI intentionally shows the real command so the user can
 * make an informed decision; logs are scrubbed.
 */

const KEY_VALUE = /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|authorization)\b\s*[:=]\s*)(["']?)([^\s"',;]{4,})\2/gi;

const TOKEN_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED-JWT]'],
  [/(-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----)[\s\S]*?(-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----)/g, '$1\n[REDACTED]\n$2'],
  [/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/g, '$1$2:[REDACTED]@'],
];

const PASSTHROUGH_KEYS = new Set(['path', 'targetPath', 'cwd', 'site', 'id', 'requestId', 'approvalId']);
const URL_CREDENTIALS = /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/g;

export function redactSecrets(value) {
  let text = String(value ?? '');
  if (!text) return text;
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(KEY_VALUE, (match, prefix, quote) => `${prefix}${quote}[REDACTED]${quote}`);
  return text;
}

function redactPassthrough(text) {
  // Paths and ids are kept readable, but a credential embedded in a URL must
  // never survive just because the entry was keyed as `url`.
  return text.replace(URL_CREDENTIALS, '$1$2:[REDACTED]@');
}

export function redactEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const output = {};
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === 'string') {
      output[key] = PASSTHROUGH_KEYS.has(key) ? redactPassthrough(value) : redactSecrets(value);
    } else if (Array.isArray(value)) {
      output[key] = value.map((item) => (typeof item === 'string' ? redactSecrets(item) : item));
    } else if (value && typeof value === 'object') {
      output[key] = redactEntry(value);
    } else {
      output[key] = value;
    }
  }
  return output;
}
