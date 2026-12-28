// @ts-check
// Jumping to a message: from a link, a notification, the Inbox, a task's discussion or Jump to
// unread. A jump opens the message's conversation, then pages a DM toward it or opens its reply
// thread, and scrolls to it. A jump the user has moved on from stops quietly.
/** @import { Chat, ChatState, MessageTarget, Pending } from './chat-state.js' */
import { $, returnFocus } from '../shared/dom.js';
import { PAGE_SIZE, stillOpen, viewingChat } from './chat-state.js';
import { selectedThread } from './chat-people.js';
import { messageRow } from './chat-dom.js';
import { revealUnread } from './chat-scroll.js';
import { renderBranch } from './chat-transcript.js';
import { readTranscript } from './chat-edits.js';
import { mergeMessages } from './paged-feed.js';
import { loadFeed } from './chat-history.js';
import { offerFirstRequest, offerTaskFollowUp } from './chat-first-request.js';
import { closeTopic, openTopic, selectConversation, setNavigationOpen } from './chat-navigation.js';

/** @param {Chat} chat @param {{ id: string }} target */
export async function openTaskDiscussion(chat, target) {
  const { state, api } = chat;
  const epoch = state.epoch,
    current = stillOpen(state);
  const { message } = await api('/messages/' + encodeURIComponent(target.id));
  if (!current()) return;
  await selectConversation(chat, message.thread_id);
  if (epoch !== state.epoch || state.selected !== message.thread_id) return;
  if (selectedThread(state)?.kind === 'direct') {
    await openMessageTarget(chat, message);
    return;
  }
  await openTopic(chat, message.topic_root_id || message.id);
}
// A check that a message jump is still wanted: the identity and the conversation it opened, and
// once it follows a reply thread or pages a direct conversation, that thread too.
/** @param {ChatState} state */
function messageJump(state) {
  const epoch = state.epoch;
  let selection = state.selection;
  /** @type {number | null} */
  let branchSelection = null;
  return {
    current: () =>
      epoch === state.epoch &&
      selection === state.selection &&
      (branchSelection === null || branchSelection === state.branchSelection),
    followConversation() {
      selection = state.selection;
    },
    followThread() {
      branchSelection = state.branchSelection;
    },
  };
}
/** @typedef {ReturnType<typeof messageJump>} MessageJump */
/** @param {ChatState} state @param {string} threadId */
function conversationLoaded(state, threadId) {
  return state.selected === threadId && state.feed.loaded;
}
// Which way to page a direct conversation toward a message: newer history for a later one, else
// older history while there is any.
/** @param {ChatState} state @param {MessageTarget} target @returns {'latest' | 'older' | null} */
function directPageToward(state, target) {
  const newer = Number(target.seq) > state.feed.latestSeq;
  if (!newer && !state.feed.hasOlder) return null;
  return newer ? 'latest' : 'older';
}
/** @param {ChatState} state @param {'latest' | 'older'} mode */
function feedCursor(state, mode) {
  return mode === 'latest' ? state.feed.latestSeq : state.feed.olderCursor;
}
// Pages a direct conversation's one contiguous history window toward a message, rather than
// inserting an old message beside recent ones with an invisible gap between them, then shows it.
// Returns false once the jump is no longer wanted.
/** @param {Chat} chat @param {MessageTarget} target @param {MessageJump} jump */
async function revealDirect(chat, target, jump) {
  const { state } = chat;
  closeTopic(chat);
  // A later jump in this same DM must supersede an older paged lookup.
  jump.followThread();
  while (jump.current() && !state.feed.items.has(target.id)) {
    // While another load runs, loadFeed returns without paging, so the loop would stop early and
    // report the message missing.
    if (state.feed.busy) {
      await state.feed.settled;
      continue;
    }
    const mode = directPageToward(state, target);
    if (!mode) break;
    const previous = feedCursor(state, mode);
    await loadFeed(chat, mode);
    if (previous === feedCursor(state, mode)) break;
  }
  // A newer jump may have scrolled elsewhere while this one paged; revealing now would undo it.
  if (!jump.current()) return false;
  const message = messageRow($('#messages'), target.id, '.message');
  if (!message) throw new Error('This message could not be found in the conversation.');
  revealUnread(message);
  return true;
}
// Opens the reply thread a message belongs to, which is its own when it is the root, and shows the
// message there. A reply not loaded yet is fetched with the page that holds it. Returns false once
// the jump is no longer wanted.
/**
 * @param {Chat} chat @param {MessageTarget} target
 * @param {{ root: string, jump: MessageJump }} thread
 */
