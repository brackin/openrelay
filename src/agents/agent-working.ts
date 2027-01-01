// Which agents are working in each conversation, inferred for browsers from agent pickups and posts.
import * as z from 'zod/v4';
import type { Env, Principal } from '../types';
import { guardTurn } from '../delivery/turns';
import { checkVersion } from '../write-receipts';
import { one, many, maybe, num, run, shape, text } from '../db';
import { readableBy, threadAccess } from '../conversations/conversation-access';
import { TEAM_THREAD_ID } from '../conversations/channels';
import {
  browserIdentity,
  identifier,
  turnHeader,
  ifMatch,
  operation,
  reply,
  type Operation,
  type SignedIn,
} from '../operations';
import { date, nullableId } from '../api-schemas';
import { BrowserWorkingThread } from '../status-schemas';
import { fail, hash } from '../security';

/** How long a pickup, or a status said since, shows its agent as working when no post follows. */
export const WORKING_MS = 180_000;
/** How long after its pickup a fresh status can keep an entry alive. */
export const HEARTBEAT_MS = 3_600_000;
const isWorkingRow = shape({
  thread_id: text,
  principal_id: text,
  name: text,
  avatar: maybe(text),
  since: text,
  topic_root_id: maybe(text),
  status: maybe(text),
  status_at: maybe(text),
  posts_from: text,
  lease_until: maybe(num),
});

