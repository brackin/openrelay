// @ts-check
// Moving around the workspace: the URL hash, the views (chat, Inbox, Tasks), selecting a
// conversation, opening and closing a reply thread, and the phone navigation drawer. Leaving a
// transcript bumps state.selection and opening or closing a thread bumps state.branchSelection,
// so async work that started before can tell it no longer applies.
/** @import { Branch, Chat, ChatState, FeedPosition, Pending, ViewName } from './chat-state.js' */
import { emptyHistory } from './paged-feed.js';
import { $, el, setPageTitle } from '../shared/dom.js';
import {
  PAGE_SIZE,
  TEAM_THREAD_ID,
  customChannel,
  emptyFeed,
  stillOpen,
  viewingChat,
} from './chat-state.js';
import { absorbThread, selectedThread, threadMetadataPath, title } from './chat-people.js';
import { saveDrafts } from './chat-drafts.js';
import { captureFeedPosition } from './chat-scroll.js';
import {
  actionSelector,
  dayDividers,
  setError,
  setHistoryStatus,
  showLoadFailure,
} from './chat-dom.js';
import { renderComposer } from './chat-composer.js';
import { renderFeed, renderHeading } from './chat-transcript.js';
import { renderSidebar } from './chat-sidebar.js';
import { loadBranch, loadFeed } from './chat-history.js';
import { renderWorking } from './chat-working.js';
import { renderQuestionBanners, showWaiting } from '../inbox/owner-questions.js';

