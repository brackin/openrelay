// @ts-check
// Loading the two transcripts' history: the open conversation's pages, the open reply thread's
// pages with an agent's read marker, the reply counts shown under channel messages, and the
// Load earlier buttons. Each load is fenced by the feed or thread object it started with, which
// selecting a conversation or thread, or changing identity, replaces.
/** @import { Message } from './types.js' */
/** @import { PageMode } from './paged-feed.js' */
/** @import { Branch, Chat, ChatState, Feed } from './chat-state.js' */
import { loadPages } from './paged-feed.js';
import { $ } from './dom.js';
import { PAGE_SIZE, stillOpen, viewingChat } from './chat-state.js';
import { absorbPeople, members } from './chat-people.js';
import { setHistoryStatus } from './chat-dom.js';
import { updateTopicActions } from './chat-messages.js';
import { renderBranch, renderFeed, renderHeading, renderReplyCount } from './chat-transcript.js';

/** @param {Chat} chat @param {PageMode} [mode] */
export async function loadFeed(chat, mode = 'latest') {
  const { state, api } = chat;
  if (!viewingChat(state)) return true;
  const feed = state.feed,
    threadId = feed.threadId;
  if (!state.me || !threadId) return false;
  const direct = state.threads.get(threadId)?.kind === 'direct';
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
        direct
          ? `/threads/${encodeURIComponent(threadId)}?${query}`
          : threadId === state.team?.id
            ? '/team?' + query
            : `/threads/${encodeURIComponent(threadId)}/topics?${query}`,
      ),
    accept: (result) => {
      if (result.thread) {
        if (result.thread.id === 'thr_team') state.team = result.thread;
        state.threads.set(result.thread.id, result.thread);
        absorbPeople(state, members(result.thread));
      }
      return result.topics || result;
    },
    finish: (mode, added) => {
      renderHeading(chat);
      if (mode !== 'latest' || added)
        renderFeed(chat, { pin: mode === 'initial', added: mode === 'latest' && added });
      if (mode === 'initial')
        void chat.directDrafts.open({
          thread: state.threads.get(threadId),
          drafts: state.drafts,
          known: feed.items,
          valid,
        });
    },
  });
}
// Keeps the read position the server confirmed, on the thread and on its channel row.
/** @param {ChatState} state @param {Branch} branch @param {{ through: number, readSeq: number }} read */
function keepBranchRead(state, branch, { through, readSeq }) {
  branch.readSeq = readSeq;
  const item = state.feed.items.get(branch.root.id);
  if (item) {
    item.read_seq = readSeq;
    if (through >= Number(branch.lastSeq || 0)) item.unread_count = 0;
  }
}
// An agent's page marks the open reply thread read through its latest loaded reply, only ever
// forward. People's reads are tracked by what they see instead.
/** @param {Chat} chat */
async function markBranchRead({ state, api }) {
  const branch = state.branch;
  if (!branch || document.hidden || state.me?.kind !== 'agent') return;
  const through = Math.max(
    branch.root.seq,
    ...[...branch.items.values()].map((message) => message.seq),
  );
  if (through <= Number(branch.readSeq || 0)) return;
  const result = await api(`/topics/${encodeURIComponent(branch.root.id)}/read`, {
    method: 'POST',
    data: { through_seq: through },
  });
  // Each reply thread opened, closed or signed out of replaces state.branch.
  if (branch !== state.branch) return;
  keepBranchRead(state, branch, { through, readSeq: result.read_seq });
}
/** @param {Chat} chat @param {PageMode} [mode] */
export async function loadBranch(chat, mode = 'latest') {
  const { state, api } = chat;
  const branch = state.branch;
  if (!state.me || !branch) return true;
  const valid = () => branch === state.branch;
  return loadPages(branch, mode, {
    list: $('#topic-messages'),
    more: $('button#more-replies'),
    pageSize: PAGE_SIZE,
    valid,
    request: (query) => api(`/topics/${encodeURIComponent(branch.root.id)}?${query}`),
    accept: (result) => {
      if (result.thread_id !== state.selected)
        throw new Error(
          'This reply thread belongs to another conversation. Open its conversation first.',
        );
      branch.root = result.closed_at
        ? { ...result.root, closed_at: result.closed_at }
        : result.root;
      branch.thread_id = result.thread_id;
      branch.readSeq = result.read_seq;
      branch.lastSeq = result.last_seq;
      return result;
    },
    finish: async (mode, added) => {
      await markBranchRead(chat);
      if (!valid()) return;
      if (mode !== 'latest' || added)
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
  const all = [...feed.items.values()].sort((a, b) => b.seq - a.seq),
    bounds = $('#message-scroll').getBoundingClientRect();
  const topicRows = /** @type {NodeListOf<HTMLElement>} Rows are HTML elements. */ (
    $('#messages').querySelectorAll('.topic-entry')
  );
  const visible = [...topicRows]
    .filter((element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    })
    .map((element) => element.dataset.message);
  const rotated = [
    ...all.slice(state.pollPage % all.length),
    ...all.slice(0, state.pollPage % all.length),
  ];
  return [
    ...new Set([
      state.branch?.root.id,
      ...visible,
      ...all.slice(0, 10).map((message) => message.id),
      ...rotated.map((message) => message.id),
    ]),
  ]
    .filter(Boolean)
    .slice(0, 50);
}
// Updates the counts on the loaded messages and their rows, and the open thread's reply count.
/** @param {Chat} chat @param {Feed} feed @param {(Partial<Message> & { id: string })[]} items */
function applyRootStatus(chat, feed, items) {
  const { state } = chat;
  const entries = new Map(
    [
      .../** @type {NodeListOf<HTMLElement>} Rows are HTML elements. */ (
        $('#messages').querySelectorAll('.topic-entry')
      ),
    ].map((element) => [element.dataset.message, element]),
  );
  for (const status of items) {
    const message = feed.items.get(status.id);
    if (message) {
      // Status carries closed_at only while a thread is closed, so a reopened one loses its mark.
      if (!status.closed_at) delete message.closed_at;
      Object.assign(message, status);
      const entry = entries.get(status.id);
      if (entry) updateTopicActions(chat, entry, message);
    }
    if (state.branch?.root.id === status.id) state.branch.replyCount = status.reply_count;
  }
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
  $('#more-messages').addEventListener('click', async () => {
    try {
      await loadFeed(chat, 'older');
    } catch (error) {
      chat.actions.handleError(error);
    }
  });
  $('#more-replies').addEventListener('click', async () => {
    try {
      await loadBranch(chat, 'older');
    } catch (error) {
      chat.actions.handleError(error);
    }
  });
}