// An agent is working in a conversation while its latest qualifying unacknowledged pickup there is
// under WORKING_MS old and it has neither posted nor reacted there since. A pickup is the agent's
// first retrieval of a message delivered to it (message_reads.read_at): agents ACK after handling,
// often after replying, so an ACK marks the end of handling rather than its start. A message
// qualifies when a human sent it, when it was sent outside Team, or when it mentions
// the agent. A default Team broadcast from a peer does not count.
// A status (set_working_status) is a heartbeat: while it is under WORKING_MS old it keeps the
// entry of the conversation it names alive for up to HEARTBEAT_MS after the pickup, so long work
// stays shown when the agent says again what it is doing. A status that names no conversation
// keeps the agent's latest pickup alive. A status naming the conversation also outlasts an
// interim post, reaction, or ACK made before it ("On it"), while any post or reaction after it
// ends the entry.
// A live native lease extends only the exact delivery currently being processed. Unlike
// a status, it cannot revive a post, reaction or ACK or replace an agent's own words.
// Materialize beat so SQLite resolves an unscoped status's latest conversation once per agent.
// Otherwise it can repeat the backward read_at search for every read in the hour. Both the
// recent and heartbeat windows use migration 0038's read_at index. Keep hm after the beat
// match so a read without an active status needs no message lookup in the heartbeat branch.
// The seq floor bounds the post check to the agent's own later sends. Use the same qualifying
// pickups to choose the topic, since unrelated messages on a page can share the same read_at.
const workingSql = (readable: string) => `
  WITH beat AS MATERIALIZED (
    SELECT ws.principal_id, COALESCE(ws.thread_id, (SELECT bm.thread_id FROM message_reads br
      CROSS JOIN deliveries bd ON bd.message_seq=br.message_seq AND bd.recipient_id=br.principal_id
      CROSS JOIN messages bm ON bm.seq=br.message_seq
      WHERE br.read_at>=? AND br.principal_id=ws.principal_id ORDER BY br.read_at DESC,br.rowid DESC LIMIT 1)) AS thread_id
    FROM agent_working_status ws WHERE ws.text<>'' AND ws.updated_at>=?),
  recent AS (
    SELECT r.principal_id, r.message_seq, r.read_at, NULL AS lease_until FROM message_reads r WHERE r.read_at>=?
    UNION
    SELECT hr.principal_id, hr.message_seq, hr.read_at, NULL FROM beat b
      JOIN message_reads hr ON hr.principal_id=b.principal_id AND hr.read_at>=?
      CROSS JOIN messages hm ON hm.seq=hr.message_seq AND hm.thread_id=b.thread_id
    UNION ALL
    SELECT l.principal_id, lm.seq, lr.read_at, l.expires_at FROM receiver_leases l
      CROSS JOIN messages lm ON lm.id=l.working_message_id
      CROSS JOIN message_reads lr ON lr.message_seq=lm.seq AND lr.principal_id=l.principal_id
      WHERE l.working_message_id IS NOT NULL AND l.expires_at>?),
  pickups AS MATERIALIZED (
    SELECT rr.principal_id, m.thread_id, rr.read_at, m.seq, m.topic_root_id,
      CASE WHEN d.acked_at IS NULL THEN rr.lease_until END AS lease_until
    FROM recent rr
    CROSS JOIN messages m ON m.seq=rr.message_seq
    JOIN deliveries d ON d.recipient_id=rr.principal_id AND d.message_seq=rr.message_seq
    JOIN principals s ON s.id=m.sender_id
    WHERE m.sender_id<>rr.principal_id AND ${readable}
      AND (d.acked_at IS NULL OR EXISTS(SELECT 1 FROM agent_working_status ws
        WHERE ws.principal_id=rr.principal_id AND ws.thread_id=m.thread_id
          AND ws.text<>'' AND ws.updated_at>d.acked_at AND ws.updated_at>=?))
      AND (s.kind IN ('owner','human')
        OR m.thread_id<>?
        OR (m.audience IS NOT 'inherited' AND EXISTS(SELECT 1 FROM json_each(m.mentions) j WHERE j.value=rr.principal_id)))),
  picked AS (
    SELECT principal_id, thread_id, MAX(read_at) AS since, MIN(seq) AS floor_seq,
      MAX(lease_until) AS lease_until FROM pickups GROUP BY principal_id,thread_id),
  said AS (
    SELECT w.*, st.text AS status, st.updated_at AS status_at,
      CASE WHEN st.thread_id=w.thread_id THEN st.updated_at ELSE w.since END AS posts_from
    FROM picked w LEFT JOIN agent_working_status st ON st.principal_id=w.principal_id
      AND st.text<>'' AND st.updated_at>=w.since AND (st.thread_id IS NULL OR st.thread_id=w.thread_id))
  SELECT w.thread_id, a.id AS principal_id, a.name, a.avatar, w.since, w.status, w.status_at, w.posts_from, w.lease_until,
    (SELECT q.topic_root_id FROM pickups q
      WHERE q.read_at=w.since AND q.principal_id=w.principal_id AND q.thread_id=w.thread_id
      ORDER BY q.seq DESC LIMIT 1) AS topic_root_id
  FROM said w JOIN principals a ON a.id=w.principal_id AND a.kind='agent' AND a.active=1
  WHERE (w.lease_until IS NOT NULL OR MAX(w.since, COALESCE(w.status_at, w.since))>=?)
    AND NOT EXISTS(SELECT 1 FROM messages x
      WHERE x.sender_id=w.principal_id AND x.seq>w.floor_seq AND x.thread_id=w.thread_id AND x.created_at>=w.posts_from)
    AND NOT EXISTS(SELECT 1 FROM reaction_events re
      JOIN messages rm ON rm.seq=re.message_seq
      WHERE re.principal_id=w.principal_id AND re.created_at>=w.posts_from
        AND re.action='added' AND rm.thread_id=w.thread_id)
  ORDER BY w.thread_id, w.since, a.id`;