// The workspace shows a conversation, the Inbox, Tasks or what is waiting on the owner. Each view
// has a sidebar link and a button that opens the navigation on a phone.
const PANELS = /** @type {const} */ (['inbox', 'tasks', 'waiting']);
const VIEWS = {
  chat: { link: '#team-link', menu: '#open-nav' },
  inbox: {
    link: '#inbox-link',
    menu: '#inbox-open-nav',
    title: 'Inbox · Relay',
    /** @param {Chat} chat */
    show: (chat) => chat.inbox.setVisible(true),
  },
  tasks: {
    link: '#tasks-link',
    menu: '#tasks-open-nav',
    title: 'Tasks · Relay',
    /** @param {Chat} chat */
    show: (chat) => chat.tasks.show(chat.state.taskId),
  },
  waiting: {
    link: '#waiting-link',
    menu: '#waiting-open-nav',
    title: 'Waiting on you · Relay',
    show: showWaiting,
  },
};
// The hash names the open task or view, else the conversation (Team by default) and thread.
/** @param {ChatState} state */
export function updateHash(state) {
  const params = new URLSearchParams();
  if (viewingChat(state)) {
    if (state.selected && state.selected !== TEAM_THREAD_ID) params.set('thread', state.selected);
    if (state.branch) params.set('topic', state.branch.root.id);
  } else if (state.view === 'tasks' && state.taskId) params.set('task', state.taskId);
  else params.set('view', state.view);
  history.replaceState(
    null,
    '',
    location.pathname + location.search + (params.size ? '#' + params : ''),
  );
}
// After a thread closes with the keyboard: its reply button in the channel, else the title.
/** @param {Chat} chat @param {string | undefined} rootId */
function focusTopicTrigger({ motion }, rootId) {
  const trigger = rootId && $(actionSelector('open-topic', rootId), $('#messages'));
  (trigger || $('#thread-title')).focus({ preventScroll: true });
  if (rootId) motion.open($('#conversation .conversation-heading'));
}
// Closes the reply thread. The channel's place is captured before the panel's width goes, then
// restored in the wider channel.
/** @param {Chat} chat */
export function closeTopic(chat, { hash = true, focus = false } = {}) {
  const { state, motion, receipts, reactions } = chat;
  chat.mentionComposers.get('topic')?.close();
  const rootId = state.branch?.root.id,
    position = captureFeedPosition(state, rootId);
  motion.stop($('#topic-panel'));
  // The panel hides now; a copy of it slides out over where it was.
  if (!$('#topic-panel').hidden) motion.slideOut($('#topic-panel'));
  receipts.invalidate();
  reactions.invalidate();
  state.branchSelection++;
  state.branch = null;
  $('#topic-panel').hidden = true;
  $('#workspace').classList.remove('topic-open');
  $('#jump-replies').hidden = true;
  if (hash) updateHash(state);
  renderFeed(chat, { position });
  if (focus) focusTopicTrigger(chat, rootId);
}
// Hides the panels of the other views.
/** @param {Chat} chat @param {ViewName} view */
function setView({ state, tasks, inbox }, view) {
  state.view = view;
  for (const name of PANELS) $('#workspace').classList.toggle(name + '-open', name === view);
  if (view !== 'tasks') tasks.hide();
  if (view !== 'inbox') inbox.setVisible(false);
  if (view !== 'waiting') $('#waiting-panel').hidden = true;
}
// How many conversations left keep their rows to show at once when opened again.
const KEPT_TRANSCRIPTS = 8;
// Older pages are prepended on screen. Walk back from the end, counting only saved messages,
// so neither a divider nor a pending send takes a place in the preview.
/** @param {ChatState} state */
function previewRows({ feed }) {
  const list = $('#messages'),
    entries = [];
  for (
    let row = list.lastElementChild;
    row && entries.length < PAGE_SIZE;
    row = row.previousElementSibling
  ) {
    if (
      !row.matches('.topic-entry[data-message]:not([data-send-key])') ||
      row.querySelector('[data-send-key]')
    )
      continue;
    const message = feed.items.get(row.getAttribute('data-message') || '');
    if (message) entries.push({ row, message });
  }
  // The page can start halfway through a day and a sender's run. Give it the same
  // dividers, author and time as the incoming first page.
  const dividerFor = dayDividers(list);
  return entries.reverse().flatMap(({ row, message }, index) => {
    if (index === 0) {
      row.classList.remove('is-continuation');
      row.querySelector('.message')?.classList.remove('is-continuation', 'is-same-minute');
    }
    const divider = dividerFor(message);
    return divider ? [divider, row] : [row];
  });
}
// Keep just the latest page without unread marks until the conversation loads again.
/** @param {ChatState} state */
function keepTranscript(state) {
  const id = state.feed.threadId;
  if (!id || !state.feed.loaded) return;
  const rows = previewRows(state);
  if (!rows.length) return;
  for (const row of rows) {
    for (const element of [row, ...row.querySelectorAll('.message')])
      element.classList.remove(
        'is-new',
        'is-unread-boundary',
        'starts-unread',
        'is-revealed',
        'is-open',
      );
    for (const label of row.querySelectorAll('.new-message-label')) label.remove();
  }
  state.transcripts.delete(id);
  state.transcripts.set(id, rows);
  for (const old of state.transcripts.keys()) {
    if (state.transcripts.size <= KEPT_TRANSCRIPTS) break;
    state.transcripts.delete(old);
  }
}
// Leaves the open transcript for a view or another conversation. Drafts are saved, and the
// transcript's observers, composers and pending navigation stop. Moving between tasks keeps
// the reply thread.
/**
 * @param {Chat} chat @param {ViewName} view
 * @param {{ selected?: string | null, pending?: Pending | null }} [next]
 */
