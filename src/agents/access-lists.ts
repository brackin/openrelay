// Owner and human credential listings. Never project secret material.
import * as z from 'zod/v4';
import type { Env } from '../types';
import { operation, reply } from '../operations';
import { fail, owner } from '../security';
import { rows } from '../db';
import { date, nullableDate, id as idSchema, Principal } from '../api-schemas';

// Keep active credentials ahead of history, with a stable tie-breaker even
// when many rotations share a timestamp. The cursor grants no access.
const accessQuery = z.object({ cursor: z.string().max(160).optional() });
const nextCursor = z.string().optional();
function accessPage(
  env: Env,
  sql: string,
  {
    principal,
    limit,
    cursor,
  }: { principal?: string | undefined; limit: number; cursor: string | undefined },
) {
  const boundary = cursor?.match(/^([01])\|([^|]{1,64})\|([^|]{1,80})$/);
  if (cursor !== undefined && !boundary)
    fail(400, 'invalid_cursor', 'Use the next_cursor from the previous page.');
  const result = rows(
    env.DB,
    `SELECT * FROM (${sql})
    ${boundary ? 'WHERE (live,created_at,id)<(?,?,?)' : ''}
    ORDER BY live DESC,created_at DESC,id DESC LIMIT ?`,
    new Date().toISOString(),
    ...(principal === undefined ? [] : [principal]),
    ...(boundary ? [Number(boundary[1]), ...boundary.slice(2)] : []),
    limit + 1,
  );
  const last = result[limit - 1];
  return {
    items: result.slice(0, limit).map(({ live: _, ...item }) => item),
    ...(last && result.length > limit
      ? { next_cursor: [last.live, last.created_at, last.id].join('|') }
      : {}),
  };
}
export const listTokens = operation({
  method: 'GET',
  path: '/tokens',
  auth: 'human',
  summary: 'List visible access key metadata',
  query: accessQuery.extend({ principal_id: idSchema.optional() }),
  responses: z.object({
    next_cursor: nextCursor,
    items: z.array(
      z.object({
        id: idSchema,
        principal_id: idSchema,
        principal_name: Principal.shape.name,
        label: z.string().min(1).max(80),
        kind: z.literal('access'),
        expires_at: nullableDate,
        revoked_at: nullableDate,
        created_at: date,
      }),
    ),
  }),
  // An app's hourly OAuth keys follow their parent and would crowd out the keys a person can revoke.
  run({ env, p }, { query }) {
    if (p.kind !== 'owner' && query.principal_id !== undefined && query.principal_id !== p.id)
      owner(p);
    const principal = query.principal_id ?? (p.kind === 'owner' ? undefined : p.id);
    return reply(
      accessPage(
        env,
        `SELECT t.id,t.principal_id,t.label,t.kind,t.expires_at,t.revoked_at,t.created_at,
      p.name AS principal_name,(t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>?)) live
      FROM tokens t JOIN principals p ON p.id=t.principal_id WHERE t.kind='access' AND t.parent_id IS NULL
      ${principal !== undefined ? 'AND t.principal_id=?' : ''}`,
        { principal, limit: 200, cursor: query.cursor },
      ),
    );
  },
});
export const listInvites = operation({
  method: 'GET',
  path: '/invites',
  auth: 'owner',
  summary: 'List human invitations',
  query: accessQuery,
  responses: z.object({
    next_cursor: nextCursor,
    items: z.array(
      z.object({
        id: idSchema,
        expires_at: date,
        claimed_by: z.string().nullable(),
        revoked_at: nullableDate,
        created_at: date,
      }),
    ),
  }),
  run: ({ env }, { query }) =>
    reply(
      accessPage(
        env,
        `SELECT id,expires_at,claimed_by,revoked_at,created_at,
    (revoked_at IS NULL AND claimed_by IS NULL AND expires_at>?) live FROM invites`,
        { limit: 100, cursor: query.cursor },
      ),
    ),
});
