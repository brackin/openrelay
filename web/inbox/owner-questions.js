// @ts-check
// "Waiting on you": questions agents asked the owner about a discussion, so a decision the owner
// needs does not stay buried in a thread. The owner sees a sidebar entry with a count and a panel
// that lists each question; choosing one opens its thread and Resolve clears it. Everyone who can
// read a thread sees its open question as a banner at the top of the thread panel (in a DM, above
// the conversation), with Resolve for the owner and whoever asked. The list is read from
// /owner-questions when the owner_questions change cursor moves.
/** @import { Chat, ChatState } from '../chat/chat-state.js' */
/** @typedef {import('../chat/chat-state.js').OwnerQuestion} OwnerQuestion */
import { $, button, el, icon, reconcileChildren } from '../shared/dom.js';
import { ago } from '../shared/time.js';
import { avatar } from '../chat/chat-people.js';
import { unauthorized } from '../shared/api-client.js';

const LIMIT = 100;
// A clock: something is waiting.
const WAITING_ICON = 'M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17ZM12 7.5V12l3 2';

/** @param {ChatState} state */
const isOwner = (state) => state.me?.kind === 'owner';
/** @param {ChatState} state */
const ownerName = (state) =>
  [...state.people.values()].find((person) => person.kind === 'owner')?.name || 'the owner';
/** Whether the viewer may resolve the question: the owner, or whoever asked it. @param {ChatState} state @param {OwnerQuestion} item */
const canResolve = (state, item) => isOwner(state) || item.asked_by === state.me?.id;

/** @param {HTMLTimeElement} time @param {string} value */
function paintTime(time, value) {
  time.textContent = ago(value);
  time.dateTime = value;
  time.title = new Date(value).toLocaleString();
}
// Where it was asked: the conversation, or "Direct message" for a DM.
/** @param {OwnerQuestion} item */
const contextLabel = (item) =>
  item.conversation.kind === 'direct' ? 'Direct message' : item.conversation.title;

/** Reads the open questions again. Resolves to false when the read did not land. @param {Chat} chat */
export async function refreshQuestions(chat) {
  const { state, api } = chat,
    questions = state.questions;
  if (!state.me || state.me.kind === 'agent' || !questions.supported) return true;
  const request = ++questions.requests,
    stale = () => state.questions !== questions || request !== questions.requests;
  try {
    const result = await api('/owner-questions?limit=' + LIMIT);
    if (stale()) return false;
    Object.assign(questions, { items: result.items, total: result.total, loaded: true, error: '' });
  } catch (error) {
    if (stale() || unauthorized(error)) return false;
    // An older server has no list: the feature stays out of sight.
    if (error.status === 403 || error.status === 404)
      Object.assign(questions, { supported: false, items: [], total: 0 });
    else questions.error = 'Couldn’t load what is waiting on you.';
  }
  renderQuestions(chat);
  return !questions.error;
}