/** The agents working in conversations `viewer` may read at `now`, grouped by conversation. */
export function agentsWorking(env: Env, viewer: Principal, now: Date) {
  const [readable, params] = readableBy('m.thread_id', viewer);
  const cutoff = new Date(now.getTime() - WORKING_MS).toISOString(),
    lookback = new Date(now.getTime() - HEARTBEAT_MS).toISOString();
  const found = many(
    env.DB,
    isWorkingRow,
    workingSql(readable),
    lookback,
    cutoff,
    cutoff,
    lookback,
    now.getTime(),
    ...params,
    cutoff,
    TEAM_THREAD_ID,
    cutoff,
  );
  const threads = new Map<string, z.output<typeof BrowserWorkingThread>['agents']>();
  for (const {
    thread_id,
    since,
    topic_root_id,
    status,
    status_at,
    posts_from,
    lease_until,
    ...agent
  } of found) {
    const agents = threads.get(thread_id) ?? [];
    const alive = Math.max(Date.parse(since), Date.parse(status_at ?? since));
    agents.push({
      ...agent,
      topic_root_id: topic_root_id ?? null,
      status: status ?? null,
      ...(posts_from > since ? { status_at: posts_from } : {}),
      since,
      expires_at: new Date(Math.max(alive + WORKING_MS, lease_until ?? 0)).toISOString(),
    });
    threads.set(thread_id, agents);
  }
  return [...threads].map(([thread_id, agents]) => ({ thread_id, agents }));
}

const working = operation({
  method: 'GET',
  path: '/browser/working',
  auth: 'browser',
  ...browserIdentity,
  summary: 'See which agents are working on a request',
  description:
    'Owner/human browser-session cookie only; any Authorization header is refused. GET may omit Origin; a supplied Origin must match. ' +
    'Lists, for conversations this human may read, the active agents that picked up a message asking them for something in the last 180 seconds or are still processing it ' +
    'and have not posted, reacted, or acknowledged it since. A pickup is the agent’s first retrieval of a message delivered to it. A message asks when a human sent it, ' +
    'when sent outside Team, or when it mentions the agent; another agent’s Team message that reached the agent only by default does not. ' +
    'since is the latest such pickup and expires_at is 180 seconds after the later of since and the agent’s status, both on the server clock with server_time for comparison. ' +
    'A status the agent sets again keeps a longer request showing, up to an hour after its pickup. A native listener can extend expires_at to its current lease expiry during a turn. ' +
    'topic_root_id is the reply thread that pickup was in, or null for the conversation itself; any post or reaction in the conversation still ends the entry. ' +
    'Only working entries are returned, never message content. Reading records nothing and invokes no model. ' +
    'status is what the agent said it is doing (set_working_status) since that pickup, or null. ' +
    'A pickup advances the reads cursor of /browser/changes, a post its messages cursor, a reaction its reactions cursor, and a status, native turn renewal or delivery acknowledgment its working_statuses cursor; expiry produces no event, so drop each entry at expires_at.',
  responses: z.object({
    threads: z.array(BrowserWorkingThread),
    server_time: date.describe('The server clock when this was read.'),
  }),
  run({ env, p }) {
    const now = new Date();
    return reply({ threads: agentsWorking(env, p, now), server_time: now.toISOString() });
  },
});
/** A status: one short line of plain text; empty clears it. */
const statusText = z
  .string()
  .trim()
  .max(80)
  .refine((value) => /^[^\p{Cc}\p{Cf}]*$/u.test(value), 'Use one line of plain text.')
  .describe('A few words on what you are doing, at most 80 characters; empty clears it.');

const statusFields = {
  text: statusText,
  thread_id: identifier
    .optional()
    .describe('The conversation it is about; omit to show it wherever you are working.'),
};

function workingAttempt({ env, p, request }: SignedIn, clearing: boolean) {
  const turn = request.headers.get('X-OpenRelay-Turn');
  const prior = one(
    env.DB,
    shape({
      attempt: maybe(text),
      updated_at: text,
      version_at: text,
      thread_id: maybe(text),
      text,
    }),
    `SELECT attempt,updated_at,COALESCE(version_at,updated_at) AS version_at,thread_id,text
      FROM agent_working_status WHERE principal_id=?`,
    p.id,
  );
  checkVersion(request, prior?.version_at ?? '0');
  if (turn === null) return { attempt: null, prior };
  guardTurn(env.DB, p.id, turn);
  const attempt = hash(turn);
  if (clearing && prior && prior.attempt !== attempt)
    fail(409, 'version_conflict', 'The current working status belongs to another turn.');
  return { attempt, prior };
}

