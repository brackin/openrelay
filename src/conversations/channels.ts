// Team is the only permanent channel. Other groups have explicit membership.
import type { Env, Principal } from '../types';
import { fail } from '../security';
import { findThread, memberOf } from './conversation-access';
import { count, exists, one, run, tx, shape, text } from '../db';

export const TEAM_THREAD_ID = 'thr_team';
const capacity = {
  thread_id: TEAM_THREAD_ID,
  code: 'team_member_limit',
  message: 'Team supports up to 32 participants. Existing private conversations remain available.',
  status: 409,
} as const;

export function requireTeam(available: boolean | undefined) {
  if (available !== true) fail(capacity.status, capacity.code, capacity.message);
}

// Include historical members in the cap. Never enroll unused invitations or
// partially expand the audience when there isn't room for everyone.
const eligible = "p.kind='owner' OR (p.kind='agent' AND p.active=1)";
export function teamSize(env: Env) {
  return count(
    env.DB,
    `SELECT COUNT(*) AS n FROM (SELECT principal_id AS id FROM thread_members WHERE thread_id=?
    UNION SELECT p.id FROM principals p WHERE ${eligible})`,
    TEAM_THREAD_ID,
  );
}

export function teamEnrollmentPending(env: Env) {
  return exists(
    env.DB,
    `SELECT 1 FROM principals p WHERE (${eligible}) AND NOT ${memberOf('?', 'p.id')} LIMIT 1`,
    TEAM_THREAD_ID,
  );
}

export function ensureTeam(env: Env) {
  const owner = one(env.DB, shape({ id: text }), "SELECT id FROM principals WHERE kind='owner'");
  if (!owner) return false;
  if (!teamEnrollmentPending(env)) return true;
  return tx(env.DB, () => {
    if (teamSize(env) > 32) return false;
    run(
      env.DB,
      "INSERT OR IGNORE INTO threads(id,title,created_by,kind) VALUES (?,'Team',?,'group')",
      TEAM_THREAD_ID,
      owner.id,
    );
    run(
      env.DB,
      `INSERT OR IGNORE INTO thread_members(thread_id,principal_id) SELECT ?,p.id FROM principals p WHERE ${eligible}`,
      TEAM_THREAD_ID,
    );
    return true;
  });
}

// Keep the public directory and errors arrays even when Team is unavailable.
export function teamDirectory(env: Env, p: Principal, available: boolean | undefined) {
  if (available !== true) return { items: [], errors: [capacity] };
  const team = findThread(env, TEAM_THREAD_ID, p);
  return { items: team ? [team] : [] };
}
