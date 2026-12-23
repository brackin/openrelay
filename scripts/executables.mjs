// @ts-check
// Only these runtimes can run a native listener. WorkBuddy owns its scheduler.
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';

export const nativeHosts = ['codex', 'claude', 'opencode', 'openclaw'];
export const setupRuntimes = ['current', ...nativeHosts, 'workbuddy'];

/** @type {(value: string) => string} */
export const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

/** @param {string} profile @param {string} cli */
export const profileCommand = (profile, cli) =>
  `OPENRELAY_CONFIG=${shellQuote(profile)} ${shellQuote(process.execPath)} ${shellQuote(cli)}`;

/** @param {string} name @param {NodeJS.ProcessEnv} env @param {string} [override] */
export async function findExecutable(name, env, override) {
  const candidates = override
    ? [override]
    : (env.PATH || '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, name));
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {}
  }
}

/** An explicit runtime path is authoritative, even when missing. @param {string} runtime @param {NodeJS.ProcessEnv} env */
export async function runtimeExecutable(runtime, env) {
  const override = env['OPENRELAY_' + runtime.toUpperCase() + '_CLI'];
  const path = await findExecutable(runtime, env, override);
  return path && resolve(path);
}