function leaveTranscript(chat, view, { selected = chat.state.selected, pending = null } = {}) {
  const { state, unread } = chat;
  const changed = state.view !== view;
  saveDrafts(state);
  keepTranscript(state);
  // Other views hide chat without rendering a new feed. Release the old rows there too.
  $('#messages').replaceChildren();
  setView(chat, view);
  state.selection++;
  state.pending = pending;
  state.selected = selected;
  state.feed = emptyFeed(selected);
  unread.reset();
  for (const composer of chat.mentionComposers.values()) composer.close();
  if (changed || view !== 'tasks') closeTopic(chat, { hash: false });
  closeNavigation(view);
}
// The conversation while it loads, with its heading if it is known: the rows it showed when it
// was last open, inert and at their end, else placeholders after a moment. It fades in.
/** @param {Chat} chat @param {string} id */
function showConversationLoading(chat, id) {
  const cached = chat.state.transcripts.get(id) || [],
    list = $('#messages'),
    scroll = $('#message-scroll');
  list.replaceChildren(...cached);
  // The last conversation's working line goes with it; this one's shows once it has loaded.
  renderWorking(chat);
  list.inert = cached.length > 0;
  scroll.classList.toggle('is-cached', cached.length > 0);
  $('#message-empty').hidden = true;
  $('#jump-latest').hidden = true;
  setHistoryStatus('Loading messages…', true);
  renderHeading(chat, { loading: true });
  renderSidebar(chat);
  // Restoring a draft or a retry notice can change how much room the preview has.
  if (cached.length) scroll.scrollTop = scroll.scrollHeight;
  chat.motion.swap(list);
}
// A conversation's metadata (its kind, title and members), when its first page will not carry
// it: a DM's page does, and so does the Team channel's once known.
/** @param {Chat} chat @param {string} id */
function loadMetadata({ state, api }, id) {
  const known = state.threads.get(id);
  if (known && (known.kind === 'direct' || id === TEAM_THREAD_ID)) return null;
  return api(threadMetadataPath(id));
}
// A tap on the current chat in the phone list should only close the list. Pending jumps
// (including search and unread results) must still navigate to the requested message.
/** @param {ChatState} state @param {string} id @param {Pending | null} pending */
function returningFromDrawer(state, id, pending) {
  return (
    !pending &&
    viewingChat(state) &&
    state.selected === id &&
    state.feed.loaded &&
    !state.branch &&
    $('#workspace').classList.contains('nav-open')
  );
}
// Opens a conversation and its latest page. Its kind picks the page's address, so an unknown
// conversation's metadata comes first; a known group's loads beside the page. A failed load says
// so in the transcript and leaves Retry to the sync.
/** @param {Chat} chat @param {string} id @param {{ hash?: boolean, pending?: Pending | null }} [options] */
export async function selectConversation(chat, id, { hash = true, pending = null } = {}) {
  const { state } = chat;
  if (returningFromDrawer(state, id, pending)) return closeNavigation(state.view);
  leaveTranscript(chat, 'chat', { selected: id, pending });
  const current = stillOpen(state);
  showConversationLoading(chat, id);
  if (hash) updateHash(state);
  try {
    let metadata = loadMetadata(chat, id);
    const absorb = (/** @type {any} */ context) => {
      if (!context || !current()) return;
      absorbThread(state, context.thread, id);
      renderHeading(chat);
    };
    if (!state.threads.has(id)) {
      absorb(await metadata);
      metadata = null;
    }
    if (!current()) return;
    renderHeading(chat);
    const [, context] = await Promise.all([loadFeed(chat, 'initial'), metadata]);
    absorb(context);
  } catch (error) {
    if (current()) conversationFailed(chat, id, error);
  }
}
/** @param {Chat} chat @param {string} id @param {any} error */
function conversationFailed(chat, id, error) {
  if (error.status === 404) forgetConversation(chat, id);
  else showLoadFailure();
  chat.actions.handleError(error);
}
// Refresh a renamed channel's empty-state label along with its header.
/** @param {Chat} chat */
export function renderCurrentChannel(chat) {
  const { state } = chat;
  renderHeading(chat);
  if (customChannel(state.selected) && state.feed.loaded && !state.feed.items.size)
    renderFeed(chat);
}
// The directory includes channel names even outside the latest page of activity.
/** @param {Chat} chat @param {import('../types.js').Thread[]} channels */
export function reconcileChannels(chat, channels = []) {
  const { state } = chat,
    previous = state.customChannels;
  state.customChannels = new Map(channels.map((thread) => [thread.id, thread]));
  const known = new Set(previous.keys());
  if (state.selected && customChannel(state.selected)) known.add(state.selected);
  for (const id of known) if (!state.customChannels.has(id)) forgetConversation(chat, id);
}
// A deleted channel, or a link to a conversation that isn't there, falls back to Team.
/** @param {Chat} chat @param {string} id */
export function forgetConversation(chat, id) {
  const { state } = chat;
  state.customChannels.delete(id);
  state.threads.delete(id);
  state.drafts.delete('thread:' + id);
  if (state.selected === id) {
    const dialog = $('dialog#channel-dialog');
    if (dialog.dataset.channel === id) dialog.close();
    // Include parked drafts for individual messages in these topics.
    for (const key of state.drafts.keys()) {
      const [kind, root] = key.split(':');
      if (kind === 'topic' && (state.feed.items.has(root) || state.branch?.root.id === root))
        state.drafts.delete(key);
    }
    if (viewingChat(state)) void chat.actions.selectConversation(TEAM_THREAD_ID);
    else {
      state.selected = TEAM_THREAD_ID;
      state.feed = emptyFeed(state.selected);
      state.pending = null;
    }
  }
  state.transcripts.delete(id);
  saveDrafts(state);
  renderSidebar(chat);
}
/** @param {boolean} open */
export function setNavigationOpen(open) {
  $('#workspace').classList.toggle('nav-open', open);
  for (const view of Object.values(VIEWS))
    $(view.menu)?.setAttribute('aria-expanded', String(open));
}
// Closing the phone drawer hides the control that had focus, so its menu button takes it.
/** @param {ViewName} view */
function closeNavigation(view) {
  if (!$('#workspace').classList.contains('nav-open')) return;
  setNavigationOpen(false);
  $(VIEWS[view].menu).focus({ preventScroll: true });
}
/** @param {ChatState} state */
export function openNavigation(state) {
  const view = VIEWS[state.view];
  const name = viewingChat(state)
    ? $('#thread-title').textContent
    : $(view.link + ' span').textContent;
  $('#close-nav span').textContent = 'Back to ' + (name || 'chat');
  setNavigationOpen(true);
  // A long list may have been scrolled elsewhere. Reveal the active conversation or view.
  const current = $('#sidebar .selected:not(:disabled)');
  (current?.offsetHeight ? current : $('#close-nav')).focus();
}
// Resolve links and sidebar clicks against the same permissions. A deep link can name
// any string, including a property inherited from Object.
/** @param {ChatState} state @param {string | null | undefined} view @returns {view is typeof PANELS[number]} */
function canShow({ me }, view) {
  if (!me) return false;
  return view === 'tasks' || view === 'inbox' || (view === 'waiting' && me.kind === 'owner');
}
// A new session has no transcript to leave. Keep a pending chat link until its messages load.
/** @param {Chat} chat */
export function showEntryView(chat) {
  const { state } = chat;
  const view = state.taskId ? 'tasks' : state.pending?.view;
  if (!canShow(state, view)) return setView(chat, 'chat');
  setView(chat, view);
  VIEWS[view].show(chat);
  if (view !== 'inbox') setPageTitle(VIEWS[view].title);
  state.pending = null;
  updateHash(state);
}
/**
 * @param {Chat} chat @param {string | null} view
 * @param {{ taskId?: string | null, hash?: boolean, focus?: boolean }} [options]
 */
