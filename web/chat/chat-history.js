// @ts-check
// Loading the two transcripts' history: the open conversation's pages, the open reply thread's
// pages, the reply counts shown under channel messages, and the
// Load earlier buttons. Each load is fenced by the feed or thread object it started with, which
// selecting a conversation or thread, or changing identity, replaces.
/** @import { Message } from '../types.js' */
/** @import { PageMode } from './paged-feed.js' */
/** @import { Chat, ChatState, Feed } from './chat-state.js' */
import { metadataIds } from '../messages/message-metadata.js';
import { loadPages } from './paged-feed.js';
import { $$, $ } from '../shared/dom.js';
import { PAGE_SIZE, stillOpen, viewingChat } from './chat-state.js';
import { absorbPeople, members } from './chat-people.js';
import { setHistoryStatus } from './chat-dom.js';
import { updateTopicActions } from './chat-messages.js';
import { isClosed, setClosedAt } from './thread-closing.js';
import { renderBranch, renderFeed, renderHeading, renderReplyCount } from './chat-transcript.js';

/** @param {Chat} chat @param {PageMode} [mode] */
export async function loadFeed(chat, mode = 'latest') {
  const { state, api } = chat;
  if (!viewingChat(state)) return true;
  const feed = state.feed,
    threadId = feed.threadId;
  if (!state.me || !threadId) return false;
  const team = threadId === 'thr_team',
    thread = state.threads.get(threadId);
  // Its kind picks the page's address, so an unknown conversation waits for its metadata.
  if (!thread && !team) return false;
  // Each conversation selected and each sign-in or sign-out replaces state.feed.
  const valid = () => feed === state.feed;
  return loadPages(feed, mode, {
    list: $('#messages'),
    more: $('button#more-messages'),
    pageSize: PAGE_SIZE,
    valid,
    initial: () => setHistoryStatus('Loading messages…', true),
    request: (query) =>
      api(
        thread?.kind === 'direct'
          ? `/threads/${encodeURIComponent(threadId)}?${query}`
          : team
            ? '/team?' + query
            : `/threads/${encodeURIComponent(threadId)}/topics?${query}`,
      ),
    accept: (result) => {
      // Only Team and DM history include a current roster. The independent sidebar
      // request can overwrite state.threads with a different snapshot.
      feed.members = result.thread?.members;
      if (result.thread) {
        state.threads.set(result.thread.id, result.thread);
        absorbPeople(state, members(result.thread));
      }
      return result.topics || result;
    },
    finish: (mode, added) => {
      renderHeading(chat);
      if (mode !== 'latest' || added)
        renderFeed(chat, { pin: mode === 'initial', added: mode === 'latest' && added });
    },
  });
}
/** @param {Chat} chat @param {PageMode} [mode] */
export async function loadBranch(chat, mode = 'latest') {
  const { state, api } = chat;
  const branch = state.branch;
  if (!state.me || !branch) return true;
  const valid = () => branch === state.branch,
    closed = isClosed(chat);
  return loadPages(branch, mode, {
    list: $('#topic-messages'),
    more: $('button#more-replies'),
    pageSize: PAGE_SIZE,
    valid,
    request: (query) => api(`/topics/${encodeURIComponent(branch.root.id)}?${query}`),
    accept: (result) => {
      if (result.thread_id !== state.selected)
        throw Object.assign(new Error('This thread is in another conversation.'), { status: 404 });
      branch.root = result.closed_at
        ? { ...result.root, closed_at: result.closed_at }
        : result.root;
      branch.thread_id = result.thread_id;
      branch.lastSeq = result.last_seq;
      return result;
    },
    finish: (mode, added) => {
      if (mode !== 'latest' || added || closed !== isClosed(chat))
        renderBranch(chat, { pin: mode === 'initial', added: mode === 'latest' && added });
      if (mode === 'initial')
        chat.unread.openedTopic(
          branch.root.id,
          Number(branch.lastSeq || branch.latestSeq),
          () => valid() && viewingChat(state) && !$('#topic-panel').hidden,
        );
    },
  });
}
// The channel rows whose reply counts to look up, at most 50: the open thread's root, the rows in
// view, the newest ten, then the rest in turn, a page further each time.
/** @param {ChatState} state @param {Feed} feed */
function statusIds(state, feed) {
  const newest = [...feed.items.values()].sort((a, b) => b.seq - a.seq).map((row) => row.id);
  const priority = state.branch ? [state.branch.root.id] : [];
  const bounds = $('#message-scroll').getBoundingClientRect();
  for (const row of $$('.topic-entry', $('#messages'))) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > bounds.top && rect.top < bounds.bottom && row.dataset.message)
      priority.push(row.dataset.message);
  }
  return metadataIds(newest, priority, state.pollPage);
}
// Updates the counts and closed marks on the loaded messages, their rows and the open thread.
/** @param {Chat} chat @param {Feed} feed @param {(Partial<Message> & { id: string })[]} items */
function applyRootStatus(chat, feed, items) {
  const { state } = chat,
    closed = isClosed(chat);
  const entries = new Map(
    [...$$('.topic-entry', $('#messages'))].map((element) => [element.dataset.message, element]),
  );
  for (const status of items) {
    const message = feed.items.get(status.id);
    if (message) {
      Object.assign(message, status);
      setClosedAt(message, status.closed_at);
      const entry = entries.get(status.id);
      if (entry) updateTopicActions(chat, entry, message);
    }
    if (state.branch?.root.id === status.id) {
      state.branch.replyCount = status.reply_count;
      setClosedAt(state.branch.root, status.closed_at);
    }
  }
  if (closed !== isClosed(chat)) renderBranch(chat);
}
// Refreshes the reply counts under channel messages. Resolves to false when the conversation or
// thread changed before the counts arrived.
/** @param {Chat} chat */
export async function refreshRootStatus(chat) {
  const { state, api } = chat;
  if (!viewingChat(state)) return true;
  const feed = state.feed;
  if (!feed.loaded || !feed.items.size || state.threads.get(feed.threadId)?.kind === 'direct')
    return true;
  const current = stillOpen(state, { thread: true });
  const ids = statusIds(state, feed);
  /** @type {{ items: (Partial<Message> & { id: string })[] }} */
  const result = await api(
    `/threads/${encodeURIComponent(/** @type {string} A loaded feed has a conversation. */ (feed.threadId))}/topics/status?message_ids=${ids.map(encodeURIComponent).join(',')}`,
  );
  if (!current()) return false;
  applyRootStatus(chat, feed, result.items);
  // Updating counts must not remount message bodies, interrupt arrival animations,
  // reset reading timers, or discard selected text.
  state.pollPage += 20;
  renderReplyCount(state);
  return true;
}
/** @param {Chat} chat */
export function wireOlderHistory(chat) {
  $('#more-messages').addEventListener('click', () =>
    loadFeed(chat, 'older').catch(chat.actions.handleError),
  );
  $('#more-replies').addEventListener('click', () =>
    loadBranch(chat, 'older').catch(chat.actions.handleError),
  );
}
