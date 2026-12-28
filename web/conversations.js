// @ts-check
// Chat page controller (/): makes the page's state and components, binds them into the Chat
// context that every chat-*.js module receives, wires the page's controls and events, and boots.
// The chat's parts live in their own modules: chat-state (state, panes, fences), chat-session
// (sign-in and identity), chat-sync (keeping current), chat-navigation (views, conversations
// and reply threads), chat-jumps (opening a message), chat-history (loading transcripts),
// chat-transcript and chat-messages (rendering them), chat-edits (keeping edited messages
// current), chat-composer and chat-send (writing),
// chat-sidebar, chat-drafts, chat-scroll, chat-presence, chat-people and chat-dom.
/** @import { Chat, ChatActions, Pending } from './chat/chat-state.js' */
import { createApiClient, onSignedOut } from './shared/api-client.js';
import { createReadReceipts } from './messages/read-receipts.js';
import { activityClock } from './settings/agent-activity.js';
import { HumanUnread } from './inbox/human-unread.js';
import { getChatMotion } from './chat/chat-motion.js';
import { MessageReactions } from './messages/message-reactions.js';
import { Inbox } from './inbox/inbox.js';
import { createInboxBadge } from './inbox/inbox-badge.js';
import { Tasks } from './tasks/tasks.js';
import { wireSubmitShortcut } from './shared/submit-shortcut.js';
import { createTaskCards } from './tasks/task-cards.js';
import { LiveUpdates } from './chat/live-updates.js';
import { $, wireSkipLink } from './shared/dom.js';
import { wireAppViewport } from './shared/pwa.js';
import {
  agentRoute,
  createChatState,
  messageRoute,
  paused,
  stillOpen,
  TEAM_THREAD_ID,
  liveInterval,
} from './chat/chat-state.js';
import { resolveAgentLink } from './chat/chat-agent-links.js';
import { avatar, personName, title } from './chat/chat-people.js';
import { receivingFor, refreshActivity, resetPresence } from './chat/chat-presence.js';
import { draft, hasDraft } from './chat/chat-drafts.js';
import { setError } from './chat/chat-dom.js';
import {
  chooseReply,
  refreshComposerHints,
  wireAttentionMenus,
  wireComposerInputs,
} from './chat/chat-composer.js';
import { renderBranch } from './chat/chat-transcript.js';
import { applyEdits } from './chat/chat-edits.js';
import { updateTopicActions, wireMessageReveal } from './chat/chat-messages.js';
import { wireChannels } from './chat/chat-channels.js';
import { wireSearch } from './chat/chat-search.js';
import { wireThreadClosing } from './chat/thread-closing.js';
import { wireOwnerQuestions } from './inbox/owner-questions.js';
import { renderSidebar, wireMoreThreads, wireNewDirect } from './chat/chat-sidebar.js';
import { refreshRootStatus, wireOlderHistory } from './chat/chat-history.js';
import {
  openNavigation,
  openTopic,
  selectConversation,
  selectView,
  wireNavigation,
} from './chat/chat-navigation.js';
import {
  openMessage,
  openMessageTarget,
  openPending,
  openTaskDiscussion,
  wireMissedMessages,
} from './chat/chat-jumps.js';
import { receivePostedMessage, send } from './chat/chat-send.js';
import { refresh, scheduleLive, stopLive } from './chat/chat-sync.js';
import { wireTranscriptScrolling } from './chat/chat-scroll.js';
import { boot, handleError, wireLogout, wireRetryBoot } from './chat/chat-session.js';