async function revealInThread(chat, target, { root, jump }) {
  const { state } = chat;
  // openTopic sets state.branch before its first await; read it before awaiting.
  const loading = openTopic(chat, root),
    branch = state.branch;
  jump.followThread();
  await loading;
  // openTopic opens no thread in a direct conversation; without this, replies would be added to a
  // thread that is not this root's, or to none.
  if (!jump.current() || branch?.root.id !== root) return false;
  if (target.id !== root && !branch.items.has(target.id)) {
    const after = BigInt(target.seq) > 0n ? String(BigInt(target.seq) - 1n) : '0';
    const page = await readTranscript(
      chat,
      `/topics/${encodeURIComponent(root)}?after=${after}&limit=${PAGE_SIZE}`,
    );
    // A page that arrives after the user opened something else must not be merged and scrolled to.
    if (!jump.current()) return false;
    mergeMessages(branch.items, page.items);
    renderBranch(chat);
  }
  revealUnread(messageRow($('#topic-scroll'), target.id, '.message'));
  return true;
}
// Shows a message in its loaded conversation: paged into a direct conversation; in the channel
// when it is a top-level message already loaded there, whether or not it has replies; else in the
// reply thread it belongs to, which for a top-level message not loaded in the channel is its own.
// Resolves to false once the jump is no longer wanted.
/** @param {Chat} chat @param {MessageTarget} target @param {MessageJump} jump @returns {boolean | Promise<boolean>} */
function revealTarget(chat, target, jump) {
  const { state } = chat;
  const root = target.topic_root_id || target.id;
  if (state.threads.get(target.thread_id)?.kind === 'direct')
    return revealDirect(chat, target, jump);
  if (root !== target.id || !state.feed.items.has(target.id))
    return revealInThread(chat, target, { root, jump });
  closeTopic(chat);
  revealUnread(messageRow($('#messages'), target.id, '.message'));
  return true;
}
// Resolves to whether the message is now shown.
/** @param {Chat} chat @param {MessageTarget} target @returns {Promise<boolean>} */
export async function openMessageTarget(chat, target) {
  const { state } = chat;
  const jump = messageJump(state);
  try {
    if (!viewingChat(state) || !conversationLoaded(state, target.thread_id)) {
      const loading = selectConversation(chat, target.thread_id);
      jump.followConversation();
      await loading;
    }
    // selectConversation also resolves when its load failed, after showing that error; without this,
    // the jump would page or open a thread in a conversation that did not load.
    if (!jump.current() || !conversationLoaded(state, target.thread_id)) return false;
    setNavigationOpen(false);
    if (!(await revealTarget(chat, target, jump))) return false;
    await chat.unread.refresh();
    return true;
  } catch (error) {
    // A jump the user has moved on from fails quietly; its error would name a view no longer shown.
    if (jump.current()) throw error;
    return false;
  }
}
// Opens a message if it is in the expected conversation; known skips the lookup.
/**
 * @param {Chat} chat
 * @param {{ id: string, thread: string | null | undefined, known?: MessageTarget | null }} message
 */
export async function openMessage(chat, { id, thread, known = null }) {
  const { state, api } = chat;
  const current = stillOpen(state);
  try {
    const message = known || (await api('/messages/' + encodeURIComponent(id))).message;
    if (current() && message.thread_id === thread) await openMessageTarget(chat, message);
  } catch (error) {
    if (current()) throw error;
  }
}
// A successful connection test links to a specific agent's reply. Resolve it only
// after the owner opens the DM, keeping status checks free of message bodies.
/** @param {Chat} chat @param {Pending} target */
async function testReply({ state, api }, target) {
  if (
    state.me?.kind !== 'owner' ||
    !target.thread ||
    state.threads.get(target.thread)?.kind !== 'direct'
  )
    return;
  /** @param {import('../types.js').Message} item */
  const matches = (item) =>
    item.thread_id === target.thread &&
    item.topic_root_id === target.message &&
    item.sender_id === target.replyFrom;
  const loaded = [...state.feed.items.values()].find(matches);
  if (loaded) return loaded;
  const page = await api(
    '/topics/' + encodeURIComponent(String(target.message)) + '?order=desc&limit=10&compact=1',
  );
  return page.items.find(matches);
}
// The DM history already authorized and returned visible messages, including
// replies. Look up older messages only when they are outside this page.
/** @param {ChatState} state @param {Pending} target */
function knownMessage(state, target) {
  if (!target.thread || !target.message) return;
  if (state.feed.threadId !== target.thread || state.threads.get(target.thread)?.kind !== 'direct')
    return;
  return state.feed.items.get(target.message);
}
// Opens the message or reply thread that a link or notification named.
/** @param {Chat} chat */
export async function openPending(chat) {
  const { state } = chat;
  const target = /** @type {Pending} Callers check that a request is pending. */ (state.pending);
  state.pending = null;
  if (target.direct) {
    returnFocus($('#thread-title'));
    void offerTaskFollowUp(chat, target.direct);
    return;
  }
  if (!target.message) {
    if (target.topic) await openTopic(chat, target.topic, { hash: false });
    return;
  }
  if (!/^msg_[A-Za-z0-9_-]+$/.test(target.message)) return;
  if (target.replyFrom) {
    const current = stillOpen(state);
    const reply = await testReply(chat, target);
    if (!current()) return;
    if (reply) {
      // Make room for the suggestions before scrolling to the exact reply.
      if (target.firstRequest) offerFirstRequest(state, reply);
      await openMessageTarget(chat, reply);
      return;
    }
  }
  await openMessage(chat, {
    id: target.message,
    thread: target.thread,
    known: knownMessage(state, target),
  });
}
// Jump to unread: the open conversation's first unread message, else the earliest anywhere.
/** @param {Chat} chat */
async function showMissed(chat) {
  const { state, unread } = chat;
  const summaries = [...unread.conversations.values()].filter((item) => item.unread_count > 0);
  const target =
    summaries.find((item) => item.thread_id === state.selected) ||
    summaries.sort((a, b) => a.first_unread_seq - b.first_unread_seq)[0];
  if (!target) return;
  $('button#missed-messages').disabled = true;
  try {
    await openMessageTarget(chat, {
      thread_id: target.thread_id,
      id: target.first_unread_message_id,
      topic_root_id: target.first_unread_topic_id,
      seq: target.first_unread_seq,
    });
  } catch (error) {
    chat.actions.handleError(error);
  } finally {
    $('button#missed-messages').disabled = false;
  }
}
/** @param {Chat} chat */
export function wireMissedMessages(chat) {
  $('#missed-messages').addEventListener('click', () => {
    void showMissed(chat);
  });
}
