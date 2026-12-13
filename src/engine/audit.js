import fs from 'node:fs';
import path from 'node:path';
import { redactEntry } from '../util/redact.js';

/**
 * Append-only JSONL audit log with rotation. Kept synchronous on purpose:
 * audit writes are small, rare, and must survive a crash.
 */
export class AuditLog {
  constructor(filePath, { maxBytes = 10 * 1024 * 1024, logger = null, redact = true } = {}) {
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.logger = logger;
    this.redact = redact;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch {
      /* best effort */
    }
  }

  rotateIfNeeded() {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size < this.maxBytes) return;
      const backup = `${this.filePath}.1`;
      fs.rmSync(backup, { force: true });
      fs.renameSync(this.filePath, backup);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn('audit rotation failed', error);
    }
  }

  append(entry) {
    const record = this.redact ? redactEntry({ ts: Date.now(), ...entry }) : { ts: Date.now(), ...entry };
    try {
      this.rotateIfNeeded();
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      this.logger?.warn('audit write failed', error);
    }
    return record;
  }

  tail(limit = 100, { historyOnly = false } = {}) {
    try {
      const stat = fs.statSync(this.filePath);
      const readBytes = Math.min(stat.size, 2 * 1024 * 1024);
      const start = Math.max(0, stat.size - readBytes);
      const fd = fs.openSync(this.filePath, 'r');
      const buffer = Buffer.alloc(readBytes);
      try {
        fs.readSync(fd, buffer, 0, readBytes, start);
      } finally {
        fs.closeSync(fd);
      }
      let text = buffer.toString('utf8');
      if (start > 0) {
        const firstNewline = text.indexOf('\n');
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
      }
      const lines = text.split(/\r?\n/).filter(Boolean);
      const records = [];
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (historyOnly && !record.history) continue;
          records.push(record);
        } catch {
          /* skip a partial or corrupt line */
        }
      }
      return records.slice(-limit);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger?.warn('audit read failed', error);
      return [];
    }
  }
}
