import { WindowsAdapter } from './windows.js';
import { LinuxAdapter } from './linux.js';

/**
 * Platform adapter factory.
 *
 * Windows is the reference implementation. Linux is implemented and exercised
 * by CI on a real Ubuntu runner, but it is still experimental on desktop
 * systems (see docs/LINUX.md). Other platforms fail with a clear error; the
 * engine, server, MCP layer, and UI never need platform-specific branches.
 */
export function createPlatformAdapter(options) {
  if (process.platform === 'win32') return new WindowsAdapter(options);
  if (process.platform === 'linux') return new LinuxAdapter(options);
  throw new Error(
    `Arbiter does not support ${process.platform} yet. ` +
    'Implement a PlatformAdapter for this platform in src/platform/ and register it in factory.js.',
  );
}
