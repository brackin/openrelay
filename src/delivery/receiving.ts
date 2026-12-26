// Receiving observability: inbox-check activity, receiving status and agent presence.
import type { Env } from '../types';
import type { z } from 'zod/v4';
import type { WakeWebhookStatus } from '../status-schemas';
import { WEBHOOK_STATES } from '../../scripts/shared/routes.mjs';
import {
  ignoreInternalWrites,
  literal,
  many,
  parseJsonColumn,
  run,
  shape,
  text,
  num,
  maybe,
} from '../db';
import { loopback, usableToken } from '../security';

const timestamp = (value: unknown) => (typeof value === 'string' ? value : null);
const knownState = literal(...WEBHOOK_STATES);

// Installed clients read this webhook envelope. Translate native observations
// only; the native queue remains the sole store and dispatcher.
export function nativeWebhookStatus(
  value: Record<string, unknown>,
): z.infer<typeof WakeWebhookStatus> | null {
  // The native wake service reports both flags as booleans.
  // A failed configuration read has no trustworthy state or delivery evidence.
  if (value.load_error === true) value = {};
  else if (value.configured !== true) return null;
  const state = value.state === 'rate_limited' ? 'retrying' : value.state;
  return {
    provider:
      value.provider === 'claude' || value.provider === 'webhook' ? value.provider : 'grokbot',
    state: knownState(state) ? state : 'unknown',
    attempts: typeof value.attempts === 'number' ? value.attempts : 0,
    last_attempt_at: timestamp(value.last_attempt_at),
    last_accepted_at: timestamp(value.last_accepted_at),
    next_attempt_at: timestamp(value.next_attempt_at),
    last_http_status: typeof value.last_http_status === 'number' ? value.last_http_status : null,
  };
}

// Observability must never prevent an Agent from receiving durable messages.
// Coalesce writes; timestamps can lag a successful check by 30s.
export function recordInboxCheck(env: Env, principal: string) {
  const now = new Date().toISOString();
  try {
    const changes = run(
      env.DB,
      `INSERT INTO agent_receiving_activity(principal_id, last_checked_at) VALUES (?, ?)
      ON CONFLICT(principal_id) DO UPDATE SET last_checked_at = excluded.last_checked_at
      WHERE agent_receiving_activity.last_checked_at < ?`,
      principal,
      now,
      new Date(Date.now() - 30000).toISOString(),
    );
    ignoreInternalWrites(env.DB, changes);
  } catch {
    console.warn(JSON.stringify({ code: 'receiving_activity_unavailable' }));
  }
}

/** Records that an agent loaded shared/personal context (coalesced to 30s). */
export function recordContextRead(env: Env, principal: string) {
  const now = new Date().toISOString();
  try {
    const changes = run(
      env.DB,
      `INSERT INTO agent_context_activity(principal_id, last_context_at) VALUES (?, ?)
      ON CONFLICT(principal_id) DO UPDATE SET last_context_at = excluded.last_context_at
      WHERE agent_context_activity.last_context_at < ?`,
      principal,
      now,
      new Date(Date.now() - 30000).toISOString(),
    );
    ignoreInternalWrites(env.DB, changes);
  } catch {
    console.warn(JSON.stringify({ code: 'context_activity_unavailable' }));
  }
}

/** Latest active OAuth client per agent, so Settings can flag local vs hosted MCP mismatches. */
function activeOAuthClients(env: Env) {
  const rows = many(
    env.DB,
    shape({ principal_id: text, name: text, redirect_uris: text }),
    `SELECT g.principal_id, c.name, c.redirect_uris
    FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id = g.client_id
    WHERE g.revoked_at IS NULL AND g.expires_at > ?
    ORDER BY g.created_at DESC`,
    new Date().toISOString(),
  );
  const clients = new Map<string, { name: string; redirect_host: string; is_loopback: boolean }>();
  for (const row of rows) {
    if (clients.has(row.principal_id)) continue;
    const uris = parseJsonColumn(row.redirect_uris);
    const first = Array.isArray(uris) && typeof uris[0] === 'string' ? uris[0] : '';
    try {
      const parsed = new URL(first);
      clients.set(row.principal_id, {
        name: row.name,
        redirect_host: parsed.host,
        is_loopback: loopback.includes(parsed.hostname),
      });
    } catch {
      clients.set(row.principal_id, { name: row.name, redirect_host: '', is_loopback: false });
    }
  }
  return clients;
}

// No agent push stream exists on the native server. Installed clients still read
// this notification envelope, so it reports 'unsupported' (or 'disabled').
const notificationStatus = (active: number) => ({
  state: active ? 'unsupported' : 'disabled',
  connections: null,
  last_heartbeat_at: null,
});

// Connected means an active identity with a usable access key; it does not prove which transport is awake.
const CONNECTION_STATE = `CASE WHEN p.active = 1 AND EXISTS (SELECT 1 FROM tokens t WHERE t.principal_id = p.id AND t.kind = 'access'
    AND ${usableToken('t')}) THEN 'connected'
  WHEN p.active = 0 AND EXISTS (SELECT 1 FROM tokens t WHERE t.principal_id = p.id AND t.kind = 'access') THEN 'disabled'
  WHEN EXISTS (SELECT 1 FROM pairings q WHERE q.principal_id = p.id AND q.status = 'invited'
    AND q.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') AND q.created_by IN (SELECT id FROM principals WHERE kind = 'owner')) THEN 'invited'
  ELSE 'not_connected' END`;
