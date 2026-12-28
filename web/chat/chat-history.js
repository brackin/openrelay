// @ts-check
// Loading the two transcripts' history: the open conversation's pages, the open reply thread's
// pages, the reply counts shown under channel messages, and the
// Load earlier buttons. Each load is fenced by the feed or thread object it started with, which
// selecting a conversation or thread, or changing identity, replaces.
/** @import { Message } from '../types.js' */
/** @import { PageMode } from './paged-feed.js' */
/** @import { Chat, ChatState, Feed } from './chat-state.js' */
import { activeRead } from './active-read.js';
import { METADATA_BATCH_SIZE, metadataIds } from '../messages/message-metadata.js';
import { readTranscript } from './chat-edits.js';
import { applyNewerEdit, loadPages } from './paged-feed.js';
import { $$, $ } from '../shared/dom.js';
import { CHANGE_INTERVAL, PAGE_SIZE, paused, stillOpen, viewingChat } from './chat-state.js';
import { absorbThread } from './chat-people.js';
import { setHistoryStatus } from './chat-dom.js';
import { firstRowBelow } from './chat-scroll.js';
import { updateTopicActions } from './chat-messages.js';
import { isClosed, applyClosure } from './thread-closing.js';
import { renderHeading } from './chat-heading.js';
import { renderBranch, renderFeed, renderReplyCount } from './chat-transcript.js';

// A loaded view can ask for its next pages in the counter request. Explicit
// reconciliation, initial loads and navigation still use the ordinary page URLs.
/** @param {import('./paged-feed.js').PagedHistory} view */
const settledHistory = (view) => view.loaded && !view.busy;
/** @param {ChatState} state */
export function transcriptHint(state) {
  const { feed, branch, changes } = state;
  if (
    !viewingChat(state) ||
    paused() ||
    !settledHistory(feed) ||
    !feed.threadId ||
    (branch && !settledHistory(branch)) ||
    !changes
  )
    return;
  return String(
    new URLSearchParams({
      messages: String(changes.messages),
      memberships: String(changes.memberships),
      thread_id: feed.threadId,
      after: String(feed.latestSeq),
      ...(branch ? { topic_id: branch.root.id, reply_after: String(branch.latestSeq) } : {}),
    }),
  );
}

// If navigation owns the page while an arrival is being reconciled, its
// response may already be stale. Catch up as soon as the page is available
// without keeping the main sync waiting on a view the user could leave.
/** @param {Chat} chat */
export function catchUpBusyHistory({ state, actions }) {
  for (const view of [state.feed, state.branch]) {
    if (!view?.busy) continue;
    const pending = view.settled;
    void pending?.then(() => {
      if (
        !view.loaded ||
        pending !== view.settled ||
        (view !== state.feed && view !== state.branch)
      )
        return;
      if (state.syncing) state.changeQueued = true;
      else actions.scheduleLive(0);
    });
  }
}

/** @param {Chat} chat @param {string} path
 * @param {{mode: PageMode, valid:()=>boolean, signal?:AbortSignal}} read */
function historyPage(chat, path, { mode, valid, signal }) {
  if (mode !== 'initial') return readTranscript(chat, path, { signal });
  return activeRead((attempt) => readTranscript(chat, path, { signal: attempt }), valid, signal);
}

