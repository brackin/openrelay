// @ts-check
// Only these runtimes can run a native listener.
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';

export const nativeHosts = ['codex', 'claude', 'hermes', 'opencode', 'openclaw'];
export const setupRuntimes = ['current', ...nativeHosts];

/** @type {(value: string) => string} */
export const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

/** An explicit runtime path is authoritative, even when missing. @param {string} runtime @param {NodeJS.ProcessEnv} env */
export async function runtimeExecutable(runtime, env) {
  const override = env['OPENRELAY_' + runtime.toUpperCase() + '_CLI'];
  const candidates = override
    ? [override]
    : (env.PATH || '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, runtime));
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
      if (!(await stat(path)).isFile()) continue;
    } catch {
      continue;
    }
    return resolve(path);
  }
}
