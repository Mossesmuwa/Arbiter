/* Runner protocol error taxonomy.
 *
 * Every failure returned by the runner carries a stable machine-readable code,
 * a human message and an optional hint. Nothing is inferred from a string.
 */

export const CODES = Object.freeze({
  EINVAL: 'EINVAL',
  ENOENT: 'ENOENT',
  EACCES: 'EACCES',
  EDENIED: 'EDENIED',
  EUNSUPPORTED: 'EUNSUPPORTED',
  ETIMEOUT: 'ETIMEOUT',
  ETOOBIG: 'ETOOBIG',
  ERANGE: 'ERANGE',
  ECONFLICT: 'ECONFLICT',
  ENOTFOUND: 'ENOTFOUND',
  EHOST: 'EHOST',
  EAUTH: 'EAUTH',
  EPROTO: 'EPROTO',
  EINTERNAL: 'EINTERNAL',
  ECANCELED: 'ECANCELED',
});

export class RunnerError extends Error {
  constructor(code, message, { hint = null, details = null, retryable = false } = {}) {
    super(message);
    this.name = 'RunnerError';
    this.code = CODES[code] ? code : 'EINTERNAL';
    this.hint = hint;
    this.details = details;
    this.retryable = Boolean(retryable);
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

export function runnerError(code, message, options) {
  return new RunnerError(code, message, options);
}

export function toErrorPayload(error) {
  if (error instanceof RunnerError) return error.toJSON();
  return {
    code: 'EINTERNAL',
    message: error && error.message ? String(error.message) : 'Internal error',
    hint: null,
    retryable: false,
    details: null,
  };
}

export function assert(condition, code, message, options) {
  if (!condition) throw new RunnerError(code, message, options);
}