/** @param {Chat} chat @param {PageMode} [mode] @param {{signal?: AbortSignal,first?: unknown}} [options] */
export async function loadFeed(chat, mode = 'latest', { signal, first } = {}) {
  const { state } = chat;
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
  const latest = feed.settled;
  return loadPages(feed, mode, {
    list: $('#messages'),
    more: $('button#more-messages'),
    pageSize: PAGE_SIZE,
    first,
    valid,
    initial: () => setHistoryStatus('Loading messages…', true),
    request: (query) =>
      historyPage(
        chat,
        thread?.kind === 'direct'
          ? `/threads/${encodeURIComponent(threadId)}?${query}`
          : team
            ? '/team?' + query
            : `/threads/${encodeURIComponent(threadId)}/topics?${query}`,
        { mode, valid, signal },
      ),
    accept: (result) => {
      // A newer page can update membership while this older page is on the way.
      if (mode === 'older' && latest !== feed.settled) return result.topics || result;
      // Only Team and DM history include a current roster. The independent sidebar
      // request can overwrite state.threads with a different snapshot.
      feed.members = result.thread?.members;
      if (result.thread) absorbThread(state, result.thread);
      return result.topics || result;
    },
    finish: (mode, added) => {
      // A concurrent count request didn't include these older roots.
      if (mode === 'older' && latest !== feed.settled && thread?.kind !== 'direct') {
        state.rootStatusDirty = true;
        if (!state.syncing) chat.actions.scheduleLive(0);
      }
      renderHeading(chat);
      if (mode !== 'latest' || added)
        renderFeed(chat, { pin: mode === 'initial', added: mode === 'latest' && added });
    },
  });
}
/** @param {Chat} chat @param {PageMode} [mode] @param {{signal?: AbortSignal,first?: unknown}} [options] */
export async function loadBranch(chat, mode = 'latest', { signal, first } = {}) {
  const { state } = chat;
  const branch = state.branch;
  if (!state.me || !branch) return true;
  const valid = () => branch === state.branch,
    latest = branch.settled,
    closed = isClosed(chat);
  return loadPages(branch, mode, {
    list: $('#topic-messages'),
    more: $('button#more-replies'),
    pageSize: PAGE_SIZE,
    first,
    valid,
    request: (query) =>
      historyPage(chat, `/topics/${encodeURIComponent(branch.root.id)}?${query}`, {
        mode,
        valid,
        signal,
      }),
    accept: (result) => {
      if (result.thread_id !== state.selected || result.root?.id !== branch.root.id)
        throw Object.assign(new Error('This thread is in another conversation.'), { status: 404 });
      // Older history contributes replies without replacing the live root.
      if (mode === 'older' && latest !== branch.settled) return result;
      const root = result.root;
      applyNewerEdit(root, branch.root);
      applyClosure(root, result);
      if ((branch.root.topic_revision ?? -1) > (root.topic_revision ?? -1))
        applyClosure(root, branch.root);
      branch.root = root;
      branch.thread_id = result.thread_id;
      branch.lastSeq = result.last_seq;
      return result;
    },
    finish: (mode, added) => {
      if (mode === 'initial') {
        // Queue the thread mark before rendering can request the unread summary.
        chat.unread.openedTopic(
          branch,
          () => valid() && viewingChat(state) && !$('#topic-panel').hidden,
        );
        if (state.syncing) state.visibleDirty = true;
      }
      if (mode !== 'latest' || added || closed !== isClosed(chat))
        renderBranch(chat, { pin: mode === 'initial', added: mode === 'latest' && added });
    },
  });
}
/** @param {string[]} priority */
function addVisibleTopics(priority) {
  const { top, bottom } = $('#message-scroll').getBoundingClientRect();
  if (bottom <= top) return;
  const rows = $$('.topic-entry', $('#messages'));
  for (let i = firstRowBelow(rows, top); i < rows.length; i++) {
    const row = rows[i];
    if (row.getBoundingClientRect().top >= bottom) break;
    if (row.dataset.message) priority.push(row.dataset.message);
  }
}
/** @param {ChatState} state */
function awaitedRoots(state) {
  return state.awaitingReplies.flatMap((sent) =>
    sent.selection === state.selection && sent.root ? [sent.root] : [],
  );
}
// When the channel won't fit, prioritize the open root, recently sent roots,
// visible rows, then recent and rotating history.
/** @param {ChatState} state @param {Feed} feed */
function statusIds(state, feed) {
  const root = state.branch?.root.id;
  const priority = root ? [root] : [];
  // A deep link can open a root outside the loaded feed. If everything fits,
  // selection needs neither sequence sorting nor a viewport measurement.
  const extra = root && !feed.items.has(root) ? 1 : 0;
  if (feed.items.size + extra <= METADATA_BATCH_SIZE) {
    for (const id of feed.items.keys()) if (id !== root) priority.push(id);
    return priority;
  }
  for (const id of awaitedRoots(state)) if (feed.items.has(id)) priority.push(id);
  addVisibleTopics(priority);
  const newest = [...feed.items.values()].sort((a, b) => b.seq - a.seq).map((row) => row.id);
  return metadataIds(newest, priority, state.pollPage);
}
// Updates the counts and closed marks on the loaded messages, their rows and the open thread.
/** @param {Chat} chat @param {Feed} feed @param {(Partial<Message> & { id: string })[]} items */
function applyRootStatus(chat, feed, items) {
  const { state } = chat,
    closed = isClosed(chat);
  /** @type {Map<string, HTMLElement>} */
  const entries = new Map();
  for (const row of $$('.topic-entry', $('#messages')))
    if (row.dataset.message) entries.set(row.dataset.message, row);
  for (const status of items) {
    const message = feed.items.get(status.id);
    if (message) {
      if (applyClosure(message, status)) Object.assign(message, status);
      const entry = entries.get(status.id);
      if (entry) updateTopicActions(chat, entry, message);
    }
    if (state.branch?.root.id === status.id) {
      state.branch.replyCount = status.reply_count;
      applyClosure(state.branch.root, status);
    }
  }
  if (closed !== isClosed(chat)) renderBranch(chat);
}
// A reply outside the open thread appears only on its root. Start the count
// request with the transcript update even if a previous receipt read is slow.
/** @param {Chat} chat @param {(...keys:string[]) => boolean} changed @param {boolean} externalRead */
export function refreshCounts(chat, changed, externalRead) {
  const { state } = chat;
  if (
    !state.rootStatusDirty &&
    !state.visibleDirty &&
    !externalRead &&
    !changed('messages', 'memberships', 'threads', 'closed_topics')
  )
    return;
  state.rootStatusDirty = false;
  const current = stillOpen(state);
  void refreshRootStatus(chat).catch((error) => {
    if (!current()) return;
    chat.actions.handleError(error);
    state.rootStatusDirty = true;
    if (!state.syncing) chat.actions.scheduleLive(CHANGE_INTERVAL);
  });
}
// A stalled count can hide the only indication of a reply. The message
// cursor already advanced, so an ordinary poll won't request the count again.
// Only give the pending root one replacement, with the full network timeout.
/** @param {Chat} chat @param {string} path @param {() => boolean} current */
async function readCounts({ state, api }, path, current) {
  if (!awaitedRoots(state).length) return api(path);
  return activeRead(
    (signal) => api(path, { signal }),
    () => current() && awaitedRoots(state).length > 0,
  );
}
// A steady stream of changes can start a new count request before every
// previous one finishes. Show replies as soon as we know about them, but
// never roll back a newer count or replace the open thread's own state.
/** @param {ChatState} state @param {Partial<Message> & { id: string }} status */
function advancesCount(state, status) {
  const root = state.feed.items.get(status.id);
  return (
    root &&
    status.id !== state.branch?.root.id &&
    (status.reply_count ?? 0) > (root.reply_count ?? 0) &&
    (status.last_seq ?? 0) > (root.last_seq ?? root.seq)
  );
}
/** @param {ChatState} state */
function channelFeed(state) {
  const { feed } = state;
  if (!viewingChat(state) || !feed.loaded || !feed.items.size) return;
  if (state.threads.get(feed.threadId)?.kind !== 'direct') return feed;
}
// Closing the reply panel leaves the same channel rows on screen. Their
// counts still apply until a different conversation replaces them.
/** @param {Chat} chat */
export async function refreshRootStatus(chat) {
  const { state } = chat;
  const feed = channelFeed(state);
  if (!feed) return true;
  const same = stillOpen(state);
  const ids = statusIds(state, feed);
  // A later status request can finish while this one is still in transit.
  const request = (feed.statusRequest ?? 0) + 1;
  feed.statusRequest = request;
  const current = () => same() && request === feed.statusRequest;
  const path = `/threads/${encodeURIComponent(/** @type {string} A loaded feed has a conversation. */ (feed.threadId))}/topics/status?message_ids=${ids.map(encodeURIComponent).join(',')}`;
  /** @type {{ items: (Partial<Message> & { id: string })[] }} */
  let result;
  try {
    result = await readCounts(chat, path, current);
  } catch (error) {
    if (!current()) return false;
    throw error;
  }
  if (!same()) return false;
  if (!current()) {
    const advances = result.items.filter((item) => advancesCount(state, item));
    if (advances.length) applyRootStatus(chat, feed, advances);
    return false;
  }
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