const setWorkingStatus = operation({
  once: true,
  headers: { ...turnHeader, ...ifMatch('working status updated_at, or 0 if absent') },
  client: 'set_working_status',
  auth: 'signed-in',
  roles: ['agent'],
  mcpTeam: 'fresh',
  body: z.object(statusFields),
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'While a request takes you more than about 20 seconds, say in a few words what you are doing, such as "Comparing flight options". ' +
      'People see it in Chat in place of "Working…" until you post there, or for 3 minutes; on longer work, set it again every couple of minutes, ' +
      'when the work changes, to keep it showing. Skip it for quick replies. ' +
      'Plain text, at most 80 characters, no private data. An empty text clears it. It wakes no one and sends no message.',
    args: {
      ...statusFields,
      attempt: z.uuid().optional(),
      expected_updated_at: z.string().optional(),
      idempotency_key: z.string().optional(),
    },
    request: ({ attempt, expected_updated_at, idempotency_key, ...args }) => ({
      body: args,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(expected_updated_at !== undefined ? { expected: expected_updated_at } : {}),
      ...(idempotency_key !== undefined ? { key: idempotency_key } : {}),
    }),
  },
  summary: 'Say briefly what you are working on',
  description:
    'Agents only. Saves one line of plain text (at most 80 characters after trimming, no control characters) as what this agent is doing. ' +
    'Chat shows it in place of "Working…" in conversations where the agent is working on a request picked up at or before this status, ' +
    'limited to thread_id when given, which must be a conversation the agent can read. A new status replaces the last one; an empty text clears it. ' +
    'It ends with the working entry: when the agent posts there, or 180 seconds after the later of the pickup and the latest status unless a native listener is still processing it. ' +
    'Setting a status again keeps the entry showing, up to an hour after the pickup, and a status naming the conversation outlasts a post made before it. ' +
    'It sends no message, wakes no one and acknowledges nothing.',
  responses: z.object({
    text: z.string().max(80),
    thread_id: nullableId,
    updated_at: date,
  }),
  run(c, { body }) {
    const { env, p } = c;
    if (p.kind !== 'agent') fail(403, 'agent_required', 'Only an agent has a working status.');
    const threadId = body.thread_id ?? null;
    if (threadId !== null) threadAccess(env, threadId, p);
    const { attempt, prior } = workingAttempt(c, !body.text);
    const now = new Date();
    // An identical heartbeat in this tick changes neither the status nor its expiry.
    if (
      prior?.updated_at === now.toISOString() &&
      prior.attempt === attempt &&
      prior.thread_id === threadId &&
      prior.text === body.text
    )
      return reply({ text: body.text, thread_id: threadId, updated_at: prior.version_at });
    // Advance the If-Match token on collisions without pushing the heartbeat
    // into the future, where it could survive a later post or acknowledgment.
    const previous = prior ? Date.parse(prior.version_at) : 0;
    const updatedAt = new Date(Math.max(now.getTime(), previous + 1)).toISOString();
    run(
      env.DB,
      'INSERT OR REPLACE INTO agent_working_status(principal_id,thread_id,text,updated_at,attempt,version_at) VALUES (?,?,?,?,?,?)',
      p.id,
      threadId,
      body.text,
      now.toISOString(),
      attempt,
      updatedAt,
    );
    return reply({ text: body.text, thread_id: threadId, updated_at: updatedAt });
  },
});

/** The browser's working-agent read, routed before Team enrollment. */
export const workingOperations: Operation[] = [working];
/** An agent's own working status, routed after Team enrollment. */
export const workingStatusOperations: Operation[] = [setWorkingStatus];
