// Identity operations: status and setup, browser sessions, invitation redemption, the caller and
// principal discovery. Agent observation and administration are in agent-routes.ts and admin-routes.ts.
import * as z from 'zod/v4';
import pkg from '../../package.json';
import { isPrincipal, type Env } from '../types';
import {
  authenticate,
  browserSessionToken,
  equalsSecret,
  fail,
  hash,
  human,
  id,
  mintToken,
  sessionCookie,
} from '../security';
import { attentionOnly } from '../messages/message-pages';
import { recordInboxCheck } from '../delivery/receiving';
import { taskUpdates } from '../tasks/task-records';
import {
  documented,
  ifMatch,
  receiptHeader,
  operation,
  parse,
  publicOperation,
  reply,
  text,
  type Operation,
} from '../operations';
import { reserve, checkVersion } from '../write-receipts';
import { exists, many, one, run, tx, shape, text as column, num } from '../db';
import { Ok, Principal, PrincipalResponse } from '../api-schemas';
import { TaskUpdates } from '../tasks/task-schemas';
import { findPrincipal } from './admin-routes';

const now = () => new Date().toISOString();
const name = text('name', 80);
const secretText = (field: string, max: number) => text(field, max).meta({ writeOnly: true });
// The device keeps a high-entropy proof before sending the single-use request.
// Neither the proof nor the recovery credential is stored in plaintext by Relay.
const recoveryProof = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()
  .meta({ writeOnly: true });
function recover(
  env: Env,
  kind: 'owner' | 'human',
  { credential, proof }: { credential: string; proof: string | undefined },
) {
  if (proof === undefined) return;
  const token = 'agt_' + hash(JSON.stringify(['openrelay-recovery-v1', kind, credential, proof]));
  const prior = one(
    env.DB,
    shape({ principal_id: column }),
    `SELECT t.principal_id FROM tokens t JOIN principals p ON p.id=t.principal_id
 WHERE t.hash=? AND t.kind='access' AND t.revoked_at IS NULL AND t.expires_at IS NULL AND p.kind=? AND p.active=1`,
    hash(token),
    kind,
  );
  return { token, prior };
}
const createdHuman = {
  201: { schema: PrincipalResponse.extend({ access_key: z.string().min(1).max(256) }) },
};

