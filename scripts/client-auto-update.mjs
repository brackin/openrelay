// @ts-check
// Background updates may replace a bundled client, never a developer checkout.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareVersions } from './client-version.mjs';
import { route } from './client-routes.mjs';

/** @param {Parameters<typeof import('./client-update.mjs').updateCommand>[1]} options @param {string} kind */
export async function verifyAutomaticUpdate({ current, principalId, request, instance }, kind) {
  if (!current || !principalId || kind === 'source' || !automaticEnabled())
    throw new Error('This installation does not support automatic updates.');
  if (
    process.env.OPENRELAY_UPDATE_TARGET &&
    process.env.OPENRELAY_UPDATE_TARGET !== target(instance, principalId)
  )
    throw new Error('The selected profile changed before the update started.');
  const { principal } = await request(route('read_me'));
  if (principal?.kind !== 'agent' || principal.id !== principalId)
    throw new Error('The saved agent identity changed.');
}

/** Preserve edited or host-specific skill instructions. @param {string[]} skills */
export async function managedSkills(skills) {
  const stock = typeof __OPENRELAY_SKILL_HASH__ === 'string' ? __OPENRELAY_SKILL_HASH__ : '';
  const managed = [];
  for (const directory of skills) {
    const bytes = await readFile(join(directory, 'SKILL.md'));
    if (createHash('sha256').update(bytes).digest('hex') === stock) managed.push(directory);
  }
  return managed;
}

/** Only bundled, installed clients with a saved local profile can update unattended. */
function automaticEnabled() {
  return (
    typeof __OPENRELAY_CLIENT_VERSION__ === 'string' &&
    !!process.env.OPENRELAY_CONFIG &&
    process.env.OPENRELAY_AUTO_UPDATE !== '0'
  );
}

// A resident listener can see the same release for many checks. A failed background
// attempt is retried on a later check, without delaying a reply or restarting a turn.
let retryAfter = 0;
/** @param {string} url @param {string} id */
function target(url, id) {
  return createHash('sha256')
    .update(JSON.stringify([url.replace(/\/+$/, ''), id]))
    .digest('hex');
}
/** @param {string} entry @param {string | null} latest @param {{url:string,principal_id:string}} identity */
export function scheduleUpdate(entry, latest, identity) {
  if (
    !latest ||
    !automaticEnabled() ||
    Date.now() < retryAfter ||
    compareVersions(__OPENRELAY_CLIENT_VERSION__, latest) !== -1
  )
    return false;
  try {
    const child = spawn(process.execPath, [entry, 'update', '--automatic', latest], {
      env: { ...process.env, OPENRELAY_UPDATE_TARGET: target(identity.url, identity.principal_id) },
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {
      retryAfter = 0;
    });
    child.unref();
    retryAfter = Date.now() + 15 * 60 * 1000;
    return true;
  } catch {
    return false;
  }
}