// The components' callbacks run only after boot, by which time chat below exists.
const state = createChatState();
const api = createApiClient({ principal: () => state.me?.id });
onSignedOut((error) => handleError(chat, error));
const receipts = createReadReceipts({
  api,
  popover: $('#read-receipts-popover'),
  showRecipients: (thread) => state.me?.kind === 'owner' && thread === TEAM_THREAD_ID,
  now: () => activityClock(state.presenceObservedAt, state.presenceReceivedAt),
  receivingFor: (id) => receivingFor(state, id),
});
const unread = new HumanUnread({
  api,
  onChange: () => {
    if (state.me) renderSidebar(chat);
  },
  // The browser_reads cursor updates reply counts. A human mark changes neither agent receipts
  // nor reactions, which have independent cursors.
  refreshInbox: () => inbox.refresh(),
  onMarked: (cursor, mark) => {
    // A thread's unread count includes its original post. Refresh the summary
    // after reading that post even when the replies stayed closed.
    if (
      state.branch ||
      'topic_id' in mark ||
      mark.message_ids.some((id) => state.feed.items.get(id)?.reply_count)
    )
      state.rootStatusDirty = true;
    const next = BigInt(cursor);
    if (next > state.ownBrowserReads) state.ownBrowserReads = next;
  },
});
const motion = getChatMotion();
const reactions = new MessageReactions({
  api,
  avatar: (name, id) => avatar(state, name, id),
  onLayout: () => unread.refresh(),
});
// A visible push and the event stream can describe the same commit.
// Compare the cursors for either hint, including one received mid-sync.
// Hidden and offline pages still force reconciliation when they resume.
const PRESENCE_CHANGE_MS = 5000;
function mailboxChanged() {
  if (paused()) return refresh(chat, true);
  state.changeQueued = true;
  if (Date.now() - state.presenceRequestedAt >= PRESENCE_CHANGE_MS) state.presenceRequestedAt = 0;
  return refresh(chat);
}
const badge = createInboxBadge({ api, onPush: mailboxChanged });
wireSubmitShortcut();
// Keep an existing reply draft when following a mention from the Inbox.
/** @param {string} id @param {string} me */
function suggestReply(id, me) {
  const target = state.branch?.items.get(id);
  if (target?.mentions?.includes(me) && target.notify !== 'all' && !hasDraft(draft(state, 'topic')))
    chooseReply(chat, target);
}
const inbox = new Inbox({
  container: $('#inbox-panel'),
  api,
  avatar: (name, id) => avatar(state, name, id),
  onMenu: () => openNavigation(state),
  badge,
  onMessages: () => selectView(chat, 'inbox'),
  onOpen: async (item) => {
    const { epoch, me } = state;
    if (!me) return;
    try {
      const shown = await openMessageTarget(chat, item);
      if (!shown || state.epoch !== epoch) return;
      suggestReply(item.id, me.id);
      await unread.markSeen(item.id);
    } catch (error) {
      if (state.epoch === epoch) handleError(chat, error);
    }
  },
  onRead: async () => {
    state.rootStatusDirty = true;
    await unread.refresh();
    await refreshRootStatus(chat);
  },
});
const tasks = new Tasks({
  panel: $('#tasks-panel'),
  api,
  getPeople: () => state.people,
  receivingFor: (id) => receivingFor(state, id),
  conversationTitle: (thread) => title(state, thread),
  directoryReady: () => Boolean(state.metadataAt),
  getThread: (id) => state.threads.get(id),
  onNavigate: (id) => selectView(chat, 'tasks', { taskId: id }),
  onOpenNavigation: () => openNavigation(state),
  onOpenMessage: (item) =>
    void openTaskDiscussion(chat, item).catch((error) => handleError(chat, error)),
  onPosted: (message) => {
    if (message) receivePostedMessage(chat, message);
  },
  onChange: () => void refresh(chat, true),
});
const taskCards = createTaskCards({
  api,
  onOpen: (id) => selectView(chat, 'tasks', { taskId: id }),
  name: (id) => personName(state, id),
  face: (id) => (id ? avatar(state, personName(state, id), id) : null),
});
const liveUpdates = new LiveUpdates({
  onChange: mailboxChanged,
  onStatus: ({ state: status, healthy }) => {
    // Only sync reads still waiting across a broken stream are obsolete at the next ready.
    const read = state.syncRead;
    if (status === 'unavailable' && read) read.interrupted = true;
    if (healthy && read?.interrupted) read.controller.abort();
    if (state.me && !state.syncing) scheduleLive(chat, liveInterval(chat));
  },
  onUnauthorized: (error) => handleError(chat, error),
});
/** @type {ChatActions} */
const actions = {
  handleError: (error) => handleError(chat, error),
  scheduleLive: (delay) => scheduleLive(chat, delay),
  selectConversation: (id) => selectConversation(chat, id),
  openTopic: (id, options) => openTopic(chat, id, options),
  openMessage: (target) => openMessage(chat, target),
  openDiscussion: (id) => openTaskDiscussion(chat, { id }),
  send: (prefix) => send(chat, prefix),
  refreshComposerHints: () => refreshComposerHints(state),
  refreshThreadState: () => refreshRootStatus(chat),
  renderThreadState: (rootId) => {
    renderBranch(chat);
    const message = state.feed.items.get(rootId),
      entry = document.querySelector(
        `#messages .topic-entry[data-message="${CSS.escape(rootId)}"]`,
      );
    if (message && entry instanceof HTMLElement) updateTopicActions(chat, entry, message);
  },
  applyEdits: (edits) => applyEdits(chat, edits),
};
/** @type {Chat} */
const chat = {
  state,
  api,
  receipts,
  unread,
  motion,
  reactions,
  badge,
  inbox,
  tasks,
  taskCards,
  liveUpdates,
  mentionComposers: new Map(),
  messageSignatures: new WeakMap(),
  actions,
};

