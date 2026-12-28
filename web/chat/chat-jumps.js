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

// A slow message lookup must not open a discussion or show an error in a later view.
/** @param {Chat} chat @param {string} id */
async function lookupMessage({ state, api }, id) {
  const current = stillOpen(state, { thread: true });
  try {
    const { message } = await api('/messages/' + encodeURIComponent(id));
    if (current()) return message;
  } catch (error) {
    if (current()) throw error;
  }
}

/** @param {Chat} chat @param {string} id */
async function loadConversation(chat, id) {
  // selectConversation changes the selection synchronously and handles load errors itself.
  const loading = selectConversation(chat, id);
  const current = stillOpen(chat.state, { thread: true });
  await loading;
  return current() && chat.state.feed.loaded && chat.state.selected === id;
}

/** @param {Chat} chat @param {{ id: string }} target */
export async function openTaskDiscussion(chat, target) {
  const message = await lookupMessage(chat, target.id);
  if (!message || !(await loadConversation(chat, message.thread_id))) return;
  if (selectedThread(chat.state)?.kind === 'direct') await openMessageTarget(chat, message);
  else await openTopic(chat, message.topic_root_id || message.id);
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
/** @param {string} pane @param {string} id */
function revealMessage(pane, id) {
  const message = messageRow($(pane), id, '.message');
  if (!message) throw new Error('This message could not be found in the conversation.');
  revealUnread(message);
  return true;
}

// Keep DM history contiguous when paging toward a message.
/** @param {Chat} chat @param {MessageTarget} target */
async function revealDirect(chat, target) {
  const { state } = chat;
  closeTopic(chat);
  // A later jump in this same DM must supersede an older paged lookup.
  const current = stillOpen(state, { thread: true });
  while (current() && !state.feed.items.has(target.id)) {
    const mode = directPageToward(state, target);
    if (!mode) break;
    // Wait for the page we need before deciding that a message is missing.
    const { busy, settled, readingOlder } = state.feed;
    if (busy || (mode === 'older' && readingOlder)) {
      await (busy ? settled : readingOlder);
      continue;
    }
    const previous = feedCursor(state, mode);
    await loadFeed(chat, mode);
    if (previous === feedCursor(state, mode)) break;
  }
  return current() && revealMessage('#messages', target.id);
}

/** @param {Chat} chat @param {MessageTarget} target @param {string} root */
async function revealInThread(chat, target, root) {
  const { state } = chat;
  const loading = openTopic(chat, root);
  const current = stillOpen(state, { thread: true });
  await loading;
  // A failed initial page leaves the panel open for Retry. Do not fetch a partial
  // page or mark an Inbox item read until the thread has actually loaded.
  const branch = state.branch;
  if (!current() || branch?.root.id !== root || !branch.loaded) return false;
  if (target.id !== root && !branch.items.has(target.id)) {
    const after = BigInt(target.seq) > 0n ? String(BigInt(target.seq) - 1n) : '0';
    const page = await readTranscript(
      chat,
      `/topics/${encodeURIComponent(root)}?after=${after}&limit=${PAGE_SIZE}`,
    );
    // A page that arrives after the user opened something else must not be merged and scrolled to.
    if (!current()) return false;
    mergeMessages(branch.items, page.items);
    renderBranch(chat);
  }
  return revealMessage('#topic-scroll', target.id);
}

/** @param {Chat} chat @param {MessageTarget} target */
function revealTarget(chat, target) {
  const { state } = chat;
  const root = target.topic_root_id || target.id;
  if (state.threads.get(target.thread_id)?.kind === 'direct') return revealDirect(chat, target);
  if (root !== target.id || !state.feed.items.has(target.id))
    return revealInThread(chat, target, root);
  closeTopic(chat);
  return revealMessage('#messages', target.id);
}

/** @param {Chat} chat @param {MessageTarget} target @returns {Promise<boolean>} */
export async function openMessageTarget(chat, target) {
  const { state } = chat;
  if (!viewingChat(state) || state.selected !== target.thread_id || !state.feed.loaded) {
    if (!(await loadConversation(chat, target.thread_id))) return false;
  }
  setNavigationOpen(false);
  // Opening or closing a thread changes the selection before its first await.
  const shown = revealTarget(chat, target);
  const current = stillOpen(state, { thread: true });
  try {
    if (!(await shown)) return false;
    await chat.unread.refresh();
    return true;
  } catch (error) {
    if (current()) throw error;
    return false;
  }
}
// Opens a message if it is in the expected conversation; known skips the lookup.
/**
 * @param {Chat} chat
 * @param {{ id: string, thread: string | null | undefined, known?: MessageTarget | null }} message
 */
export async function openMessage(chat, { id, thread, known = null }) {
  const message = known || (await lookupMessage(chat, id));
  if (message && message.thread_id === thread) await openMessageTarget(chat, message);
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
