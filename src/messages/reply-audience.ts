// Resolve delivery inside the send transaction after the parent and thread pass access checks.
import { TEAM_THREAD_ID } from '../conversations/channels';
import { isCustomChannel } from '../conversations/custom-channels';
import { exists, many, maybe, num, one, shape, text } from '../db';
import { broadcastSequences } from './message-metadata';
import { fail } from '../security';
import { mentionTargets } from '../store';
import type { Env, NewMessage } from '../types';
import type { findThread } from '../conversations/conversation-access';
import type { AccessScope } from '../operations';
import type { Send } from './message-input';

type Conversation = Pick<NonNullable<ReturnType<typeof findThread>>, 'id' | 'kind'>;
type Attention = Pick<Send, 'mentions' | 'notify' | 'expected' | 'replyTo'> & {
  root: string | undefined;
};
type Selection = Pick<NewMessage, 'audience' | 'recipients'>;

const samePeople = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));
function audienceChanged(): never {
  fail(
    409,
    'audience_changed',
    'The recipients changed. Review who to notify before sending again.',
  );
}

function activePeers({ env, p }: AccessScope, thread: Conversation) {
  // Routing needs membership and activity, not each participant's profile and avatar.
  const members = many(
    env.DB,
    shape({ id: text, active: num }),
    `SELECT p.id,p.active FROM thread_members tm JOIN principals p ON p.id=tm.principal_id
    WHERE tm.thread_id=? ORDER BY p.created_at,p.id`,
    thread.id,
  );
  const joined = members.some((member) => member.id === p.id);
  if (!joined && thread.kind === 'direct')
    fail(403, 'direct_observer', 'You can observe this conversation; create a group to join it.');
  if (!joined && members.length >= 32)
    fail(409, 'member_limit', 'This thread already has 32 participants.');
  const peers = members.filter((member) => member.id !== p.id);
  const everyone = peers.filter((member) => member.active !== 0).map((member) => member.id);
  return { everyone, inactive: peers.length - everyone.length };
}

// Older messages have no saved audience. Only treat a quiet legacy post
// as a broadcast when the original deliveries support that interpretation.
function legacyAudience(env: Env, seq: number, mentions: string[]) {
  if (mentions.length)
    return broadcastSequences(env, [{ seq, mentions }]).has(seq) ? 'all' : 'selected';
  return exists(env.DB, 'SELECT 1 FROM deliveries WHERE message_seq=? AND wake_requested=1', seq)
    ? 'all'
    : 'review';
}

// Called only after checking the parent and root in the authorized conversation.
// A named group stays fixed even when it included every member at the time.
function inherit({ env, p }: AccessScope, id: string, everyone: string[]): Selection {
  const row = one(
    env.DB,
    shape({ seq: num, sender_id: text, mentions: maybe(text), audience: maybe(text) }),
    'SELECT seq,sender_id,mentions,audience FROM messages WHERE id=?',
    id,
  );
  if (!row) fail(404, 'not_found', 'Message not found.');
  const mentions = mentionTargets(row.mentions);
  const audience = row.audience ?? legacyAudience(env, row.seq, mentions);
  if (audience === 'review')
    fail(
      409,
      'choose_recipients',
      'Choose recipients for this reply. Use --mention or --all in the CLI, or mentions or notify:all in the API.',
    );
  if (!mentions.length || audience === 'all') return { audience: 'all', recipients: everyone };
  const recipients = [...new Set([row.sender_id, ...mentions])]
    .filter((person) => person !== p.id)
    .sort();
  if (!recipients.length || recipients.some((person) => !everyone.includes(person)))
    audienceChanged();
  return { audience: 'inherited', recipients };
}

function sameAudience(a: Selection, b: Selection) {
  return a.audience === b.audience && samePeople(a.recipients, b.recipients);
}

function inheritsAudience(notify: Attention['notify']) {
  return notify === 'reply' || notify === 'topic';
}

function selectAudience(sender: AccessScope, everyone: string[], request: Attention): Selection {
  const { mentions, notify, replyTo, root } = request;
  if (mentions.some((target) => !everyone.includes(target)))
    fail(
      400,
      'invalid_mentions',
      'Mention active members of this conversation other than yourself.',
    );
  if (mentions.length && notify !== 'all') return { audience: 'selected', recipients: mentions };
  if (replyTo === undefined || !inheritsAudience(notify))
    return { audience: 'all', recipients: everyone };
  const answer = inherit(sender, replyTo, everyone);
  if (notify === 'topic' && root !== undefined && root !== replyTo) {
    const discussion = inherit(sender, root, everyone);
    if (!sameAudience(answer, discussion))
      fail(
        409,
        'choose_reply_target',
        `This message and the discussion have different recipients. Use reply ${replyTo} for this message or topic-reply ${root} for the original discussion.`,
      );
  }
  return answer;
}

export function recipientsIn(sender: AccessScope, thread: Conversation, request: Attention) {
  const { env } = sender;
  const { expected, replyTo } = request;
  const { everyone, inactive } = activePeers(sender, thread);
  // A DM always keeps the same peer, including on a legacy nested reply.
  const selection = selectAudience(
    sender,
    everyone,
    thread.kind === 'direct' ? { ...request, replyTo: undefined } : request,
  );
  if (expected && !samePeople(selection.recipients, expected)) audienceChanged();
  if (
    !selection.recipients.length &&
    (replyTo !== undefined || (thread.id !== TEAM_THREAD_ID && !isCustomChannel(env.DB, thread.id)))
  )
    fail(400, 'no_recipients', 'The thread has no other active participants.');
  return { ...selection, inactive_skipped: selection.audience === 'all' ? inactive : 0 };
}