const status = publicOperation({
  client: 'read_status',
  summary: 'Read initialization status',
  responses: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    revision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('Runtime content revision for packaged servers.'),
    initialized: z.boolean(),
  }),
  run: ({ env }) =>
    reply({
      name: 'openrelay',
      version: pkg.version,
      ...(env.RELEASE_REVISION === undefined ? {} : { revision: env.RELEASE_REVISION }),
      initialized: exists(env.DB, "SELECT 1 FROM principals WHERE kind = 'owner'"),
    }),
});
const setup = publicOperation({
  method: 'POST',
  path: '/setup',
  // The secret is checked after the instance confirms it can be set up.
  body: z
    .object({
      name: documented({ type: 'string', minLength: 1, maxLength: 80 }),
      recovery_proof: recoveryProof,
      setup_secret: documented({ type: 'string', minLength: 24, maxLength: 512, writeOnly: true }),
    })
    .meta({ required: ['name', 'setup_secret'] }),
  summary: 'Create the one instance owner',
  responses: createdHuman,
  run({ env }, { body }) {
    if (!env.SETUP_SECRET || env.SETUP_SECRET.length < 24)
      fail(
        503,
        'setup_unconfigured',
        'Set SETUP_SECRET to at least 24 random characters before initialization.',
      );
    const setupSecret = parse(text('setup_secret', 512), body.setup_secret);
    if (!equalsSecret(setupSecret, env.SETUP_SECRET))
      fail(403, 'invalid_setup_secret', 'Incorrect setup secret.');
    const saved = recover(env, 'owner', { credential: setupSecret, proof: body.recovery_proof });
    if (saved?.prior)
      return reply(
        { principal: findPrincipal(env, saved.prior.principal_id), access_key: saved.token },
        201,
      );
    const ownerName = parse(name, body.name),
      principalId = id('hum');
    const { token } = tx(env.DB, () => {
      if (exists(env.DB, "SELECT 1 FROM principals WHERE kind = 'owner'"))
        fail(409, 'already_initialized', 'This instance already has an owner.');
      run(
        env.DB,
        "INSERT INTO principals(id, name, kind) VALUES (?, ?, 'owner')",
        principalId,
        ownerName,
      );
      return mintToken(
        env,
        {
          principal: principalId,
          label: 'Owner recovery key',
          kind: 'access',
          parent: null,
        },
        saved?.token,
      );
    });
    return reply({ principal: findPrincipal(env, principalId), access_key: token }, 201);
  },
});
const signInBrowser = publicOperation({
  method: 'POST',
  path: '/session',
  origin: true,
  headers: receiptHeader,
  body: z.object({ access_key: secretText('access_key', 256) }),
  summary: 'Exchange a human access key for a browser session',
  description:
    'Human access keys only. Sets HttpOnly SameSite=Strict cookie. Requires exact same-origin Origin.',
  responses: PrincipalResponse,
  run({ request, env }, { body }) {
    // A pasted key with smart quotes or a line break cannot be sent as a header.
    if (!/^[\x21-\x7e]+$/.test(body.access_key))
      fail(401, 'unauthorized', 'Access key is invalid, expired, or revoked.');
    const identity = authenticate(
      new Request(request.url, { headers: { Authorization: `Bearer ${body.access_key}` } }),
      env,
    );
    human(identity.principal);
    if (identity.tokenKind !== 'access')
      fail(403, 'invalid_key_type', 'Use a human access key to sign in.');
    const session = tx(env.DB, () => {
      const key = request.headers.get('Idempotency-Key');
      if (
        key !== null &&
        reserve(env.DB, { actor: identity.tokenId, operation: 'session', key, body: {} })
      )
        fail(409, 'operation_applied', 'Session already created. Check your current session.');
      return mintToken(env, {
        principal: identity.principal.id,
        label: 'Browser session',
        kind: 'session',
        parent: identity.tokenId,
      });
    });
    return reply({ principal: identity.principal }, 200, {
      'Set-Cookie': sessionCookie(request, session.token),
    });
  },
});
const redeemInvite = publicOperation({
  method: 'POST',
  path: '/invites/redeem',
  body: z.object({ code: secretText('code', 256), name, recovery_proof: recoveryProof }),
  summary: 'Redeem a one-time invitation',
  responses: createdHuman,
  run({ env }, { body }) {
    const saved = recover(env, 'human', { credential: body.code, proof: body.recovery_proof });
    if (saved?.prior)
      return reply(
        { principal: findPrincipal(env, saved.prior.principal_id), access_key: saved.token },
        201,
      );
    const inviteHash = hash(body.code),
      principalId = id('hum');
    // Redemption and its recovery credential are one transaction. A failed key
    // write must leave the one-use invite available for a safe retry.
    const { token } = tx(env.DB, () => {
      if (
        !exists(
          env.DB,
          'SELECT 1 FROM invites WHERE hash = ? AND claimed_by IS NULL AND revoked_at IS NULL AND expires_at > ?',
          inviteHash,
          now(),
        )
      )
        fail(410, 'invalid_invite', 'Invite is expired, revoked, or already used.');
      run(
        env.DB,
        "INSERT INTO principals(id, name, kind) VALUES (?, ?, 'human')",
        principalId,
        body.name,
      );
      run(env.DB, 'UPDATE invites SET claimed_by = ? WHERE hash = ?', principalId, inviteHash);
      return mintToken(
        env,
        {
          principal: principalId,
          label: 'Human access key',
          kind: 'access',
          parent: null,
        },
        saved?.token,
      );
    });
    return reply({ principal: findPrincipal(env, principalId), access_key: token }, 201);
  },
});
/** Public operations, routed before any request is signed in. */
export const publicOperations: Operation[] = [status, setup, signInBrowser, redeemInvite];

