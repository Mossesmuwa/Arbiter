/* Sandbox capability reporting.
 *
 * This module is deliberately honest: Node cannot create a Windows Job Object
 * without a native helper, so on Windows the sandbox is reported as unavailable
 * and never as enforced. On Linux, cgroup v2 limits require the service to be
 * delegated a cgroup by systemd, which this module does not attempt to arrange.
 * `applySandbox` therefore never claims to have applied a limit it did not.
 */

import fs from 'node:fs';

const CGROUP_CONTROLLERS = '/sys/fs/cgroup/cgroup.controllers';
const WINDOWS_NOTE = 'Requires a native job-object helper; not bundled';

function sandboxSettings(config) {
  const runner = config && typeof config === 'object' ? config.runner : null;
  const sandbox = runner && typeof runner === 'object' ? runner.sandbox : null;
  return sandbox && typeof sandbox === 'object' ? sandbox : {};
}

function sandboxEnabled(config) {
  return Boolean(sandboxSettings(config).enabled);
}

function probeCgroupV2() {
  let present = false;
  let writable = false;
  try {
    present = fs.existsSync(CGROUP_CONTROLLERS);
    if (present) {
      fs.accessSync(CGROUP_CONTROLLERS, fs.constants.W_OK);
      writable = true;
    }
  } catch {
    writable = false;
  }
  return { present, writable };
}

/**
 * Report what sandbox mechanism exists on this platform. `available` is
 * factual; it is never upgraded just because the feature is enabled in config.
 */
export function describeSandbox({ platform = process.platform, config } = {}) {
  const notes = [];
  let available = false;
  let kind = 'none';

  if (platform === 'win32') {
    notes.push(WINDOWS_NOTE);
  } else if (platform === 'linux') {
    const { present, writable } = probeCgroupV2();
    if (present && writable) {
      available = true;
      kind = 'cgroup-v2';
      notes.push('cgroup v2 controllers are present; applying limits requires a delegated cgroup (not attempted)');
    } else if (present) {
      notes.push('cgroup v2 controllers exist but are not writable from this process');
    } else {
      notes.push('cgroup v2 controllers are not available on this system');
    }
  } else {
    notes.push(`No sandbox mechanism is implemented for platform: ${platform}`);
  }

  if (!sandboxEnabled(config)) notes.push('disabled in settings');

  return { available, kind, enforced: [], notes };
}

/**
 * Attempt to apply sandbox limits to a spawned child. Node cannot do this
 * portably, so the result always says `applied:false` with an honest reason.
 * Never throws.
 */
export function applySandbox(child, { config, platform = process.platform } = {}) {
  try {
    if (platform === 'win32') {
      return { applied: false, kind: 'none', enforced: [], reason: 'unsupported' };
    }

    const description = describeSandbox({ platform, config });
    if (platform === 'linux' && description.kind === 'cgroup-v2') {
      return { applied: false, kind: description.kind, enforced: [], reason: 'delegation-required' };
    }
    return { applied: false, kind: description.kind, enforced: [], reason: 'unsupported' };
  } catch {
    return { applied: false, kind: 'none', enforced: [], reason: 'unsupported' };
  }
}

/** Async health probe: describe the sandbox and whether it is actually active. */
export async function sandboxHealth({ platform = process.platform, config } = {}) {
  const description = describeSandbox({ platform, config });
  const enabled = sandboxEnabled(config);
  return {
    ...description,
    enabled,
    ok: description.available && enabled,
  };
}

export default describeSandbox;
