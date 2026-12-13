/**
 * Request-level access modes.
 *
 * The extension sends one of these with every `exec.request` and
 * `session.start` frame. Anything else is treated as the safe default ("ask").
 */
export const ACCESS_MODES = new Set(['ask', 'read', 'full']);

export const READ_ONLY_MESSAGE = 'Read-only mode blocks commands that can change your PC.';

export function normalizeAccess(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return ACCESS_MODES.has(mode) ? mode : 'ask';
}

/**
 * The only risk shape read-only mode may auto-run: a provably read-only,
 * low-risk command. HTTP requests opt in by classifying GET as low/readOnly.
 */
export function isReadOnlyAllowed(risk) {
  return Boolean(risk) && risk.level === 'low' && risk.readOnly === true;
}