// Order matters only between listeners on one target. The mention suggestions attach to each
// composer before its own keys, so Enter and Tab choose a suggestion before Enter sends, and the
// components above registered their document and window listeners before the ones here.
wireAppViewport();
wireSkipLink();
wireComposerInputs(chat);
wireLogout(chat);
wireMissedMessages(chat);
wireNavigation(chat);
wireThreadClosing(chat);
wireOwnerQuestions(chat);
wireMoreThreads(chat);
wireOlderHistory(chat);
wireNewDirect(chat);
wireChannels(chat);
wireSearch(chat);
$('#retry-refresh').addEventListener('click', () => {
  setError();
  void refresh(chat, true);
});
wireRetryBoot(chat);
wireAttentionMenus(chat);
wireTranscriptScrolling(chat);
wireMessageReveal();

// Opens what a changed hash names: a task, the Inbox, what is waiting on the owner, or a
// conversation with the thread or message it names, once that conversation has loaded.
/** @param {URLSearchParams} route */
function followRoute(route) {
  const link = agentRoute(route);
  if (link) {
    if (!state.metadataAt) {
      state.pending = link;
      return;
    }
    const id = resolveAgentLink(chat, link.direct);
    if (id) followConversation(id, link);
    return;
  }
  const taskId = route.get('task');
  if (selectView(chat, taskId === null ? route.get('view') : 'tasks', { taskId, hash: false }))
    return;
  const threadId = route.get('thread') || 'thr_team';
  followConversation(threadId, { thread: threadId, ...messageRoute(route) });
}
/** @param {string} threadId @param {Pending} target */
function followConversation(threadId, target) {
  // The fence is made after selecting, which moves the selection on.
  const loading = selectConversation(chat, threadId, { hash: !!target.direct, pending: target }),
    current = stillOpen(state);
  void (async () => {
    await loading;
    if (current() && state.pending === target && state.feed.loaded) await openPending(chat);
  })().catch((error) => {
    if (current()) handleError(chat, error);
  });
}
window.addEventListener('online', () => {
  void refresh(chat, true);
});
window.addEventListener('offline', () => {
  stopLive(state);
  state.syncRead?.controller.abort();
  resetPresence(state);
  refreshActivity(chat, { force: true });
  if (state.me) setError('You’re offline. Your loaded messages and drafts are still here.');
});
window.addEventListener('focus', () => {
  void refresh(chat);
});
// A sign-in or invite link in a changed hash boots again. The link is read from the event: a
// render that lands first may already have replaced the address with the chat's own route.
window.addEventListener('hashchange', (event) => {
  const linked = new URL(event.newURL).hash,
    link = new URLSearchParams(linked.slice(1));
  if (['agent-invite', 'invite', 'wake-agent', 'access_key', 'key'].some((key) => link.has(key))) {
    void boot(chat, linked);
    return;
  }
  if (state.me) followRoute(new URLSearchParams(location.hash.slice(1)));
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void refresh(chat, true);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // The stream closes on hide. Don't let an old snapshot hold up the
    // foreground refresh, even if its retry timer expired in the background.
    stopLive(state);
    state.syncRead?.controller.abort();
  } else void refresh(chat, true);
});
void boot(chat);
