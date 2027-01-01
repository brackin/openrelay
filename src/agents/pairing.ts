// Agent invitations: the owner issues a single-use link; redeeming it binds and activates one device.
import * as z from 'zod/v4';
import { newAgentAvatar, newAgentAvatarField } from './avatar';
import { guidanceText, saveInitialInstructions } from './coordination';
import { isPrincipal, type Env, type Principal as Identity } from '../types';
import { fail, hash, id, secret } from '../security';
import { reserve } from '../write-receipts';
import { exists, literal, maybe, one, run, tx, shape, text as column, type Decoded } from '../db';
import {
  documented,
  issue,
  operation,
  parse,
  publicOperation,
  refuse,
  reply,
  pathId,
  text,
  type Operation,
} from '../operations';
import { date, id as apiId, Principal } from '../api-schemas';
const isPairing = shape({
  id: column,
  principal_id: column,
  created_by: column,
  token_id: column,
  token_hash: maybe(column),
  status: literal('invited', 'pending', 'approved', 'rejected'),
  expires_at: column,
});
type Pairing = Decoded<typeof isPairing>;
const time = () => new Date().toISOString();
const nameRequired = (name: string | undefined) =>
  ['Unconnected agent', '待连接 Agent'].includes(name ?? '');
const UNUSABLE = 'Pairing invitation expired, revoked, or already used.';
// Only owner-issued invitations are honored; invitations an Agent issued before delegation was removed are closed.
const USABLE = `SELECT * FROM pairings WHERE code_hash = ? AND expires_at > ?
  AND created_by IN (SELECT id FROM principals WHERE kind = 'owner')
  AND (status = 'approved' OR EXISTS (
    SELECT 1 FROM principals p WHERE p.id = pairings.principal_id AND p.archived_at IS NULL))`;
function invitationBase(url: URL) {
  // Keep a deployment subdirectory (for example /team/chat) in shared invitation URLs.
  return url.origin + url.pathname.replace(/\/api\/v1(?:\/.*)?$/, '');
}
function visible(env: Env, row: Pairing) {
  const principal = one(
    env.DB,
    isPrincipal,
    'SELECT * FROM principals WHERE id = ?',
    row.principal_id,
  );
  return {
    pairing: { id: row.id, status: row.status, expires_at: row.expires_at },
    principal,
    owner_id: row.created_by,
    token_id: row.token_id,
  };
}
const code = text('code', 256).meta({ writeOnly: true });

