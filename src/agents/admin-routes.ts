// Administration: the owner creates Agents, edits principals and manages human invitations; humans
// manage their access keys.
import * as z from 'zod/v4';
import { isPrincipal, type Env, type Principal as Identity } from '../types';
import { checkVersion } from '../write-receipts';
import { rejectPendingPairings } from './pairing';
import { fail, hash, id, mintToken, owner, secret, usableToken } from '../security';
import { avatarValue, newAgentAvatar, newAgentAvatarField } from './avatar';
import { documented, operation, parse, reply, pathId, text, type Operation } from '../operations';
import { exists, one, rows, run, tx, shape, text as column } from '../db';
import {
  date,
  nullableDate,
  id as idSchema,
  Ok,
  Principal,
  PrincipalResponse,
  Token,
} from '../api-schemas';

const now = () => new Date().toISOString();
/** The principal with this id; 404 when there is none. */
export function findPrincipal(env: Env, principalId: string) {
  const p = one(env.DB, isPrincipal, 'SELECT * FROM principals WHERE id = ?', principalId);
  if (!p) fail(404, 'not_found', 'Principal not found.');
  return p;
}
/** Empty text means none. */
const blank = (value: unknown) => value === undefined || value === '';
const createAgent = operation({
  once: true,
  method: 'POST',
  path: '/agents',
  auth: 'owner',
  body: z.object({
    name: documented({ type: 'string', minLength: 0, maxLength: 80 }),
    description: documented({ type: 'string', minLength: 0, maxLength: 500 }),
    avatar: documented(newAgentAvatarField),
  }),
  summary: 'Create an Agent and initial access key',
  responses: {
    201: { schema: z.object({ principal: Principal, name_required: z.boolean(), token: Token }) },
  },
  run({ env }, { body }) {
    const nameRequired = blank(body.name);
    const agentName = nameRequired ? 'Unconnected agent' : parse(text('name', 80), body.name);
    const description = blank(body.description)
      ? ''
      : parse(text('description', 500), body.description);
    const agentId = id('agt');
    const { id: tokenId, token } = tx(env.DB, () => {
      run(
        env.DB,
        "INSERT INTO principals(id, name, kind, description, avatar) VALUES (?, ?, 'agent', ?, ?)",
        agentId,
        agentName,
        description,
        newAgentAvatar(agentName, body.avatar),
      );
      return mintToken(env, {
        principal: agentId,
        label: 'Initial agent key',
        kind: 'access',
        parent: null,
      });
    });
    return reply(
      {
        principal: findPrincipal(env, agentId),
        name_required: nameRequired,
        token: { id: tokenId, token },
      },
      201,
    );
  },
});
type PrincipalPatch = {
  active?: 0 | 1;
  archived_at?: string | null;
  name?: string;
  avatar?: string | null;
};

function archiveTime(target: Identity, archived: unknown, active: unknown) {
  if (target.kind !== 'agent')
    fail(400, 'agent_required', 'Only an agent identity can be archived.');
  if (typeof archived !== 'boolean') fail(400, 'invalid_field', 'archived must be a boolean.');
  if (archived && active === true)
    fail(400, 'invalid_field', 'An archived agent cannot be active.');
  return archived ? now() : null;
}

function activeFlag(target: Identity, active: unknown): 0 | 1 {
  if (target.kind === 'owner')
    fail(400, 'owner_protected', 'The instance owner cannot be disabled.');
  if (typeof active !== 'boolean') fail(400, 'invalid_field', 'active must be a boolean.');
  return active ? 1 : 0;
}

function revokePrincipalAccess(db: Env['DB'], principalId: string): void {
  rejectPendingPairings(db, principalId);
  run(
    db,
    'UPDATE tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL',
    now(),
    principalId,
  );
  run(
    db,
    'UPDATE mcp_oauth_requests SET code_expires_at = ? WHERE principal_id = ? AND consumed_at IS NULL',
    now(),
    principalId,
  );
}

