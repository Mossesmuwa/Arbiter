import test from 'node:test';
import { runAcceptance } from './acceptance-flow.js';

const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform;

test(`${platform} end-to-end execution acceptance`, { timeout: 240_000 }, async (t) => {
  await runAcceptance({ log: (line) => t.diagnostic(line) });
});