const resolvePairing = publicOperation({
  client: 'resolve_invitation',
  body: z.object({ code }),
  summary: 'Read public invitation facts from a short link',
  description:
    'Read-only: never binds or consumes. 410 when the invitation is used, rejected or expired. Exposes no code hash, token hash or key.',
  responses: z.object({
    invitation: z.object({ id: apiId, status: z.literal('invited'), expires_at: date }),
    principal: z.object({ id: apiId, name: apiId, kind: z.enum(['agent']) }),
    owner_id: apiId,
    name_required: z.boolean(),
  }),
  run({ env }, { body }) {
    // Read-only: resolving never binds, consumes, or reveals proof/bearer material.
    const row = one(env.DB, isPairing, USABLE, hash(body.code), time());
    if (row?.status !== 'invited') fail(410, 'invalid_pairing', UNUSABLE);
    const principal = one(
      env.DB,
      shape({ id: column, name: column, kind: column }),
      'SELECT id, name, kind FROM principals WHERE id = ?',
      row.principal_id,
    );
    return reply({
      invitation: { id: row.id, status: row.status, expires_at: row.expires_at },
      principal,
      owner_id: row.created_by,
      name_required: nameRequired(principal?.name),
    });
  },
});
const requestPairing = publicOperation({
  client: 'request_pairing',
  body: z.object({
    code,
    token_hash: text('token_hash', 64)
      .superRefine((value, ctx) => {
        if (typeof value === 'string' && !/^[a-f0-9]{64}$/.test(value))
          issue(ctx, { code: 'invalid_field', message: 'Provide a SHA-256 token hash.' });
      })
      .meta({ pattern: '^[a-f0-9]{64}$' }),
  }),
  summary: 'Bind one device proof to an invitation and activate it',
  description:
    'Requires an unexpired 256-bit invitation. Binding the proof activates that device atomically. The same proof may retry and reads the same result; a different proof cannot reuse it. ' +
    'owner_id is the instance owner.',
  responses: z.object({
    principal: Principal,
    pairing: z.object({ id: apiId, status: z.literal('approved'), expires_at: date }),
    owner_id: apiId,
    token_id: apiId,
  }),
  run({ env }, { body: { code, token_hash: tokenHash } }) {
    // Only binding the device proof (invited -> approved) mints its key. A retry with the
    // same proof reads the result; it can never reactivate a revoked identity.
    const pairing: Pairing = tx(env.DB, () => {
      const row = one(env.DB, isPairing, USABLE, hash(code), time());
      if (!row || row.status === 'rejected') fail(410, 'invalid_pairing', UNUSABLE);
      if (row.status === 'invited') {
        run(
          env.DB,
          "UPDATE pairings SET token_hash = ?, status = 'approved', approved_at = ? WHERE id = ?",
          tokenHash,
          time(),
          row.id,
        );
        run(
          env.DB,
          "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'Paired Agent device','access')",
          row.token_id,
          row.principal_id,
          tokenHash,
        );
        run(env.DB, 'UPDATE principals SET active = 1 WHERE id = ?', row.principal_id);
        return { ...row, status: 'approved', token_hash: tokenHash };
      }
      if (row.status !== 'approved' || row.token_hash !== tokenHash)
        fail(410, 'invalid_pairing', 'Pairing invitation is already used.');
      return row;
    });
    return reply(visible(env, pairing));
  },
});
// principal_id, name and avatar are checked in this order, and only when they apply.
const pairingRequest = z.object({
  request_id: refuse(z.string().uuid(), {
    code: 'invalid_field',
    message: 'Use a fresh UUID for each invitation.',
  }).optional(),
  name: documented({ type: 'string', minLength: 0, maxLength: 80 }),
  avatar: documented(newAgentAvatarField),
  instructions: guidanceText(1200).optional(),
  voice: guidanceText(400).optional(),
  principal_id: documented({ type: 'string', minLength: 1, maxLength: 80 }),
  replace_pending: refuse(z.boolean(), {
    code: 'invalid_field',
    message: 'replace_pending must be a boolean.',
  }).optional(),
});
type PairingRequest = z.output<typeof pairingRequest>;
/** Close outstanding invitations in the same transaction as the identity change. */
export function rejectPendingPairings(db: Env['DB'], principalId: string) {
  run(
    db,
    "UPDATE pairings SET status='rejected' WHERE principal_id=? AND status IN ('invited','pending')",
    principalId,
  );
}

/** An existing Agent to invite: an active one, or a never-connected one whose unused invitation is replaced. Call inside tx. */
function invitedAgent(env: Env, request: PairingRequest): Identity {
  const principal = one(
    env.DB,
    isPrincipal,
    "SELECT * FROM principals WHERE id = ? AND kind = 'agent'",
    parse(text('principal_id', 80), request.principal_id),
  );
  if (!principal) fail(400, 'invalid_principal', 'Choose an existing Agent.');
  if (principal.archived_at !== null)
    fail(409, 'agent_archived', 'Restore the archived agent before inviting it.');
  if (principal.active) return principal;
  if (
    request.replace_pending !== true ||
    exists(env.DB, 'SELECT 1 FROM tokens WHERE principal_id=? LIMIT 1', principal.id)
  )
    fail(
      400,
      'invalid_principal',
      'Only a never-connected Agent can have an unused invitation replaced. Previously connected disabled Agents must be explicitly re-enabled.',
    );
  rejectPendingPairings(env.DB, principal.id);
  return principal;
}
/** A new, inactive Agent for the invitation. Call inside tx. */
function newAgent(env: Env, request: PairingRequest): Identity {
  const name =
    request.name === undefined || request.name === ''
      ? 'Unconnected agent'
      : parse(text('name', 80), request.name);
  const avatar = newAgentAvatar(name, request.avatar);
  const principal: Identity = {
    revision: 0,
    avatar,
    id: id('agt'),
    name,
    kind: 'agent',
    description: '',
    active: 0,
    archived_at: null,
    created_at: time(),
  };
  run(
    env.DB,
    "INSERT INTO principals(id,name,kind,active,avatar) VALUES (?,?,'agent',0,?)",
    principal.id,
    name,
    avatar,
  );
  saveInitialInstructions(env.DB, principal.id, {
    instructions: request.instructions,
    voice: request.voice,
  });
  return principal;
}