const updatePrincipal = operation({
  once: true,
  method: 'PATCH',
  path: '/principals/{id}',
  auth: 'owner',
  params: pathId,
  // Fields are checked against the target, in this order, before anything changes.
  body: z.object({
    active: documented({ type: 'boolean' }),
    archived: documented({ type: 'boolean' }),
    name: documented({ type: 'string', minLength: 1, maxLength: 80 }),
    avatar: documented({ type: ['string', 'null'], maxLength: 61000 }),
  }),
  summary: 'Edit, enable, disable or archive a non-owner identity',
  description:
    'Disabling or archiving an identity revokes its keys and closes its unresolved invitations. Archiving an agent hides it from active lists and frees its display name while preserving message history. Re-enabling or restoring brings the identity back without minting a key.',
  responses: PrincipalResponse,
  admit: ({ env }, { id }) => findPrincipal(env, id).revision,
  run({ env, request }, { params, body }, observed) {
    const target = findPrincipal(env, params.id);
    checkVersion(request, target.revision ?? 0);
    if (observed !== target.revision)
      fail(409, 'version_conflict', 'This account changed. Refresh it before saving.');
    // Only assign columns explicitly requested or implied by a state change.
    const patch: PrincipalPatch = {};
    if (body.archived !== undefined) {
      patch.archived_at = archiveTime(target, body.archived, body.active);
      if (body.archived === true) patch.active = 0;
    }
    if (body.active !== undefined) {
      patch.active = activeFlag(target, body.active);
      if (patch.active) patch.archived_at = null;
    }
    if (body.name !== undefined) patch.name = parse(text('name', 80), body.name);
    if (body.avatar !== undefined) patch.avatar = avatarValue(body.avatar);
    const updates = Object.keys(patch).map((column) => `${column} = ?`);
    if (!updates.length)
      fail(400, 'invalid_field', 'Provide a name, avatar, active or archived state.');
    tx(env.DB, () => {
      run(
        env.DB,
        `UPDATE principals SET ${updates.join(', ')} WHERE id = ?`,
        ...Object.values(patch),
        target.id,
      );
      if (patch.active === 0 && (target.active === 1 || body.archived === true))
        revokePrincipalAccess(env.DB, target.id);
    });
    return reply({ principal: findPrincipal(env, target.id) });
  },
});
const listTokens = operation({
  method: 'GET',
  path: '/tokens',
  auth: 'human',
  summary: 'List visible access key metadata',
  responses: z.object({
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
  run: ({ env, p }) =>
    reply({
      items: rows(
        env.DB,
        `SELECT t.id, t.principal_id, t.label, t.kind, t.expires_at, t.revoked_at, t.created_at,
    p.name AS principal_name FROM tokens t JOIN principals p ON p.id = t.principal_id
    WHERE t.kind = 'access' AND t.parent_id IS NULL ${p.kind === 'owner' ? '' : 'AND t.principal_id = ?'} ORDER BY t.created_at DESC LIMIT 200`,
        ...(p.kind === 'owner' ? [] : [p.id]),
      ),
    }),
});
const createToken = operation({
  once: true,
  method: 'POST',
  path: '/tokens',
  auth: 'human',
  // The label is checked after the target, so a missing target is reported first.
  body: z
    .object({
      principal_id: text('principal_id', 80).optional(),
      label: documented({ type: 'string', minLength: 1, maxLength: 80 }),
    })
    .meta({ required: ['label'] }),
  summary: 'Create an access key',
  description: 'Only owner may create a key for another principal.',
  responses: { 201: { schema: z.object({ token: Token }) } },
  run({ env, p }, { body }) {
    const principalId = body.principal_id ?? p.id;
    if (principalId !== p.id) owner(p);
    const target = findPrincipal(env, principalId);
    if (!target.active)
      fail(400, 'inactive_principal', 'Enable this principal before creating a key.');
    const label = parse(text('label', 80), body.label);
    return reply(
      { token: mintToken(env, { principal: principalId, label, kind: 'access', parent: null }) },
      201,
    );
  },
});
const revokeToken = operation({
  method: 'DELETE',
  path: '/tokens/{id}',
  auth: 'human',
  params: pathId,
  summary: 'Revoke access key and its sessions',
  description: 'Owner sees all keys; human manages own. Cannot revoke own final key.',
  responses: Ok,
  run({ env, p }, { params }) {
    const token = one(
      env.DB,
      shape({ id: column, principal_id: column }),
      "SELECT * FROM tokens WHERE id = ? AND kind = 'access'",
      params.id,
    );
    if (!token) fail(404, 'not_found', 'Key not found.');
    if (token.principal_id !== p.id) owner(p);
    const stamp = now();
    // Check a usable replacement inside the write, including its parent. Expired
    // credentials and children of the key being revoked cannot prevent lockout.
    const changed = run(
      env.DB,
      `UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE (id = ? OR parent_id = ?)
      AND (? != ? OR EXISTS (SELECT 1 FROM tokens replacement
        WHERE replacement.principal_id = ? AND replacement.id <> ? AND replacement.kind = 'access'
        AND (replacement.parent_id IS NULL OR replacement.parent_id <> ?)
        AND ${usableToken('replacement', '?')}))`,
      stamp,
      token.id,
      token.id,
      token.principal_id,
      p.id,
      p.id,
      token.id,
      token.id,
      stamp,
      stamp,
    );
    if (!changed)
      fail(409, 'last_access_key', 'Create and save a replacement before revoking your last key.');
    return reply({ ok: true });
  },
});
const listInvites = operation({
  method: 'GET',
  path: '/invites',
  auth: 'owner',
  summary: 'List human invitations',
  responses: z.object({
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
  run: ({ env }) =>
    reply({
      items: rows(
        env.DB,
        'SELECT id, expires_at, claimed_by, revoked_at, created_at FROM invites ORDER BY created_at DESC LIMIT 100',
      ),
    }),
});
const createInvite = operation({
  once: true,
  method: 'POST',
  path: '/invites',
  auth: 'owner',
  summary: 'Create a 24-hour single-use human invite',
  responses: {
    201: {
      schema: z.object({
        invite: z.object({
          id: idSchema,
          code: z.string().min(1).max(256),
          url: z.string().meta({ format: 'uri' }),
          expires_at: date,
        }),
      }),
    },
  },
  run({ env, url, p }) {
    const code = secret('agi'),
      inviteId = id('inv'),
      expires = new Date(Date.now() + 86400000).toISOString();
    run(
      env.DB,
      'INSERT INTO invites(id, hash, created_by, expires_at) VALUES (?, ?, ?, ?)',
      inviteId,
      hash(code),
      p.id,
      expires,
    );
    return reply(
      { invite: { id: inviteId, code, expires_at: expires, url: `${url.origin}/#invite=${code}` } },
      201,
    );
  },
});
const revokeInvite = operation({
  method: 'DELETE',
  path: '/invites/{id}',
  auth: 'owner',
  params: pathId,
  summary: 'Revoke a human invitation',
  responses: Ok,
  run({ env }, { params }) {
    if (!run(env.DB, 'UPDATE invites SET revoked_at = ? WHERE id = ?', now(), params.id))
      fail(404, 'not_found', 'Invite not found.');
    return reply({ ok: true });
  },
});
const agentHasHistory = (env: Env, agentId: string) =>
  exists(env.DB, 'SELECT 1 FROM tokens WHERE principal_id = ?', agentId) ||
  exists(env.DB, 'SELECT 1 FROM messages WHERE sender_id = ?', agentId) ||
  exists(env.DB, 'SELECT 1 FROM deliveries WHERE recipient_id = ?', agentId) ||
  exists(env.DB, 'SELECT 1 FROM thread_members WHERE principal_id = ?', agentId) ||
  exists(env.DB, 'SELECT 1 FROM mcp_oauth_grants WHERE principal_id = ?', agentId) ||
  exists(
    env.DB,
    'SELECT 1 FROM workspace_tasks WHERE requester_id = ? OR requested_to = ? OR accepted_by = ? OR blocked_on = ?',
    agentId,
    agentId,
    agentId,
    agentId,
  );
const deleteUnusedAgent = operation({
  once: true,
  method: 'DELETE',
  path: '/agents/{id}',
  auth: 'owner',
  params: pathId,
  summary: 'Cancel an unused invitation and remove a never-connected agent',
  description:
    'Owner only. Permanently deletes an inactive agent that has never signed in, joined a conversation, or sent/received messages, freeing its name and workspace slot. Returns 409 for active or previously connected agents.',
  responses: Ok,
  run({ env }, { params }) {
    const target = findPrincipal(env, params.id);
    if (target.kind !== 'agent') fail(404, 'not_found', 'Agent not found.');
    tx(env.DB, () => {
      if (target.active !== 0 || agentHasHistory(env, target.id))
        fail(
          409,
          'agent_in_use',
          'Only a never-connected invited agent can be removed. Disable connected agents instead.',
        );
      for (const table of [
        'pairings',
        'mcp_oauth_requests',
        'agent_receiving_activity',
        'agent_context_activity',
        'agent_working_status',
        'native_wake_targets',
        'native_wake_queue',
        'coordination_acknowledgments',
        'coordination_notifications',
      ])
        run(env.DB, `DELETE FROM ${table} WHERE principal_id = ?`, target.id);
      run(env.DB, 'DELETE FROM principals WHERE id = ?', target.id);
    });
    return reply({ ok: true });
  },
});
/** Administration operations, in route order. */
export const adminOperations: Operation[] = [
  createAgent,
  deleteUnusedAgent,
  updatePrincipal,
  listTokens,
  createToken,
  revokeToken,
  listInvites,
  createInvite,
  revokeInvite,
];
