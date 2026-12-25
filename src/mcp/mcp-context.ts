// MCP context tools: start (context plus the first inbox page) and get_context.
import * as z from 'zod/v4';
import { readableSharedChannels, TEAM_THREAD_ID } from '../conversations/channels';
import { customChannels } from '../conversations/custom-channels';
import {
  contextReader,
  flagValue,
  mcpTool,
  positiveVersion,
  toolWideCursor,
  type SignedIn,
} from '../operations';
import { me, principals } from '../agents/identity-routes';
import { readPolicy } from '../agents/coordination';
import { principalSummary } from '../conversations/thread-list';
import { mcpReactionLimit, readInbox } from '../messages/message-routes';

/**
 * The policy get_context returns: in full, or for a caller holding known_version, the version
 * check while that is current and only the sections changed since it after an update.
 */
async function contextPolicy(caller: SignedIn, knownVersion: number | undefined, compact: boolean) {
  const coordination = await readPolicy.invoke(
    caller,
    knownVersion === undefined ? {} : { query: { since: String(knownVersion) } },
  );
  if (!coordination) return { release: undefined, coordination };
  const { release, hash: _duplicate, ...policy } = coordination;
  return { release, coordination: compact ? policy : coordination };
}
/** Team, Random and any custom channels this caller belongs to as {id,title,kind}. A shared channel
 * over capacity is omitted with channel_errors; a Team failure keeps team=null and adds team_error. */
function channelContext({ env, p, channels: available }: SignedIn) {
  // /channels also loads every member of every channel. Context only needs the
  // caller's readable threads, with the same enrollment and capacity checks.
  const shared = readableSharedChannels(env, p, available);
  const channels = [
    ...shared.items.map(({ id, title, kind }) => ({ id, title, kind })),
    ...customChannels(env, p),
  ];
  const errors = shared.errors ?? [];
  const teamError = errors.find((error) => error.thread_id === TEAM_THREAD_ID);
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
async function loadContext(
  caller: SignedIn,
  knownVersion: number | undefined,
  { compact = true, hints = true } = {},
) {
  // Shared-channel capacity must not block identity, policy or existing DMs.
  const [self, peers, { release, coordination }] = await Promise.all([
    hints ? me.invoke(caller, {}) : { principal: caller.p },
    principals.invoke(caller, {}),
    contextPolicy(caller, knownVersion, compact),
  ]);
  const owner = peers.items.find((peer) => peer.kind === 'owner' && peer.active === 1);
  return {
    me: principalSummary(self.principal),
    ...('task_updates' in self ? { task_updates: self.task_updates } : {}),
    owner: owner ? { id: owner.id, name: owner.name, kind: owner.kind } : null,
    peers: peers.items
      .filter((peer) => peer.kind === 'agent' && peer.active === 1 && peer.id !== self.principal.id)
      .map((peer) =>
        peer.description
          ? { ...principalSummary(peer), description: peer.description }
          : principalSummary(peer),
      ),
    ...channelContext(caller),
    release,
    coordination,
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
    reaction_after: toolWideCursor.optional(),
  },
  run: async (caller, { known_version, limit, attention_only, reaction_after }) => {
    const query = {
      after: '0',
      limit: String(limit),
      include_acked: '0',
      attention_only: flagValue(attention_only),
      reaction_after,
      reaction_limit: mcpReactionLimit({ reaction_after }),
      compact: '1',
    };
    // The inbox page carries the task hints, so context skips computing them again.
    const reader = contextReader(caller);
    const [context, inbox] = await Promise.all([
      loadContext(reader, known_version, { hints: false }),
      readInbox.invoke(reader, { query }),
    ]);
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
  run: (caller, { known_version, compact }) =>
    loadContext(contextReader(caller), known_version, { compact }),
});
/** The context tools, in the order tools/list shows them. */
export const contextTools = [start, getContext];
