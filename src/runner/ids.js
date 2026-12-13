/* ULID: 48-bit millisecond timestamp + 80 random bits, Crockford base32.
 *
 * Lexicographically sortable, collision-safe within a millisecond (monotonic
 * random increment), and dependency free. Used for request/session/exec ids.
 */

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ENCODING_LEN = ENCODING.length;
const TIME_LEN = 10;
const RANDOM_LEN = 16;

let lastTime = -1;
let lastRandom = null;

function randomBytes(size) {
  const bytes = new Uint8Array(size);
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < size; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

function encodeTime(time, length) {
  let value = Math.max(0, Math.floor(time));
  const out = new Array(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = ENCODING[value % ENCODING_LEN];
    value = Math.floor(value / ENCODING_LEN);
  }
  return out.join('');
}

function randomChars() {
  const bytes = randomBytes(RANDOM_LEN);
  const out = new Array(RANDOM_LEN);
  for (let i = 0; i < RANDOM_LEN; i += 1) out[i] = ENCODING[bytes[i] % ENCODING_LEN];
  return out;
}

function increment(chars) {
  const out = chars.slice();
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const index = ENCODING.indexOf(out[i]);
    if (index < ENCODING_LEN - 1) {
      out[i] = ENCODING[index + 1];
      return out;
    }
    out[i] = ENCODING[0];
  }
  return randomChars();
}

export function ulid(now = Date.now()) {
  const time = Math.floor(now);
  if (time === lastTime && lastRandom) {
    lastRandom = increment(lastRandom);
    return encodeTime(time, TIME_LEN) + lastRandom.join('');
  }
  lastTime = time;
  lastRandom = randomChars();
  return encodeTime(time, TIME_LEN) + lastRandom.join('');
}

export function isUlid(value) {
  return typeof value === 'string' && value.length === 26 && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
}

export function ulidTime(value) {
  if (!isUlid(value)) return null;
  let time = 0;
  for (let i = 0; i < TIME_LEN; i += 1) time = time * ENCODING_LEN + ENCODING.indexOf(value[i]);
  return time;
}