const createPairing = operation({
  once: true,
  method: 'POST',
  path: '/pairings',
  auth: 'owner',
  body: pairingRequest,
  summary: 'Create a one-use invitation for immediate Agent connection',
  description:
    'Owner only. Creates a new Agent identity, or targets an existing active Agent with principal_id; replace_pending=true replaces the unused invitation of a never-connected Agent. ' +
    'Restore archived agents before inviting them. The 24-hour invitation authorizes exactly one device as soon as it is redeemed. ' +
    'Supply a unique request_id to check status after a lost response. Reuse returns 409 without issuing another invitation.',
  responses: {
    201: {
      schema: z.object({
        principal: Principal,
        name_required: z.boolean(),
        pairing: z.object({
          id: apiId,
          code: z.string().min(1).max(256).meta({ writeOnly: true }),
          url: z.string().meta({ format: 'uri' }),
          expires_at: date,
        }),
      }),
    },
  },
  run({ env, p, url }, { body }) {
    const code = secret('agp'),
      pairId = id('pair'),
      expires = new Date(Date.now() + 24 * 60 * 60000).toISOString(),
      tokenId = id('tok');
    const principal = tx(env.DB, () => {
      if (
        body.request_id !== undefined &&
        (reserve(env.DB, { actor: p.id, operation: 'pairing', key: body.request_id, body }) ||
          exists(
            env.DB,
            'SELECT 1 FROM pairings WHERE created_by=? AND request_id=?',
            p.id,
            body.request_id,
          ))
      )
        fail(
          409,
          'invitation_already_created',
          'This invitation already exists. Check its status before replacing it.',
        );
      const principal =
        body.principal_id === undefined ? newAgent(env, body) : invitedAgent(env, body);
      run(
        env.DB,
        'INSERT INTO pairings(id,principal_id,created_by,code_hash,token_id,expires_at,approval_required,request_id) VALUES (?,?,?,?,?,?,0,?)',
        pairId,
        principal.id,
        p.id,
        hash(code),
        tokenId,
        expires,
        body.request_id ?? null,
      );
      return principal;
    });
    return reply(
      {
        principal,
        name_required: nameRequired(principal.name),
        pairing: {
          id: pairId,
          code,
          expires_at: expires,
          url: `${invitationBase(url)}/#agent-invite=${code}`,
        },
      },
      201,
    );
  },
});
export const pairingOperations: Operation[] = [resolvePairing, requestPairing];

const pairingStatus = operation({
  method: 'GET',
  path: '/pairings/status/{id}',
  auth: 'owner',
  params: pathId,
  summary: 'Check your invitation by request ID without retrieving its private link',
  responses: z.object({
    principal_id: apiId,
    status: z.enum(['invited', 'pending', 'approved', 'rejected', 'expired']),
  }),
  run({ env, p }, { params }) {
    const row = one(
      env.DB,
      isPairing,
      'SELECT * FROM pairings WHERE created_by=? AND request_id=?',
      p.id,
      params.id,
    );
    if (!row) fail(404, 'invitation_not_found', 'No invitation found for this request.');
    const expired =
      (row.status === 'invited' || row.status === 'pending') && row.expires_at <= time();
    return reply({ principal_id: row.principal_id, status: expired ? 'expired' : row.status });
  },
});
export const ownerPairingOperations: Operation[] = [createPairing, pairingStatus];