/** The sidebar entry: the owner's only, with the open count. @param {ChatState} state */
function renderLink(state) {
  const total = state.questions.total;
  $('#waiting-link').hidden = !isOwner(state) || !state.questions.supported;
  $('#waiting-count').hidden = !total;
  $('#waiting-count').textContent = total > 99 ? '99+' : String(total);
}
/** @param {Chat} chat @param {OwnerQuestion} item */
function rowFor(chat, item) {
  const row = el('div', 'waiting-item', undefined, { role: 'listitem' });
  row.dataset.ownerQuestion = item.topic_root_id;
  const open = button('', 'waiting-item-open', () => openQuestion(chat, row));
  open.innerHTML =
    '<span class="waiting-avatar" aria-hidden="true"></span><span class="waiting-copy"><span class="waiting-item-heading"><strong></strong>' +
    '<span class="waiting-context"></span><time></time></span><span class="waiting-question"></span><span class="waiting-excerpt"></span></span>';
  const resolve = button('Resolve', 'waiting-resolve', () => {
    void resolveQuestion(chat, item.topic_root_id);
  });
  row.append(open, resolve);
  return row;
}
/** Shows a question in its row. @param {Chat} chat @param {HTMLElement} row @param {OwnerQuestion} item */
function paintRow({ state }, row, item) {
  const face = /** @type {HTMLElement} */ (row.querySelector('.waiting-avatar')),
    picture = avatar(state, item.asked_by_name, item.asked_by);
  if (!face.firstElementChild?.isEqualNode(picture)) face.replaceChildren(picture);
  /** @type {HTMLElement} */ (row.querySelector('strong')).textContent = item.asked_by_name;
  /** @type {HTMLElement} */ (row.querySelector('.waiting-context')).textContent =
    contextLabel(item);
  paintTime(/** @type {HTMLTimeElement} */ (row.querySelector('time')), item.asked_at);
  /** @type {HTMLElement} */ (row.querySelector('.waiting-question')).textContent = item.question;
  /** @type {HTMLElement} */ (row.querySelector('.waiting-excerpt')).textContent = item.excerpt;
  const resolve = /** @type {HTMLButtonElement} */ (row.querySelector('.waiting-resolve'));
  const busy = state.questions.resolving.has(item.topic_root_id);
  resolve.disabled = busy;
  resolve.textContent = busy ? 'Resolving…' : 'Resolve';
  resolve.setAttribute('aria-label', `Resolve ${item.asked_by_name}’s question`);
  return row;
}
/** The panel's list, empty state and status line. @param {Chat} chat */
function renderPanel(chat) {
  const { state } = chat,
    questions = state.questions,
    panel = $('#waiting-panel');
  if (panel.hidden) return;
  const list = /** @type {HTMLElement} */ (panel.querySelector('.waiting-list')),
    previous = new Map(
      [...list.querySelectorAll(':scope > .waiting-item')].map((row) => [
        /** @type {HTMLElement} */ (row).dataset.ownerQuestion,
        /** @type {HTMLElement} */ (row),
      ]),
    );
  reconcileChildren(
    list,
    questions.items.map((item) =>
      paintRow(chat, previous.get(item.topic_root_id) || rowFor(chat, item), item),
    ),
  );
  const status = questions.error || (questions.loaded ? '' : 'Loading…');
  $('#waiting-status').textContent = status;
  $('#waiting-status').hidden = !status;
  $('#waiting-retry').hidden = !questions.error;
  $('#waiting-empty').hidden = !questions.loaded || questions.items.length > 0;
  $('#waiting-limit').hidden = questions.total <= questions.items.length;
}
/** The banner for one thread or DM: its open question, or none. @param {Chat} chat @param {string} selector @param {OwnerQuestion | undefined} item */
function paintBanner(chat, selector, item) {
  const { state } = chat,
    banner = $(selector);
  banner.hidden = !item;
  if (!item) return;
  banner.dataset.ownerQuestion = item.topic_root_id;
  /** @type {HTMLElement} */ (banner.querySelector('.owner-question-label')).textContent =
    `${item.asked_by_name} asked ${isOwner(state) ? 'you' : ownerName(state)}`;
  /** @type {HTMLElement} */ (banner.querySelector('.owner-question-text')).textContent =
    item.question;
  paintTime(/** @type {HTMLTimeElement} */ (banner.querySelector('time')), item.asked_at);
  const resolve = /** @type {HTMLButtonElement} */ (banner.querySelector('button'));
  const busy = state.questions.resolving.has(item.topic_root_id);
  resolve.hidden = !canResolve(state, item);
  resolve.disabled = busy;
  resolve.textContent = busy ? 'Resolving…' : 'Resolve';
}
/** The open reply thread's banner and, in a DM, the conversation's. @param {Chat} chat */
export function renderQuestionBanners(chat) {
  const { state } = chat,
    items = state.questions.items,
    root = state.branch?.root.id,
    direct = state.threads.get(state.selected)?.kind === 'direct';
  paintBanner(
    chat,
    '#topic-question',
    root ? items.find((item) => item.topic_root_id === root) : undefined,
  );
  paintBanner(
    chat,
    '#conversation-question',
    direct ? items.find((item) => item.thread_id === state.selected) : undefined,
  );
}
/** Everything that shows the questions. @param {Chat} chat */
export function renderQuestions(chat) {
  renderLink(chat.state);
  renderPanel(chat);
  renderQuestionBanners(chat);
}