export function selectView(chat, view, { taskId = null, hash = true, focus = false } = {}) {
  const { state } = chat;
  if (!canShow(state, view)) return false;
  state.taskId = taskId || null;
  leaveTranscript(chat, view);
  VIEWS[view].show(chat);
  renderSidebar(chat);
  setPageTitle(VIEWS[view].title);
  if (hash) updateHash(state);
  if (focus) $(`#${view}-panel h1`)?.focus({ preventScroll: true });
  return true;
}
function focusTopicHeading() {
  const heading = $('#topic-panel h2');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}
// The thread that is already open: focused when asked, and loaded if its first load failed.
/** @param {Chat} chat @param {boolean} focus */
async function reopenTopic(chat, focus) {
  if (focus) focusTopicHeading();
  if (!(/** @type {Branch} The open thread. */ (chat.state.branch).loaded))
    await loadOpenedTopic(chat, focus);
}
// The first page of the thread just opened. A link can name a thread that isn't in this
// conversation; its panel closes again, since every later sync would fail on it.
/** @param {Chat} chat @param {boolean} focus */
async function loadOpenedTopic(chat, focus) {
  try {
    await loadBranch(chat, 'initial');
  } catch (error) {
    if (error.status === 404) {
      closeTopic(chat, { focus });
      setError('This thread couldn’t be found in this conversation.');
      return;
    }
    chat.actions.handleError(error);
    $('#topic-history-status').textContent = 'Replies couldn’t be loaded. Use Retry to try again.';
  }
}
// A new reply thread replaces the open one. Its root is the channel's copy until it loads.
/** @param {Chat} chat @param {string} id @param {FeedPosition | undefined} position */
function startBranch({ state, receipts, reactions }, id, position) {
  receipts.invalidate();
  reactions.invalidate();
  state.branchSelection++;
  state.rootStatusDirty = true;
  state.branch = {
    ...emptyHistory(),
    channelPosition: position,
    root: state.feed.items.get(id) || { id, content: '', sender_id: '', seq: 0 },
    thread_id: state.selected,
  };
}
// The thread panel while its first page loads. Opening it slides it in from the right; another
// thread replacing the open one fades in.
/** @param {Chat} chat @param {boolean} focus */
function showTopicLoading(chat, focus) {
  const opening = $('#topic-panel').hidden;
  $('#topic-panel').hidden = false;
  $('#workspace').classList.add('topic-open');
  setNavigationOpen(false);
  if (focus) focusTopicHeading();
  if (opening) chat.motion.slideIn($('#topic-panel'));
  else chat.motion.open($('#topic-panel'));
  $('#topic-context-name').textContent = '';
  $('#topic-context-text').textContent = 'Loading original message…';
  $('button#topic-context').disabled = true;
  $('#topic-back-label').textContent =
    'Back to ' + title(chat.state, selectedThread(chat.state, 'topic'));
  $('#topic-root').replaceChildren(el('p', 'history-status', 'Loading replies…'));
  $('#topic-messages').replaceChildren();
  $('#topic-scroll').classList.remove('starts-unread');
  $('#topic-history-status').textContent = '';
  $('#jump-replies').hidden = true;
  renderComposer(chat, 'topic');
  renderQuestionBanners(chat);
}
// Opens a channel message's reply thread beside the channel. In a DM, where messages have no
// threads, it shows the message instead. state.branch is set before the first await, so a caller
// can read the thread it opened.
/** @param {Chat} chat @param {string} id */
export async function openTopic(chat, id, { hash = true, focus = false } = {}) {
  const { state } = chat;
  state.pending = null;
  if (state.threads.get(state.selected)?.kind === 'direct')
    return chat.actions.openMessage({
      id,
      thread: state.selected,
      known: state.feed.items.get(id),
    });
  if (state.branch?.root.id === id) return reopenTopic(chat, focus);
  const position = captureFeedPosition(state, id);
  startBranch(chat, id, position);
  showTopicLoading(chat, focus);
  // The branch render requests the channel and reply metadata in one batch.
  renderFeed(chat, { position, deferMetadata: true });
  if (hash) updateHash(state);
  await loadOpenedTopic(chat, focus);
}
// Shared channel and view links, the phone drawer, and the thread panel's back and context
// buttons.
/** @param {Chat} chat */
export function wireNavigation(chat) {
  $('#team-link').addEventListener('click', () => void selectConversation(chat, TEAM_THREAD_ID));
  for (const view of PANELS)
    $(VIEWS[view].link).addEventListener('click', (event) =>
      selectView(chat, view, { focus: event.detail === 0 }),
    );
  // A drawer that became a permanent sidebar must not reopen over chat on the next fold.
  const close = $('#close-nav');
  window.addEventListener('resize', () => {
    if ($('#workspace').classList.contains('nav-open') && !close.getClientRects().length)
      setNavigationOpen(false);
  });
  $('#open-nav').addEventListener('click', () => openNavigation(chat.state));
  close.addEventListener('click', () => closeNavigation(chat.state.view));
  $('#sidebar').addEventListener('keydown', (event) => {
    // Let the new-DM picker or an input method take the first Escape.
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing)
      closeNavigation(chat.state.view);
  });
  $('#close-topic').addEventListener('click', () => closeTopic(chat, { focus: true }));
  $('#topic-context').addEventListener('click', () => {
    $('#topic-scroll').scrollTop = 0;
  });
}
