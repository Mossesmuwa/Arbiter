import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Load extension/background.js in a sandbox with a stubbed `browser` object and
 * return the handful of pure helpers the tests exercise. The extension has no
 * module exports, so a small export shim is appended to the script source.
 */
function loadBackground({ userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0' } = {}) {
  const source = fs.readFileSync(path.join(root, 'extension', 'background.js'), 'utf8');

  // A permissive stub: any property is callable and resolves to an empty value.
  const stub = (target = function () {}) =>
    new Proxy(target, {
      get(_t, prop) {
        if (prop === 'then') return undefined; // never look like a thenable
        return stub();
      },
      apply() {
        return Promise.resolve({});
      },
    });
  const browser = stub();
  browser.runtime = stub();
  browser.runtime.getManifest = () => ({ version: '0.0.0-test' });
  browser.runtime.id = 'arbiter-test';

  const sandbox = {
    browser,
    navigator: { userAgent },
    console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    crypto: globalThis.crypto,
    URL,
    TextEncoder,
    TextDecoder,
    WebSocket: function WebSocket() {},
    fetch: () => Promise.resolve({}),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${source}
;globalThis.__t = {
  state, DEFAULT_AGENT_PROMPT, LEGACY_AGENT_PROMPT_V1, normalizeSettings, publicSettings,
  renderAgentPrompt, isStockPrompt, defaultRuntime, normalizeRuntime, availableRuntimes,
  handleSessionRequest,
};`,
    sandbox,
    { filename: 'background.js' },
  );
  return sandbox.__t;
}

function connect(t, { platform, capabilities, defaultRuntime = '' }) {
  t.state.server = { platform };
  t.state.capabilities = capabilities;
  t.state.defaultRuntime = defaultRuntime;
}

test('extension: bash is an accepted runtime and the default follows the service', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash', 'node', 'files'], defaultRuntime: 'bash' });
  assert.equal(t.normalizeRuntime('bash'), 'bash');
  assert.equal(t.normalizeRuntime(''), 'bash');
  assert.equal(t.normalizeRuntime(undefined), 'bash');
  assert.equal(t.normalizeRuntime('definitely-not-a-shell'), 'bash');
  assert.equal(t.normalizeRuntime('node'), 'node');

  connect(t, { platform: 'win32', capabilities: ['powershell', 'cmd'], defaultRuntime: 'powershell' });
  assert.equal(t.normalizeRuntime(''), 'powershell');
  assert.equal(t.normalizeRuntime('cmd'), 'cmd');
});

test('extension: before the service connects, the default comes from the browser OS', () => {
  const linux = loadBackground({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0' });
  assert.equal(linux.defaultRuntime(), 'bash');
  const windows = loadBackground({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0' });
  assert.equal(windows.defaultRuntime(), 'powershell');
});

test('extension: the rendered prompt matches the machine (Linux)', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash', 'node', 'python', 'files'], defaultRuntime: 'bash' });
  const prompt = t.renderAgentPrompt(t.DEFAULT_AGENT_PROMPT);
  assert.doesNotMatch(prompt, /\{\{\w+\}\}/, 'no unfilled placeholders');
  assert.match(prompt, /runs Linux/);
  assert.match(prompt, /`runtime` must be one of: bash, node, python, http\./);
  assert.match(prompt, /"runtime":"bash"/);
  assert.match(prompt, /"cwd":"\/home\/me"/);
  assert.doesNotMatch(prompt, /powershell/i);
  assert.doesNotMatch(prompt, /C:\\/);
});

test('extension: the rendered prompt matches the machine (Windows)', () => {
  const t = loadBackground();
  connect(t, { platform: 'win32', capabilities: ['powershell', 'pwsh', 'cmd', 'node'], defaultRuntime: 'powershell' });
  const prompt = t.renderAgentPrompt(t.DEFAULT_AGENT_PROMPT);
  assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
  assert.match(prompt, /runs Windows/);
  assert.match(prompt, /one of: powershell, pwsh, cmd, node, http\./);
  assert.match(prompt, /"runtime":"powershell"/);
  assert.match(prompt, /"cwd":"C:\\\\Users\\\\me"/);
});

test('extension: every arbiter example in the rendered prompt is valid JSON', () => {
  for (const [platform, capabilities, runtime] of [
    ['linux', ['bash', 'node'], 'bash'],
    ['win32', ['powershell', 'cmd'], 'powershell'],
  ]) {
    const t = loadBackground();
    connect(t, { platform, capabilities, defaultRuntime: runtime });
    const examples = [];
    for (const line of t.renderAgentPrompt(t.DEFAULT_AGENT_PROMPT).split('\n')) {
      // Pull the first balanced {...} object out of the line (some sit inside bullets).
      const start = line.indexOf('{"');
      if (start === -1) continue;
      let depth = 0;
      for (let i = start; i < line.length; i += 1) {
        if (line[i] === '{') depth += 1;
        if (line[i] === '}' && (depth -= 1) === 0) {
          examples.push(line.slice(start, i + 1));
          break;
        }
      }
    }
    assert.ok(examples.length >= 7, `expected the prompt examples on ${platform}, found ${examples.length}`);
    for (const json of examples) assert.doesNotThrow(() => JSON.parse(json), `${platform}: ${json}`);
  }
});

test('extension: a saved copy of the old Windows-only prompt is upgraded', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash'], defaultRuntime: 'bash' });
  const settings = t.normalizeSettings({ agentPromptTemplate: t.LEGACY_AGENT_PROMPT_V1 });
  assert.equal(settings.agentPromptTemplate, t.DEFAULT_AGENT_PROMPT);
  assert.ok(t.isStockPrompt(t.LEGACY_AGENT_PROMPT_V1));
});

test('extension: a rendered stock prompt round-trips to the stock template', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash'], defaultRuntime: 'bash' });
  const rendered = t.renderAgentPrompt(t.DEFAULT_AGENT_PROMPT);
  assert.equal(t.normalizeSettings({ agentPromptTemplate: rendered }).agentPromptTemplate, t.DEFAULT_AGENT_PROMPT);
  assert.equal(t.normalizeSettings({}).agentPromptTemplate, t.DEFAULT_AGENT_PROMPT);
});

test('extension: a customized prompt is preserved and may use placeholders', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash'], defaultRuntime: 'bash' });
  const custom = 'Be terse. Use {{default_runtime}} on {{os}}.';
  const settings = t.normalizeSettings({ agentPromptTemplate: custom });
  assert.equal(settings.agentPromptTemplate, custom);
  assert.equal(t.renderAgentPrompt(custom), 'Be terse. Use bash on Linux.');
  assert.equal(t.renderAgentPrompt('Keep {{unknown_key}} as written.'), 'Keep {{unknown_key}} as written.');
});

test('extension: the prompt teaches the file actions and warns about the access mode', () => {
  const t = loadBackground();
  connect(t, { platform: 'linux', capabilities: ['bash'], defaultRuntime: 'bash' });
  const prompt = t.renderAgentPrompt(t.DEFAULT_AGENT_PROMPT);
  assert.match(prompt, /fs\.read \{path,startLine,endLine,maxBytes\}/);
  assert.match(prompt, /"action":"fs\.patch","path":"\/home\/me\/project\/app\.js"/);
  assert.match(prompt, /"action":"fs\.write","path":"\/home\/me\/project\/notes\.txt"/);
  assert.match(prompt, /a card in Ask mode, refused in Read-only mode, applied directly in Full mode/);
});

test('extension: file actions reject malformed input before touching the service', async () => {
  const t = loadBackground();
  const run = (action, payload) => t.handleSessionRequest({ action, payload }, null);

  assert.match((await run('fs.read', {})).error, /path is required/i);
  assert.match((await run('fs.write', { path: '/x' })).error, /content/i);
  assert.match((await run('fs.write', { path: '/x', content: 'a'.repeat(200001) })).error, /too long/i);
  assert.match((await run('fs.patch', { path: '/x' })).error, /between 1 and 50 edits/i);
  assert.match((await run('fs.patch', { path: '/x', edits: [] })).error, /between 1 and 50 edits/i);
  assert.match((await run('fs.patch', { path: '/x', edits: [{ replace: 'y' }] })).error, /"find"/);
  assert.match((await run('fs.patch', { path: '/x', edits: [{ find: '', replace: 'y' }] })).error, /"find"/);
  const tooMany = Array.from({ length: 51 }, () => ({ find: 'a', replace: 'b' }));
  assert.match((await run('fs.patch', { path: '/x', edits: tooMany })).error, /between 1 and 50 edits/i);

  // Valid input gets as far as the (absent) service connection.
  assert.match((await run('fs.write', { path: '/x', content: 'ok' })).error, /Not connected/);
  assert.match((await run('fs.patch', { path: '/x', edits: [{ find: 'a', replace: 'b' }] })).error, /Not connected/);
  assert.match((await run('fs.read', { path: '/x', startLine: 3, endLine: 9 })).error, /Not connected/);
});