/** Opens a question's thread, or its message in a DM. @param {Chat} chat @param {HTMLElement} row */
function openQuestion(chat, row) {
  const id = row.dataset.ownerQuestion;
  if (!id) return;
  row.setAttribute('aria-busy', 'true');
  void chat.actions
    .openDiscussion(id)
    .catch((error) => chat.actions.handleError(error))
    .finally(() => row.removeAttribute('aria-busy'));
}
// After its row goes, focus moves to the next question, else the heading.
/** @param {string} rootId */
function nextFocus(rootId) {
  const row = $('#waiting-panel').querySelector(`[data-owner-question="${CSS.escape(rootId)}"]`);
  if (!row?.contains(document.activeElement)) return null;
  const next = /** @type {HTMLElement | null} */ (
    row.nextElementSibling || row.previousElementSibling
  );
  return (
    /** @type {HTMLElement} */ (next?.querySelector('.waiting-item-open') || $('#waiting-title'))
  );
}
/** Resolves a question as the viewer, then shows it gone everywhere. @param {Chat} chat @param {string} rootId */
async function resolveQuestion(chat, rootId) {
  const { state, api } = chat,
    questions = state.questions;
  if (questions.resolving.has(rootId)) return;
  const focus = nextFocus(rootId);
  questions.resolving.add(rootId);
  renderQuestions(chat);
  try {
    await api(`/topics/${encodeURIComponent(rootId)}/owner-question`, { method: 'DELETE' });
    if (state.questions !== questions) return;
    const before = questions.items.length;
    questions.items = questions.items.filter((item) => item.topic_root_id !== rootId);
    questions.total = Math.max(0, questions.total - (before - questions.items.length));
  } catch (error) {
    if (state.questions === questions) chat.actions.handleError(error);
  } finally {
    questions.resolving.delete(rootId);
    if (state.questions === questions) {
      renderQuestions(chat);
      if (focus?.isConnected && !document.activeElement?.closest('.waiting-item'))
        focus.focus({ preventScroll: true });
    }
  }
}

/** Shows the panel and reads the questions again. @param {Chat} chat */
export function showWaiting(chat) {
  const panel = $('#waiting-panel'),
    opening = panel.hidden;
  panel.hidden = false;
  renderPanel(chat);
  if (opening) chat.motion.open(panel);
  void refreshQuestions(chat);
}
// The panel's heading, list and empty state, and the banners' Resolve buttons.
/** @param {Chat} chat @param {{ onMenu: () => void }} options */
export function wireOwnerQuestions(chat, { onMenu }) {
  $('#waiting-panel').innerHTML =
    '<header class="waiting-heading"><button id="waiting-open-nav" class="icon-button mobile-nav" type="button" aria-label="Open conversations" aria-controls="sidebar" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' +
    '<h1 id="waiting-title" tabindex="-1">Waiting on you</h1></header>' +
    '<div class="waiting-scroll"><div class="waiting-feed"><p id="waiting-status" class="waiting-status" role="status" aria-live="polite" hidden></p>' +
    '<button id="waiting-retry" class="waiting-retry" type="button" hidden>Try again</button>' +
    '<div class="waiting-list" role="list" aria-label="Questions waiting on you"></div>' +
    '<div id="waiting-empty" class="waiting-empty" hidden><span class="waiting-empty-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m7 12 3 3 7-7"/></svg></span>' +
    '<h2>Nothing is waiting on you</h2><p>When an agent needs your decision in a thread, it shows here.</p></div>' +
    '<p id="waiting-limit" class="waiting-limit" hidden>Showing the latest 100 questions. Resolve these to see earlier ones.</p></div></div>';
  $('#waiting-open-nav').addEventListener('click', onMenu);
  $('#waiting-retry').addEventListener('click', () => {
    chat.state.questions.error = '';
    renderPanel(chat);
    void refreshQuestions(chat);
  });
  for (const selector of ['#topic-question', '#conversation-question']) {
    const banner = $(selector);
    banner.prepend(icon(WAITING_ICON));
    /** @type {HTMLElement} */ (banner.querySelector('button')).addEventListener('click', () => {
      const id = banner.dataset.ownerQuestion;
      if (id) void resolveQuestion(chat, id);
    });
  }
}