const RECENT_ACTIVITY = `(SELECT MAX(d.acked_at) FROM deliveries d WHERE d.recipient_id=p.id AND d.settled=0) AS last_ack_at,
    (SELECT m.created_at FROM messages m WHERE m.sender_id=p.id ORDER BY m.seq DESC LIMIT 1) AS last_sent_at`;

const pendingMessage = shape({
  seq: num,
  id: text,
  thread_id: text,
  topic_root_id: maybe(text),
  created_at: text,
});

const eventStreamStatus = (env: Env, id: string, active: number) => {
  if (!env.AGENT_EVENTS) return null;
  const connections =
    active === 1 && env.AGENT_EVENTS.connectionCount ? env.AGENT_EVENTS.connectionCount(id) : 0;
  return { supported: true, connected: connections > 0, connections };
};

export async function receivingStatus(env: Env) {
  // Without the partial index SQLite 3.54 can count by scanning the recipient's entire ACK history.
  const results = many(
    env.DB,
    shape({
      id: text,
      name: text,
      active: num,
      archived_at: maybe(text),
      avatar: maybe(text),
      connection_state: literal('connected', 'disabled', 'invited', 'not_connected'),
      last_checked_at: maybe(text),
      last_context_at: maybe(text),
      pending_count: num,
      last_ack_at: maybe(text),
      last_sent_at: maybe(text),
      oldest_pending_seq: maybe(num),
    }),
    `SELECT p.id, p.name, p.active, p.archived_at, p.avatar, ${CONNECTION_STATE} AS connection_state, a.last_checked_at, ctx.last_context_at,
    (SELECT COUNT(*) FROM deliveries d INDEXED BY deliveries_pending WHERE d.recipient_id=p.id AND d.acked_at IS NULL) AS pending_count,
    ${RECENT_ACTIVITY},
    (SELECT d.message_seq FROM deliveries d WHERE d.recipient_id=p.id AND d.acked_at IS NULL ORDER BY d.message_seq LIMIT 1) AS oldest_pending_seq
    FROM principals p
    LEFT JOIN agent_receiving_activity a ON a.principal_id=p.id
    LEFT JOIN agent_context_activity ctx ON ctx.principal_id=p.id
    WHERE p.kind='agent' ORDER BY p.active DESC, p.created_at, p.id LIMIT 200`,
  );
  // Use the sequence already selected per agent. Several agents can share the same oldest message.
  const oldest = results.flatMap(({ oldest_pending_seq }) =>
    oldest_pending_seq === null ? [] : [oldest_pending_seq],
  );
  const messages = oldest.length
    ? many(
        env.DB,
        pendingMessage,
        `SELECT seq, id, thread_id, topic_root_id, created_at FROM messages
    WHERE seq IN (SELECT value FROM json_each(?))`,
        JSON.stringify(oldest),
      )
    : [];
  const pending = new Map(messages.map((message) => [message.seq, message]));
  const oauthClients = activeOAuthClients(env);
  const unavailable = () => ({ supported: true, load_error: true, state: 'unavailable' });
  const items = await Promise.all(
    results.map(async ({ oldest_pending_seq, ...p }) => {
      // A failed observation cannot prove that a saved connection is absent.
      const native = env.NATIVE_WAKE ? await env.NATIVE_WAKE.status(p.id).catch(unavailable) : null;
      const events = env.MCP_EVENTS ? await env.MCP_EVENTS.status(p.id).catch(unavailable) : null;
      return {
        ...p,
        oldest_pending:
          oldest_pending_seq === null ? null : (pending.get(oldest_pending_seq) ?? null),
        notification: notificationStatus(p.active),
        wake_webhook: native ? nativeWebhookStatus(native) : null,
        native_wake: native,
        event_wake: events,
        event_stream: eventStreamStatus(env, p.id, p.active),
        oauth_client: p.active === 1 ? (oauthClients.get(p.id) ?? null) : null,
      };
    }),
  );
  return { items, observed_at: new Date().toISOString(), check_resolution_seconds: 30 };
}

// A small presence view for IM chrome; no delivery counts, bodies or credentials.
export function agentPresence(env: Env) {
  const results = many(
    env.DB,
    shape({
      id: text,
      active: num,
      last_checked_at: maybe(text),
      last_sent_at: maybe(text),
      last_ack_at: maybe(text),
      last_reacted_at: maybe(text),
    }),
    `SELECT p.id, p.active, a.last_checked_at,
    ${RECENT_ACTIVITY},
    (SELECT MAX(r.created_at) FROM reaction_events r WHERE r.principal_id=p.id) AS last_reacted_at
    FROM principals p LEFT JOIN agent_receiving_activity a ON a.principal_id=p.id
    WHERE p.kind='agent' AND p.archived_at IS NULL ORDER BY p.created_at, p.id LIMIT 200`,
  );
  // Inbox/probe reads (including read receipts) can come from an unattended
  // receiver. Only observed message actions establish activity, never wake state.
  const items = results.map(({ last_sent_at, last_ack_at, last_reacted_at, ...p }) => ({
    ...p,
    last_active_at:
      [last_sent_at, last_ack_at, last_reacted_at]
        .filter((value): value is string => value !== null)
        .sort()
        .at(-1) ?? null,
    notification: notificationStatus(p.active),
  }));
  return { items, observed_at: new Date().toISOString() };
}
