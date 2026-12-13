import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function stamp() {
  return new Date().toISOString();
}

function redact(value) {
  if (typeof value === 'string') {
    return value
      .replace(/("token"\s*:\s*")[^"]+(")/gi, '$1[redacted]$2')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  }
  return value;
}

function formatMeta(meta) {
  if (!meta) return '';
  if (meta instanceof Error) return ` ${meta.stack || meta.message}`;
  if (typeof meta === 'string') return ` ${redact(meta)}`;
  try {
    return ` ${redact(JSON.stringify(meta))}`;
  } catch {
    return '';
  }
}

export function createLogger({ name = 'arbiter', file = null, level = 'info', stream = process.stdout } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  let fileReady = false;
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fileReady = true;
    } catch {
      fileReady = false;
    }
  }

  function write(lvl, message, meta) {
    if ((LEVELS[lvl] ?? 99) < threshold) return;
    const line = `${stamp()} ${lvl.toUpperCase().padEnd(5)} [${name}] ${redact(String(message))}${formatMeta(meta)}`;
    try {
      stream.write(`${line}\n`);
    } catch {
      /* stdout may be closed */
    }
    if (fileReady) {
      try {
        fs.appendFileSync(file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {
        fileReady = false;
      }
    }
  }

  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
    child: (childName) => createLogger({ name: `${name}:${childName}`, file, level, stream }),
  };
}
