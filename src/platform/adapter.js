/**
 * Platform adapter contract.
 *
 * Arbiter's execution engine never calls OS-specific APIs directly. Windows and
 * Linux adapters implement this same interface and are returned by
 * `createPlatformAdapter()`. Linux is experimental and exercised by CI; see
 * docs/LINUX.md.
 */
export class PlatformAdapter {
  /** Stable identifier, e.g. "win32" or "linux". */
  get id() {
    return 'base';
  }

  /** Human-readable platform name. */
  get name() {
    return 'Base platform';
  }

  /** Initialise tool detection, versions, and caches. */
  async init() {
    throw new Error('PlatformAdapter.init() is not implemented');
  }

  /** Capability strings advertised in hello.ok. */
  get capabilities() {
    return [];
  }

  /** Runtimes in the order a client should prefer them when none is named. */
  get preferredRuntimes() {
    return [];
  }

  /**
   * Runtime used when a client does not name one: the first preferred runtime
   * this machine actually has, or null when no command runtime is available.
   */
  get defaultRuntime() {
    const available = new Set(this.capabilities);
    return this.preferredRuntimes.find((runtime) => available.has(runtime)) || null;
  }

  /**
   * Build a spawn descriptor for a runtime.
   * @param {'powershell'|'pwsh'|'cmd'|'node'|'python'} runtime
   * @param {string} command
   * @param {{cwd: string}} options
   * @returns {{file: string, args: string[], cleanup?: () => void}}
   */
  buildSpawn(_runtime, _command, _options) {
    throw new Error('PlatformAdapter.buildSpawn() is not implemented');
  }

  /**
   * Build a spawn descriptor for a long-lived interactive session.
   * @param {'powershell'|'pwsh'|'cmd'|'node'|'python'} runtime
   * @param {{cwd: string}} options
   * @returns {{file: string, args: string[], cleanup?: () => void}}
   */
  buildPersistent(_runtime, _options) {
    throw new Error('PlatformAdapter.buildPersistent() is not implemented');
  }

  /**
   * Options passed to child_process.spawn.
   * @param {string} cwd
   * @param {{stdin?: boolean}} [options]
   * @returns {import('node:child_process').SpawnOptions}
   */
  spawnOptions(_cwd, _options) {
    throw new Error('PlatformAdapter.spawnOptions() is not implemented');
  }

  /**
   * Kill a process and its descendants. Must be best-effort and never throw.
   * @param {number|null} pid
   * @param {import('node:child_process').ChildProcess|null} child
   */
  killTree(_pid, _child) {
    throw new Error('PlatformAdapter.killTree() is not implemented');
  }

  /** Show a native notification. Best-effort. */
  async notify(_notification) {
    throw new Error('PlatformAdapter.notify() is not implemented');
  }

  /** Reveal a path in the native file manager. */
  async openPath(_target) {
    throw new Error('PlatformAdapter.openPath() is not implemented');
  }

  /** Return a plain object describing the machine and runtimes. */
  async getSystemInfo() {
    throw new Error('PlatformAdapter.getSystemInfo() is not implemented');
  }

  /** @returns {Promise<{enabled: boolean, command: string|null}>} */
  async getStartup() {
    throw new Error('PlatformAdapter.getStartup() is not implemented');
  }

  /** @returns {Promise<{enabled: boolean, command: string|null}>} */
  async setStartup(_enabled) {
    throw new Error('PlatformAdapter.setStartup() is not implemented');
  }

  /** Release any resources. */
  async dispose() {}
}
