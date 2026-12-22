// @ts-check
// Who is signed in: booting from the URL (a private link, an invite or the saved session),
// entering the workspace as an identity, signing out, and the errors that end a session. A new
// identity bumps the epoch, which fences every request still running for the previous one.
/** @import { Person } from './types.js' */
/** @import { Chat, Pending, ViewName } from './chat-state.js' */
import { forgetIdentityDrafts } from './draft-store.js';
import { unauthorized } from './api-client.js';
import { $ } from './dom.js';
import { PANE_NAMES, identityState, paused } from './chat-state.js';
import { absorbPeople, avatar } from './chat-people.js';
import { resetPresence } from './chat-presence.js';
import { stopWorking } from './chat-working.js';
import { loadDrafts, saveDrafts } from './chat-drafts.js';
import { setError, setHistoryStatus } from './chat-dom.js';
import { part } from './chat-composer.js';
import { setNavigationOpen, setView, updateHash } from './chat-navigation.js';
import { refresh, requestChanges, stopLive } from './chat-sync.js';
import { blankHeading } from './chat-transcript.js';
import { renderQuestions, showWaiting } from './owner-questions.js';

/** @param {Chat} chat @param {any} error */
export function handleError(chat, error) {
  if (error.status === 401) showSignIn(chat);
  else setError(error.message);
}
// Switches the page to an identity, or to none. The new epochs fence every request still
// running for the previous one.
/** @param {Chat} chat @param {Person | null} me @param {string | null} [selected] */
function startIdentity(chat, me, selected = null) {
  const { state, receipts, reactions, unread } = chat;
  stopLive(state);
  resetPresence(state);
  stopWorking(state);
  receipts.invalidate({ clear: true });
  reactions.invalidate({ clear: true });
  unread.reset({ identity: true, human: !!me && me.kind !== 'agent' });
  Object.assign(state, identityState(me, selected), {
    epoch: state.epoch + 1,
    selection: state.selection + 1,
    branchSelection: state.branchSelection + 1,
  });
  for (const component of [chat.badge, chat.inbox, chat.tasks, chat.taskCards])
    component.setIdentity(me);
  renderQuestions(chat);
}
// Clears this identity's page state and shows the loader until the caller decides what comes next.
/** @param {Chat} chat */
function leave(chat, { discardDrafts = false } = {}) {
  const { state } = chat;
  for (const composer of chat.mentionComposers.values()) composer.close();
  $('dialog#channel-dialog').close();
  chat.motion.reset();
  chat.liveUpdates.stop();
  chat.inbox.setVisible(false);
  if (discardDrafts && state.me) forgetIdentityDrafts(state.me.id);
  else saveDrafts(state);
  startIdentity(chat, null);
  for (const list of [
    '#messages',
    '#topic-root',
    '#topic-messages',
    '#dm-list',
    '#custom-channels',
    '#group-list',
    '#agent-list',
  ])
    $(list).replaceChildren();
  for (const prefix of PANE_NAMES) {
    const input = part(prefix, 'message');
    input.value = '';
    delete input.dataset.context;
    part(prefix, 'targets').replaceChildren();
    part(prefix, 'targets').dataset.members = '';
  }
  $('#workspace').hidden = true;
  $('#boot-error').hidden = true;
  $('#boot').hidden = false;
  $('#logout').hidden = true;
  document.title = 'Chat · Relay';
}
// The one sign-in page returns here afterwards.
/** @param {Chat} chat @param {{ discardDrafts?: boolean }} [options] */
function showSignIn(chat, options) {
  leave(chat, options);
  location.replace(
    '/manage.html#return=' +
      encodeURIComponent(location.pathname + location.search + location.hash),
  );
}
/** @param {Chat} chat @param {string} message */
function showBootError(chat, message) {
  leave(chat);
  $('#boot').hidden = true;
  $('#boot-error').hidden = false;
  $('#boot-error-text').textContent = message;
}
// The view a link asked for: Tasks, the Inbox for people, what is waiting on the owner, else the
// chat.
/** @param {Person} me @param {Pending | null} pending @returns {ViewName} */
function entryView(me, pending) {
  if (pending?.taskId) return 'tasks';
  const allowed = { tasks: true, inbox: me.kind !== 'agent', waiting: me.kind === 'owner' };
  const view = /** @type {keyof typeof allowed} */ (pending?.view);
  return Object.hasOwn(allowed, view ?? '') && allowed[view] ? view : 'chat';
}
// The workspace for an identity, with its name and avatar.
/** @param {Chat} chat @param {Person} me */
function showWorkspace(chat, me) {
  $('#account-name').textContent = me.name;
  const accountAvatar = avatar(chat.state, me.name, me.id);
  accountAvatar.id = 'account-avatar';
  accountAvatar.classList.add('small');
  $('#account-avatar').replaceWith(accountAvatar);
  $('#boot-error').hidden = true;
  $('#workspace').hidden = false;
  $('#boot').hidden = true;
  $('#logout').hidden = false;
  $('#workspace').classList.remove('topic-open', 'nav-open');
}
// Shows the entry view. Only the chat keeps a pending link, to open once it has loaded.
/** @param {Chat} chat @param {ViewName} view */
function showEntryView(chat, view) {
  const { state } = chat;
  setView(chat, view);
  if (view === 'inbox') chat.inbox.setVisible(true);
  if (view === 'waiting') {
    showWaiting(chat);
    document.title = 'Waiting on you · Relay';
  }
  if (view === 'tasks') {
    chat.tasks.show(state.taskId);
    document.title = 'Tasks · Relay';
  }
  if (view !== 'chat') {
    state.pending = null;
    updateHash(state);
  }
}
// The chat's empty, loading state until the first sync.
function showChatLoading() {
  setNavigationOpen(false);
  $('#topic-panel').hidden = true;
  blankHeading();
  $('#messages').replaceChildren();
  setHistoryStatus('Loading messages…', true);
  $('#message-empty').hidden = true;
  $('#first-agent').hidden = true;
  setError();
}
// Enters the workspace as the signed-in identity, in the view and conversation a link named,
// then syncs.
/** @param {Chat} chat */
async function enter(chat) {
  const { state, api } = chat;
  const before = state.epoch,
    identity = api('/me');
  // This cookie-authenticated check contains only counters. The first sync consumes it only
  // for a current human identity. The roster and message bodies still wait for both responses.
  const opening = paused() ? undefined : requestChanges(chat);
  const { principal: me } = await identity;
  if (before !== state.epoch) return;
  const pending = state.pending,
    view = entryView(me, pending);
  startIdentity(chat, me, pending?.thread || 'thr_team');
  state.taskId = pending?.taskId || null;
  loadDrafts(state);
  absorbPeople(state, [me]);
  showWorkspace(chat, me);
  showEntryView(chat, view);
  showChatLoading();
  if (me.kind !== 'agent') chat.liveUpdates.start(me.id);
  await refresh(chat, true, opening);
}
/** @param {Chat} chat @param {string} key */
async function signIn(chat, key) {
  const { state, api } = chat;
  // Fence old identity requests before exchanging a same-page private link.
  leave(chat);
  const epoch = state.epoch;
  try {
    await api('/session', { method: 'POST', data: { access_key: key } });
    if (epoch !== state.epoch) return;
    await enter(chat);
  } catch (error) {
    if (epoch === state.epoch && !unauthorized(error)) showBootError(chat, error.message);
  }
}
// hash is the address's, or a same-page link's that a route update has since replaced.
/** @param {Chat} chat @param {string} [hash] */
export async function boot(chat, hash = location.hash) {
  const { state } = chat;
  const params = new URLSearchParams(hash.slice(1));
  if (['agent-invite', 'invite', 'wake-agent'].some((key) => params.has(key))) {
    location.replace('/manage.html' + hash);
    return;
  }
  state.pending = {
    taskId: params.get('task'),
    view: params.get('view'),
    thread: params.get('thread'),
    topic: params.get('topic'),
    message: params.get('message'),
    replyFrom: params.get('replyFrom'),
  };
  const key = params.get('access_key') || params.get('key');
  if (key) {
    history.replaceState(null, '', location.pathname + location.search);
    await signIn(chat, key);
    return;
  }
  const epoch = state.epoch;
  try {
    await enter(chat);
  } catch (error) {
    if (epoch !== state.epoch) return;
    // The sign-in page already checks whether this instance needs its first owner.
    if (!unauthorized(error)) showBootError(chat, error.message);
  }
}
// Sign out ends the session and forgets this identity's drafts; Retry boots again.
/** @param {Chat} chat */
export function wireLogout(chat) {
  $('#logout').addEventListener('click', async () => {
    const { state, api } = chat;
    $('button#logout').disabled = true;
    const epoch = state.epoch;
    try {
      await api('/session', { method: 'DELETE' });
      if (epoch !== state.epoch) return;
      state.pending = null;
      history.replaceState(null, '', location.pathname + location.search);
      showSignIn(chat, { discardDrafts: true });
    } catch (error) {
      if (epoch === state.epoch) handleError(chat, error);
    } finally {
      $('button#logout').disabled = false;
    }
  });
}
/** @param {Chat} chat */
export function wireRetryBoot(chat) {
  $('#retry-boot').addEventListener('click', () => {
    void boot(chat);
  });
}
