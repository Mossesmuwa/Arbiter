/**
 * Request-level access modes.
 *
 * The extension sends one of these with every `exec.request` and
 * `session.start` frame. Anything else is treated as the safe default ("ask").
 */
export const ACCESS_MODES = new Set(['ask', 'read', 'full']);

export const READ_ONLY_MESSAGE = 'Read-only mode blocks commands that can change your PC.';

/**
 * Turn whatever a client sent into a valid mode.
 *
 * A request that names no mode at all (MCP clients, the runner, scripts) gets
 * `fallback`, which is the owner's configured default. A request that names an
 * unknown mode is always "ask": a typo must never widen access.
 */
export function normalizeAccess(value, fallback = 'ask') {
  if (value === undefined || value === null || value === '') {
    const mode = String(fallback ?? '').trim().toLowerCase();
    return ACCESS_MODES.has(mode) ? mode : 'ask';
  }
  const mode = String(value).trim().toLowerCase();
  return ACCESS_MODES.has(mode) ? mode : 'ask';
}

/**
 * The only risk shape read-only mode may auto-run: a provably read-only,
 * low-risk command. HTTP requests opt in by classifying GET as low/readOnly.
 */
export function isReadOnlyAllowed(risk) {
  return Boolean(risk) && risk.level === 'low' && risk.readOnly === true;
}
