// Receiving observability: inbox-check activity, receiving status and agent presence.
import type { Env } from '../types';
import type { z } from 'zod/v4';
import type { OAuthClientStatus, WakeWebhookStatus } from '../status-schemas';
import { WEBHOOK_PROVIDERS, WEBHOOK_STATES } from '../../scripts/shared/routes.mjs';
import type { WakeAgent } from '../../server/outbox.mjs';
import { agentWake } from '../../web/settings/wake-status.js';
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
const knownProvider = literal(...WEBHOOK_PROVIDERS);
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
    provider: knownProvider(value.provider) ? value.provider : 'grokbot',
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
function recordActivity(kind: 'receiving' | 'context', env: Env, principal: string) {
  const table = `agent_${kind}_activity`;
  const column = kind === 'receiving' ? 'last_checked_at' : 'last_context_at';
  const now = Date.now();
  try {
    const changes = run(
      env.DB,
      `INSERT INTO ${table}(principal_id, ${column}) VALUES (?, ?)
      ON CONFLICT(principal_id) DO UPDATE SET ${column} = excluded.${column}
      WHERE ${table}.${column} < ?`,
      principal,
      new Date(now).toISOString(),
      new Date(now - 30000).toISOString(),
    );
    ignoreInternalWrites(env.DB, changes);
  } catch {
    console.warn(JSON.stringify({ code: `${kind}_activity_unavailable` }));
  }
}

export const recordInboxCheck = (env: Env, principal: string) =>
  recordActivity('receiving', env, principal);
export const recordContextRead = (env: Env, principal: string) =>
  recordActivity('context', env, principal);

