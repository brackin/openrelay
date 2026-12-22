// @ts-check
// Chat page controller (/): makes the page's state and components, binds them into the Chat
// context that every chat-*.js module receives, wires the page's controls and events, and boots.
// The chat's parts live in their own modules: chat-state (state, panes, fences), chat-session
// (sign-in and identity), chat-sync (keeping current), chat-navigation (views, conversations
// and reply threads), chat-jumps (opening a message), chat-history (loading transcripts),
// chat-transcript and chat-messages (rendering them), chat-edits (keeping edited messages
// current), chat-composer and chat-send (writing),
// chat-sidebar, chat-drafts, chat-scroll, chat-presence, chat-people and chat-dom.
/** @import { Chat, ChatActions } from './chat-state.js' */
import { createApiClient, onSignedOut } from './api-client.js';
import { createReadReceipts } from './read-receipts.js';
import { createHumanUnread } from './human-unread.js';
import { createDirectDraftRecovery } from './direct-drafts.js';
import { getChatMotion } from './chat-motion.js';
import { createMessageReactions } from './message-reactions.js';
import { createInbox } from './inbox.js';
import { createInboxBadge } from './inbox-badge.js';
import { createTasks } from './tasks.js';
import { wireSubmitShortcut } from './submit-shortcut.js';
import { createTaskCards } from './task-cards.js';
import { createLiveUpdates } from './live-updates.js';
import { $ } from './dom.js';
import { wireAppViewport } from './pwa.js';
import { PANES, createChatState, stillOpen } from './chat-state.js';
import { avatar, personName } from './chat-people.js';
import { refreshActivity, resetPresence } from './chat-presence.js';
import { draft, hasDraft, saveDrafts } from './chat-drafts.js';
import { setError } from './chat-dom.js';
import {
  chooseReply,
  renderComposer,
  wireAttentionMenus,
  wireComposerInputs,
} from './chat-composer.js';
import { renderBranch, renderFeed } from './chat-transcript.js';
import { applyEdits } from './chat-edits.js';
import { updateTopicActions, wireMessageReveal } from './chat-messages.js';
import { wireChannels } from './chat-channels.js';
import { wireThreadClosing } from './thread-closing.js';
import { wireOwnerQuestions } from './owner-questions.js';
import { renderSidebar, wireMoreThreads, wireNewDirect } from './chat-sidebar.js';
import { refreshRootStatus, wireOlderHistory } from './chat-history.js';
import {
  openNavigation,
  openTopic,
  selectConversation,
  selectView,
  wireNavigation,
} from './chat-navigation.js';
import {
  openMessage,
  openMessageTarget,
  openPending,
  openTaskDiscussion,
  wireMissedMessages,
} from './chat-jumps.js';
import { receivePostedMessage, send } from './chat-send.js';
import {
  liveInterval,
  refresh,
  scheduleLive,
  stopLive,
  wireTranscriptScrolling,
} from './chat-sync.js';
import { boot, handleError, wireLogout, wireRetryBoot } from './chat-session.js';

// The components' callbacks run only after boot, by which time chat below exists.
const state = createChatState();
const api = createApiClient({ includeErrorCode: true });
onSignedOut((error) => handleError(chat, error));
const receipts = createReadReceipts({ api, popover: $('#read-receipts-popover') });
const unread = createHumanUnread({
  api,
  onChange: () => {
    if (state.me) renderSidebar(chat);
  },
  // The browser_reads cursor updates reply counts. A human mark changes neither agent receipts
  // nor reactions, which have independent cursors.
  refreshInbox: () => inbox.refresh(),
});
const motion = getChatMotion();
const reactions = createMessageReactions({
  api,
  avatar: (name, id) => avatar(state, name, id),
  onLayout: () => unread.refresh(),
});
const badge = createInboxBadge({ api, onPush: () => refresh(chat, true) });
wireSubmitShortcut();
const inbox = createInbox({
  container: $('#inbox-panel'),
  api,
  avatar: (name, id) => avatar(state, name, id),
  people: () => state.people.values(),
  onMenu: () => openNavigation(state),
  onCount: (count) => badge.show(count),
  onOpen: (item) =>
    openMessageTarget(chat, item)
      .then(() => {
        const target = state.branch?.items.get(item.id);
        const editor = draft(state, 'topic');
        if (
          target?.mentions?.includes(state.me?.id) &&
          target.notify !== 'all' &&
          !hasDraft(editor)
        )
          chooseReply(chat, target);
        return unread.markSeen(item.id);
      })
      .catch((error) => handleError(chat, error)),
  onRead: async () => {
    state.rootStatusDirty = true;
    await unread.refresh();
    await refreshRootStatus(chat);
  },
});
const tasks = createTasks({
  panel: $('#tasks-panel'),
  api,
  getPeople: () => state.people,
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
const PRESENCE_CHANGE_MS = 5000;
const liveUpdates = createLiveUpdates({
  onChange: () => {
    state.changeQueued = true;
    // A change may mean an agent came online; a burst of changes needs only one presence read.
    if (Date.now() - state.presenceRequestedAt >= PRESENCE_CHANGE_MS) state.presenceRequestedAt = 0;
    return refresh(chat);
  },
  onStatus: () => {
    if (state.me && !state.syncing) scheduleLive(chat, liveInterval(chat));
  },
  onUnauthorized: (error) => handleError(chat, error),
});
const directDrafts = createDirectDraftRecovery({
  container: $('#main-composer'),
  api,
  save: () => saveDrafts(state),
  isSending: () => state.sending.has(PANES.main.key(state)),
  onRestore: () => {
    renderComposer(chat, 'main', { restore: true });
    renderFeed(chat);
  },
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
  directDrafts,
  mentionComposers: new Map(),
  messageSignatures: new WeakMap(),
  actions,
};

// Order matters only between listeners on one target. The mention suggestions attach to each
// composer before its own keys, so Enter and Tab choose a suggestion before Enter sends, and the
// components above registered their document and window listeners before the ones here.
wireAppViewport();
wireComposerInputs(chat);
wireLogout(chat);
wireMissedMessages(chat);
wireNavigation(chat);
wireThreadClosing(chat);
wireOwnerQuestions(chat, { onMenu: () => openNavigation(state) });
wireMoreThreads(chat);
wireOlderHistory(chat);
wireNewDirect(chat);
wireChannels(chat);
$('#retry-refresh').addEventListener('click', () => {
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
  if (route.has('task') || route.get('view') === 'tasks') {
    selectView(chat, 'tasks', { taskId: route.get('task'), hash: false });
    return;
  }
  if (route.get('view') === 'inbox' && state.me?.kind !== 'agent') {
    selectView(chat, 'inbox', { hash: false });
    return;
  }
  if (route.get('view') === 'waiting' && state.me?.kind === 'owner') {
    selectView(chat, 'waiting', { hash: false });
    return;
  }
  const threadId = route.get('thread') || 'thr_team',
    target = { thread: threadId, topic: route.get('topic'), message: route.get('message') };
  // The fence is made after selecting, which moves the selection on.
  const loading = selectConversation(chat, threadId, { hash: false, pending: target }),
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
  resetPresence(state);
  refreshActivity(state, { force: true });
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
  if (document.hidden) stopLive(state);
  else void refresh(chat, true);
});
void boot(chat);
