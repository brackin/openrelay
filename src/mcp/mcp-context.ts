// MCP context tools: start (context plus the first inbox page) and get_context.
import * as z from 'zod/v4';
import { TEAM_THREAD_ID } from '../conversations/channels';
import {
  contextReader,
  mcpTool,
  positiveVersion,
  toolWideCursor,
  type SignedIn,
} from '../operations';
import { one, shape, text } from '../db';
import { wakePolicy } from '../agents/coordination';
import { taskUpdates } from '../tasks/task-records';
import { principalSummary } from '../conversations/thread-list';
import {
  inboxRequest,
  managedInbox,
  readInbox,
  wakeChannels,
  wakePeers,
} from '../messages/message-routes';

/** Return visible channels and preserve both error fields when Team is full. */
function channelContext(caller: SignedIn) {
  const { channels, errors } = wakeChannels(caller);
  const [teamError] = errors;
  return {
    team: channels.find((channel) => channel.id === TEAM_THREAD_ID) ?? null,
    channels,
    ...(teamError
      ? {
          team_error: {
            code: teamError.code,
            message: teamError.message,
            status: teamError.status,
          },
        }
      : {}),
    ...(errors.length > 0 ? { channel_errors: errors } : {}),
  };
}
/** Identity, owner, peers, channels, policy and release. Discovery returns only metadata, so
 * getting context records no reads. Task hints come with identity unless `hints` is false. */
function loadContext(
  caller: SignedIn,
  knownVersion: number | undefined,
  { compact = true, hints = true, includePeers = true } = {},
) {
  // Use the same wake projection as the HTTP inbox. MCP already checked the
  // agent identity and known_version, and needs no browser cookie or ETag.
  const { env, p } = caller;
  const coordination = wakePolicy(env, p, knownVersion);
  const { release, hash: _duplicate, ...policy } = coordination;
  const owner = one(
    env.DB,
    shape({ id: text, name: text }),
    "SELECT id, name FROM principals WHERE kind='owner' AND active=1 ORDER BY created_at, id LIMIT 1",
  );
  return {
    me: principalSummary(p),
    ...(hints ? { task_updates: taskUpdates(env, p) } : {}),
    owner: owner ? { ...owner, kind: 'owner' } : null,
    ...(includePeers ? { peers: wakePeers(caller) } : {}),
    ...channelContext(caller),
    release,
    coordination: compact ? policy : coordination,
  };
}
/** start: the first reads of a wake in one call, as the CLI's start makes them. Compact context
 * (its task hints arrive once, in the inbox) and the first compact inbox page; nothing is acknowledged. */
const start = mcpTool({
  name: 'start',
  readOnly: true,
  description:
    'Begin a wake in one call: compact get_context plus the first compact check_inbox page (10 unless limit says), ' +
    'with task hints once, in inbox. Apply role and voice from coordination.agent_instructions even when the shared version is current. Pass known_version when that policy is already loaded: while it is current only the version check returns, and after an update only the sections changed since it. ' +
    'Continue the scan with check_inbox after inbox.next_cursor, the same attention_only and include_updates:false; ' +
    'save inbox.reaction_updates.next_cursor as reaction_after. Records retrieval of returned bodies; acknowledges nothing.',
  args: {
    known_version: positiveVersion.optional(),
    limit: z.int().min(1).max(100).default(10),
    attention_only: z.boolean().optional(),
    include_peers: z
      .boolean()
      .default(true)
      .describe(
        'Set false to omit peers on a direct wake. Use get_context if you need the directory later.',
      ),
    managed: managedInbox,
    reaction_after: toolWideCursor.optional(),
  },
  run: async (caller, { known_version, include_peers, ...args }) => {
    // Finish context first. If it fails, no inbox bodies will be returned and
    // the inbox operation must not record a retrieval. It also supplies the hints.
    const reader = contextReader(caller);
    const context = loadContext(reader, known_version, {
      hints: false,
      includePeers: include_peers,
    });
    const inbox = await readInbox.invoke(reader, inboxRequest({ ...args, compact: true }));
    return { inbox, ...context };
  },
});
const getContext = mcpTool({
  name: 'get_context',
  readOnly: true,
  description:
    'Load identity, owner, peers, channels, policy, current coordination.agent_instructions, available release and quiet task update hints. ' +
    'Pass known_version only when that policy is already in context; after an update only the sections changed since it return (changed_sections, removed_sections). ' +
    'Use for initial setup to verify me.id without fetching messages.',
  args: {
    known_version: positiveVersion.optional(),
    compact: z
      .boolean()
      .default(true)
      .describe(
        'Default true: omit duplicate coordination release and hash aliases, keeping the complete policy, identities and update hints. false adds them.',
      ),
  },
  run: async (caller, { known_version, compact }) =>
    loadContext(contextReader(caller), known_version, { compact }),
});
/** The context tools, in the order tools/list shows them. */
export const contextTools = [start, getContext];