/** Latest active OAuth client per agent, so Settings can flag local vs hosted MCP mismatches. */
function activeOAuthClients(env: Env) {
  const now = new Date().toISOString();
  const rows = many(
    env.DB,
    shape({ principal_id: text, name: text, redirect_uris: text }),
    `SELECT g.principal_id, c.name, c.redirect_uris
    FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id = g.client_id
    JOIN tokens parent ON parent.id = g.parent_token_id AND parent.principal_id = g.principal_id
    WHERE g.revoked_at IS NULL AND g.expires_at > ?
    AND parent.revoked_at IS NULL AND (parent.expires_at IS NULL OR parent.expires_at > ?)
    ORDER BY g.created_at DESC`,
    now,
    now,
  );
  const clients = new Map<string, z.infer<typeof OAuthClientStatus>>();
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
const CONNECTED = `p.active = 1 AND EXISTS (SELECT 1 FROM tokens t WHERE t.principal_id = p.id AND t.kind = 'access'
    AND ${usableToken('t')})`;
const CONNECTION_STATE = `CASE WHEN ${CONNECTED} THEN 'connected'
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

type WakeStatus = Record<string, unknown>;
const unavailable = { supported: true, load_error: true, state: 'unavailable' };
export interface WakeStatusService {
  onMessage?(): void;
  status(principal: string): Promise<WakeStatus>;
  // Native services can read a whole page from this request's agent and delivery snapshot.
  statusPage?(agents: WakeAgent[]): ReadonlyMap<string, WakeStatus>;
}

// Count outstanding attention once per recipient, excluding quiet mail. MCP's sequence
// ceiling costs one seek into the usually empty tail of the same partial index.
function attentionByAgent(env: Env, ids: string[]) {
  const counts = new Map<string, { native: number; events: number; oldest: string | null }>();
  if (!ids.length || !(env.NATIVE_WAKE?.statusPage || env.MCP_EVENTS?.statusPage)) return counts;
  try {
    const rows = many(
      env.DB,
      shape({ recipient_id: text, native: num, overflow: num, oldest: maybe(text) }),
      `SELECT a.value AS recipient_id,
      (SELECT COUNT(*) FROM deliveries INDEXED BY deliveries_pending_attention
        WHERE recipient_id=a.value AND acked_at IS NULL AND wake_requested=1) AS native,
      (SELECT COUNT(*) FROM deliveries INDEXED BY deliveries_pending_attention
        WHERE recipient_id=a.value AND acked_at IS NULL AND wake_requested=1 AND message_seq>?) AS overflow,
      (SELECT created_at FROM messages WHERE seq=(
        SELECT message_seq FROM deliveries INDEXED BY deliveries_pending_attention
        WHERE recipient_id=a.value AND acked_at IS NULL AND wake_requested=1 ORDER BY message_seq LIMIT 1)) AS oldest
      FROM json_each(?) a`,
      Number.MAX_SAFE_INTEGER,
      JSON.stringify(ids),
    );
    for (const { recipient_id, native, overflow, oldest } of rows)
      counts.set(recipient_id, { native, events: native - overflow, oldest });
    return counts;
  } catch {
    // Let each service read independently. A failed count is not evidence of an empty inbox.
    return null;
  }
}

function receivingAgents(env: Env) {
  // Without the partial index SQLite 3.54 can count by scanning the recipient's entire ACK history.
  return many(
    env.DB,
    shape({
      id: text,
      name: text,
      active: num,
      archived_at: maybe(text),
      revision: num,
      avatar: maybe(text),
      connection_state: literal('connected', 'disabled', 'invited', 'not_connected'),
      last_checked_at: maybe(text),
      last_context_at: maybe(text),
      pending_count: num,
      last_ack_at: maybe(text),
      last_sent_at: maybe(text),
      oldest_pending_seq: maybe(num),
    }),
    `SELECT p.id, p.name, p.active,p.revision, p.archived_at, p.avatar, ${CONNECTION_STATE} AS connection_state, a.last_checked_at, ctx.last_context_at,
    (SELECT COUNT(*) FROM deliveries d INDEXED BY deliveries_pending WHERE d.recipient_id=p.id AND d.acked_at IS NULL) AS pending_count,
    ${RECENT_ACTIVITY},
    (SELECT d.message_seq FROM deliveries d WHERE d.recipient_id=p.id AND d.acked_at IS NULL ORDER BY d.message_seq LIMIT 1) AS oldest_pending_seq
    FROM principals p
    LEFT JOIN agent_receiving_activity a ON a.principal_id=p.id
    LEFT JOIN agent_context_activity ctx ON ctx.principal_id=p.id
    WHERE p.kind='agent' ORDER BY p.active DESC, p.created_at, p.id LIMIT 200`,
  );
}

function oldestPendingMessages(env: Env, results: ReturnType<typeof receivingAgents>) {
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
  return new Map(messages.map((message) => [message.seq, message]));
}

export async function receivingStatus(env: Env) {
  const results = receivingAgents(env);
  const pending = oldestPendingMessages(env, results);
  const oauthClients = activeOAuthClients(env);
  const counts = attentionByAgent(
    env,
    results.flatMap((p) => (p.pending_count ? [p.id] : [])),
  );
  async function observe(service: WakeStatusService | undefined, kind: 'native' | 'events') {
    if (!service || !results.length) return null;
    if (counts && service.statusPage) {
      try {
        return service.statusPage(
          results.map(({ id, active }) => {
            const info = counts.get(id);
            return { id, active, pending: info?.[kind] ?? 0, oldest: info?.oldest ?? null };
          }),
        );
      } catch {
        // Isolate a bad row with the same per-agent reads used by single-status hosts.
      }
    }
    const observations = await Promise.all(
      results.map(async ({ id }) => {
        try {
          return [id, await service.status(id)] as const;
        } catch {
          return [id, unavailable] as const;
        }
      }),
    );
    return new Map(observations);
  }
  const [nativeWakes, eventWakes] = await Promise.all([
    observe(env.NATIVE_WAKE, 'native'),
    observe(env.MCP_EVENTS, 'events'),
  ]);
  const items = results.map(({ oldest_pending_seq, ...p }) => {
    const native = nativeWakes ? (nativeWakes.get(p.id) ?? unavailable) : null;
    return {
      ...p,
      oldest_pending:
        oldest_pending_seq === null ? null : (pending.get(oldest_pending_seq) ?? null),
      notification: notificationStatus(p.active),
      wake_webhook: native ? nativeWebhookStatus(native) : null,
      native_wake: native,
      event_wake: eventWakes ? (eventWakes.get(p.id) ?? unavailable) : null,
      event_stream: eventStreamStatus(env, p.id, p.active),
      oauth_client: p.active === 1 ? (oauthClients.get(p.id) ?? null) : null,
    };
  });
  return { items, observed_at: new Date().toISOString(), check_resolution_seconds: 30 };
}

// A single indexed seek for the oldest addressed delivery is enough to detect a stalled wake.
// If the first sequence exceeds MCP's ceiling, no pending event can be delivered over MCP.
const PRESENCE_WAKE = `LEFT JOIN messages pending ON pending.seq=(
      SELECT message_seq FROM deliveries INDEXED BY deliveries_pending_attention
      WHERE recipient_id=p.id AND acked_at IS NULL AND wake_requested=1 ORDER BY message_seq LIMIT 1)`;
const PRESENCE_FIELDS = `${CONNECTED} AS connected, pending.created_at AS oldest,
    COALESCE(pending.seq > ${Number.MAX_SAFE_INTEGER}, 0) AS overflow`;

// An older host may lack batched observations. Avoid per-agent lookups on this hot path.
function presenceWakes(service: WakeStatusService | undefined, agents: WakeAgent[]) {
  if (!service) return () => null;
  const statuses = service.statusPage?.(agents);
  return (id: string) => {
    const status = statuses?.get(id);
    return typeof status?.configured === 'boolean' ? status : unavailable;
  };
}

function presenceReceiving(
  env: Env,
  agents: {
    id: string;
    active: number;
    connected: number;
    oldest: string | null;
    overflow: number;
  }[],
) {
  const modes = new Map<string, ReturnType<typeof agentWake>['receiving']>();
  const page = agents
    .filter((agent) => agent.connected)
    .map(({ id, active, oldest, overflow }) => ({
      id,
      active,
      oldest,
      overflow,
      pending: Number(oldest !== null),
    }));
  if (!page.length || (env.AGENT_EVENTS && !env.AGENT_EVENTS.connectionCount)) return modes;
  try {
    const native = presenceWakes(env.NATIVE_WAKE, page);
    const eventPage = page.some((agent) => agent.overflow)
      ? page.map((agent) => (agent.overflow ? { ...agent, pending: 0 } : agent))
      : page;
    const events = presenceWakes(env.MCP_EVENTS, eventPage);
    for (const { id, active } of page) {
      const wake = agentWake({
        native_wake: native(id),
        event_wake: events(id),
        event_stream: eventStreamStatus(env, id, active),
      });
      modes.set(id, wake.receiving);
    }
  } catch {
    // Keep activity available even if a notification service is temporarily unavailable.
  }
  return modes;
}

// A small presence view for IM chrome; no delivery counts, bodies or credentials.
export function agentPresence(env: Env, owner: boolean) {
  const results = many(
    env.DB,
    shape({
      id: text,
      active: num,
      last_checked_at: maybe(text),
      last_sent_at: maybe(text),
      last_ack_at: maybe(text),
      last_reacted_at: maybe(text),
      connected: num,
      oldest: maybe(text),
      overflow: num,
    }),
    `SELECT p.id, p.active, a.last_checked_at,
    ${RECENT_ACTIVITY}, ${owner ? PRESENCE_FIELDS : '0 AS connected, NULL AS oldest, 0 AS overflow'},
    (SELECT MAX(r.created_at) FROM reaction_events r WHERE r.principal_id=p.id) AS last_reacted_at
    FROM principals p LEFT JOIN agent_receiving_activity a ON a.principal_id=p.id
    ${owner ? PRESENCE_WAKE : ''}
    WHERE p.kind='agent' AND p.archived_at IS NULL ORDER BY p.created_at, p.id LIMIT 200`,
  );
  // Inbox/probe reads (including read receipts) can come from an unattended
  // receiver. Only observed message actions establish activity, never wake state.
  const receiving = owner ? presenceReceiving(env, results) : null;
  const items = results.map((p) => ({
    id: p.id,
    active: p.active,
    last_checked_at: p.last_checked_at,
    receiving: receiving?.get(p.id),
    last_active_at:
      [p.last_sent_at, p.last_ack_at, p.last_reacted_at]
        .filter((value): value is string => value !== null)
        .sort()
        .at(-1) ?? null,
    notification: notificationStatus(p.active),
  }));
  return { items, observed_at: new Date().toISOString() };
}
