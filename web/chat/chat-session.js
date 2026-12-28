// @ts-check
// Who is signed in: booting from the URL (a private link, an invite or the saved session),
// entering the workspace as an identity, signing out, and the errors that end a session. A new
// identity bumps the epoch, which fences every request still running for the previous one.
/** @import { Person } from '../types.js' */
/** @import { Chat } from './chat-state.js' */
import { activeRead } from './active-read.js';
import { forgetIdentityDrafts } from './draft-store.js';
import { unauthorized } from '../shared/api-client.js';
import { exchangeKey, restoreAccount } from '../shared/browser-session.js';
import { wireSignOut } from '../shared/sign-out.js';
import { $, setPageTitle } from '../shared/dom.js';
import { PANE_NAMES, agentRoute, identityState, messageRoute, paused } from './chat-state.js';
import { absorbPeople, avatar } from './chat-people.js';
import { resetPresence } from './chat-presence.js';
import { stopWorking } from './chat-working.js';
import { loadDrafts, saveDrafts } from './chat-drafts.js';
import { setError, setHistoryStatus } from './chat-dom.js';
import { part } from './chat-composer.js';
import { setNavigationOpen, showEntryView } from './chat-navigation.js';
import { setDirectPicker } from './chat-sidebar.js';
import { refresh, requestChanges, stopLive } from './chat-sync.js';
import { blankHeading } from './chat-heading.js';
import { renderQuestions } from '../inbox/owner-questions.js';

/** @param {Chat} chat @param {any} error */
export function handleError(chat, error) {
  // While signing out, any request may find the session ended first; the drafts go either way.
  if (error.status === 401) showSignIn(chat, { discardDrafts: $('button#logout').disabled });
  else setError(error.message);
}
// Switches the page to an identity, or to none. The new epochs fence every request still
// running for the previous one.
/** @param {Chat} chat @param {Person | null} me @param {string | null} [selected] */
function startIdentity(chat, me, selected = null) {
  const { state, receipts, reactions, unread } = chat;
  stopLive(state);
  document.getElementById('first-request')?.remove();
  resetPresence(state);
  stopWorking(state);
  receipts.invalidate({ clear: true });
  reactions.invalidate({ clear: true });
  unread.reset({ identity: true, human: !!me });
  Object.assign(state, identityState(me, selected), {
    epoch: state.epoch + 1,
    selection: state.selection + 1,
    branchSelection: state.branchSelection + 1,
  });
  chat.actions.refreshComposerHints();
  $('#reply-target-name').textContent = '';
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
  $('dialog#search-dialog').close();
  $('dialog#sign-out-dialog').close();
  setDirectPicker(state, false);
  $('select#dm-person').value = '';
  $('input#search-input').value = '';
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
    '#search-results',
    '#dm-list',
    '#custom-channels',
    '#group-list',
    '#agent-list',
    '#archived-list',
  ])
    $(list).replaceChildren();
  for (const prefix of PANE_NAMES) {
    const input = part(prefix, 'message');
    input.value = '';
    delete input.dataset.context;
    const targets = part(prefix, 'targets');
    targets.replaceChildren();
    delete targets.dataset.members;
    delete targets.dataset.context;
  }
  $('#workspace').hidden = true;
  $('#boot-error').hidden = true;
  $('#boot').hidden = false;
  $('#logout').hidden = true;
  setPageTitle('Chat · Relay');
}
// The one sign-in page returns here afterwards.
/** @param {Chat} chat @param {{ discardDrafts: boolean }} options */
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
// The workspace for an identity, with its name and avatar.
/** @param {Chat} chat @param {Person} me */
function showWorkspace(chat, me) {
  const accountName = $('#account-name');
  accountName.textContent = me.name;
  accountName.title = me.name;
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
/** @param {Chat} chat @param {AbortSignal} signal @param {string} [expected] */
async function enter(chat, signal, expected) {
  const { state, api } = chat;
  const before = state.epoch,
    identity = activeRead(
      (attempt) => restoreAccount(api, attempt, expected),
      () => before === state.epoch,
      signal,
    );
  // This cookie-authenticated check contains only counters. The first sync consumes it only
  // for a current human identity. The roster and message bodies still wait for both responses.
  const opening = paused() ? undefined : requestChanges(chat);
  const me = await identity;
  if (before !== state.epoch || signal.aborted) return;
  const pending = state.pending;
  startIdentity(chat, me, pending?.thread || 'thr_team');
  state.taskId = pending?.taskId || null;
  loadDrafts(state);
  absorbPeople(state, [me]);
  showWorkspace(chat, me);
  showEntryView(chat);
  showChatLoading();
  chat.liveUpdates.start(me.id);
  await refresh(chat, true, opening);
}
// hash is the address's, or a same-page link's that a route update has since replaced.
/** @param {Chat} chat @param {string} [hash] */
export async function boot(chat, hash = location.hash) {
  const { state } = chat;
  state.signIn?.abort();
  state.signIn = new AbortController();
  const { signal } = state.signIn;
  const params = new URLSearchParams(hash.slice(1));
  if (['agent-invite', 'invite', 'wake-agent'].some((key) => params.has(key))) {
    location.replace('/manage.html' + hash);
    return;
  }
  state.pending = agentRoute(params) ?? {
    taskId: params.get('task'),
    view: params.get('view'),
    thread: params.get('thread'),
    ...messageRoute(params),
  };
  const key = params.get('access_key') || params.get('key');
  if (key) history.replaceState(null, '', location.pathname + location.search);
  // Even an empty key link rechecks the cookie. Remove the previous view, including
  // hidden reply editors, before a fresh session can start loading.
  if (key || state.me) leave(chat);
  await openSession(chat, key, signal);
}
/** @param {Chat} chat @param {string | null} key @param {AbortSignal} signal */
async function openSession(chat, key, signal) {
  const epoch = chat.state.epoch;
  const current = () => epoch === chat.state.epoch && !signal.aborted;
  try {
    const expected = key ? await exchangeKey(chat.api, key, { signal }) : undefined;
    if (current()) await enter(chat, signal, expected);
  } catch (error) {
    if (!current()) return;
    // The sign-in page already checks whether this instance needs its first owner.
    if (!unauthorized(error)) showBootError(chat, error.message);
  }
}
// Sign out ends the session and forgets this identity's drafts; Retry boots again.
/** @param {Chat} chat */
export function wireLogout(chat) {
  wireSignOut(async () => {
    const { state, api } = chat;
    const epoch = state.epoch,
      signingOut = state.me?.id;
    try {
      await api('/session', { method: 'DELETE' });
      if (signingOut) forgetIdentityDrafts(signingOut);
      if (epoch !== state.epoch) return;
      state.pending = null;
      history.replaceState(null, '', location.pathname + location.search);
      showSignIn(chat, { discardDrafts: true });
    } catch (error) {
      if (epoch === state.epoch) handleError(chat, error);
    }
  });
}
/** @param {Chat} chat */
export function wireRetryBoot(chat) {
  $('#retry-boot').addEventListener('click', () => {
    void boot(chat);
  });
}