const me = operation({
  client: 'read_me',
  auth: 'signed-in',
  summary: 'Read the authenticated identity',
  description:
    'Agents also receive task_updates: at most five accessible, unfinished nonarchived tasks requested from, accepted by, or blocked on this identity, plus open available work eligible for this agent, with has_more; these have no read cursor or ACK. ' +
    'Humans omit these agent hints.',
  responses: z.object({ principal: Principal, task_updates: TaskUpdates.optional() }),
  run({ request, env, p, identity }) {
    // Refresh the browser's cookie on restore, without minting an identity or writing storage.
    const token =
      !request.headers.has('Authorization') && identity.tokenKind === 'session'
        ? (browserSessionToken(request) ?? '')
        : '';
    return reply(
      { principal: p, ...(p.kind === 'agent' ? { task_updates: taskUpdates(env, p) } : {}) },
      200,
      token === '' ? {} : { 'Set-Cookie': sessionCookie(request, token) },
    );
  },
});
const probe = operation({
  client: 'probe',
  auth: 'signed-in',
  roles: ['agent'],
  query: z.object({ attention_only: attentionOnly }),
  summary: 'Check pending work without downloading messages or thread context',
  description:
    'Authenticated Agent-only idle check. Use attention_only=1 for automatic receiving. membership_cursor tracks the latest membership insertion for this principal. ' +
    'No message is acknowledged. Supported membership additions include joins to older threads; external SQL deletions require local cache invalidation.',
  responses: z.object({
    agent: Principal.pick({ id: true, name: true }),
    pending: z.boolean(),
    membership_cursor: z.string().min(1),
  }),
  run({ env, p }, { query }) {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may probe its inbox.');
    // Deleting the newest channel can reuse a rowid, so track membership transitions.
    // Keep idle probes on the pending index even when SQLite prefers the full ACK history.
    const { pending, membership_cursor } = one(
      env.DB,
      shape({ pending: num, membership_cursor: column }),
      `SELECT
      EXISTS (SELECT 1 FROM deliveries INDEXED BY ${query.attention_only ? 'deliveries_pending_attention' : 'deliveries_pending'}
        WHERE recipient_id = ? AND acked_at IS NULL ${query.attention_only ? 'AND wake_requested = 1' : ''}) AS pending,
      COALESCE((SELECT CAST(revision AS TEXT) FROM membership_versions WHERE principal_id=?),'0') AS membership_cursor`,
      p.id,
      p.id,
    ) ?? { pending: 0, membership_cursor: '0' };
    recordInboxCheck(env, p.id);
    return reply({ agent: { id: p.id, name: p.name }, pending: pending === 1, membership_cursor });
  },
});
const rename = operation({
  once: true,
  client: 'update_me',
  headers: ifMatch('principal revision'),
  auth: 'signed-in',
  roles: ['agent'],
  body: z.object({ name }),
  summary: 'Register or update your own Agent name',
  responses: PrincipalResponse,
  run({ env, p, request }, { body }) {
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an Agent may register its own name.');
    const current = findPrincipal(env, p.id);
    checkVersion(request, current.revision ?? 0);
    if (body.name === current.name) return reply({ principal: current });
    run(env.DB, 'UPDATE principals SET name = ? WHERE id = ?', body.name, p.id);
    return reply({ principal: findPrincipal(env, p.id) });
  },
});
const signOut = operation({
  method: 'DELETE',
  path: '/session',
  auth: 'signed-in',
  roles: ['owner', 'human'],
  summary: 'End the browser session',
  responses: Ok,
  run({ request, env, identity }) {
    if (identity.tokenKind === 'session') {
      run(env.DB, 'DELETE FROM push_subscriptions WHERE token_id=?', identity.tokenId);
      run(
        env.DB,
        'UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        now(),
        identity.tokenId,
      );
    }
    return reply({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
  },
});
// Names and IDs are discoverable within the instance; message bodies remain scoped for agents.
const principals = operation({
  client: 'list_principals',
  auth: 'signed-in',
  summary: 'Discover instance humans and agents',
  headers: {
    'X-OpenRelay-Omit-Avatar': {
      schema: z.literal('1'),
      description: 'Omit avatar data when resolving contact names before a send.',
    },
  },
  responses: z.object({ items: z.array(Principal) }),
  run({ env, request }) {
    const omitAvatar = request.headers.get('X-OpenRelay-Omit-Avatar') === '1';
    const fields = omitAvatar
      ? 'id, name, kind, description, active, created_at, NULL AS avatar, can_invite_agents, can_help_owner_login, archived_at, revision'
      : '*';
    const items = many(
      env.DB,
      isPrincipal,
      `SELECT ${fields} FROM principals ORDER BY created_at, id LIMIT 200`,
    );
    return reply({ items: omitAvatar ? items.map(({ avatar: _avatar, ...item }) => item) : items });
  },
});
/** Signed-in identity operations, in route order. */
export const identityOperations: Operation[] = [me, probe, rename, signOut, principals];
