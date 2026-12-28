// @ts-check
// The owner sees questions about a discussion under Inbox → Needs you. Choosing a question
// opens its thread. Everyone in the discussion can see the banner. The owner and the asker
// can resolve it. The owner_questions cursor triggers a fresh read of /owner-questions.
/** @import { Chat, ChatState } from '../chat/chat-state.js' */
/** @typedef {import('../chat/chat-state.js').OwnerQuestion} OwnerQuestion */
import { $, $$, button, el, icon, reconcileChildren, returnFocus, setText } from '../shared/dom.js';
import { showBadgeCount } from './inbox-badge.js';
import { ago } from '../shared/time.js';
import { avatar } from '../chat/chat-people.js';
import { unauthorized } from '../shared/api-client.js';

const LIMIT = 100;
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
  if (!state.me) return true;
  const request = ++questions.requests,
    stale = () => state.questions !== questions || request !== questions.requests;
  try {
    const result = await api('/owner-questions?limit=' + LIMIT);
    if (stale()) return false;
    Object.assign(questions, { items: result.items, total: result.total, loaded: true, error: '' });
  } catch (error) {
    if (stale() || unauthorized(error)) return false;
    if (error.status === 403) Object.assign(questions, { items: [], total: 0 });
    questions.error = 'Couldn’t load your questions.';
  }
  renderQuestions(chat);
  return !questions.error;
}

/** @param {Chat} chat @param {OwnerQuestion} item */
function rowFor(chat, item, preview = false) {
  const row = el('div', { class: 'inbox-row waiting-item', role: preview ? 'group' : 'listitem' });
  row.dataset.ownerQuestion = item.topic_root_id;
  const open = button('', 'waiting-item-open', () => openQuestion(chat, row));
  open.innerHTML =
    '<span class="waiting-avatar" aria-hidden="true"></span><span class="waiting-copy"><span class="waiting-item-heading"><strong></strong>' +
    '<span class="waiting-context"></span><time></time></span><span class="waiting-question"></span></span>';
  const resolve = button('Resolve', 'waiting-resolve', () => void resolveQuestion(chat, row));
  if (preview) {
    row.setAttribute('aria-label', 'Open question');
    $('.waiting-question', open).id = 'waiting-preview-question';
    resolve.setAttribute('aria-describedby', 'waiting-preview-question');
    $('.waiting-avatar', open).append(icon(WAITING_ICON));
  } else $('.waiting-copy', open).append(el('span', 'waiting-excerpt'));
  row.append(open, resolve);
  return row;
}
/** Shows a question in its row. @param {Chat} chat @param {HTMLElement} row @param {OwnerQuestion} item */
function paintRow({ state }, row, item) {
  const excerpt = row.querySelector('.waiting-excerpt');
  if (excerpt) {
    const face = $('.waiting-avatar', row),
      picture = avatar(state, item.asked_by_name, item.asked_by);
    if (!face.firstElementChild?.isEqualNode(picture)) face.replaceChildren(picture);
    setText(excerpt, item.excerpt);
  }
  setText($('strong', row), excerpt ? item.asked_by_name : `${item.asked_by_name} asked you`);
  setText($('.waiting-context', row), contextLabel(item));
  setText($('.waiting-question', row), item.question);
  const resolve = paintQuestionControls(state, row, item);
  resolve.setAttribute('aria-label', `Resolve ${item.asked_by_name}’s question`);
  return row;
}
// A replacement on the same thread must not inherit a focused Resolve action.
/** @param {HTMLElement} row @param {OwnerQuestion} item */
function sameQuestion(row, item) {
  return (
    row.dataset.ownerQuestion === item.topic_root_id && $('time', row).dateTime === item.asked_at
  );
}

/** Show the newest open question above both message filters, independent of unread state.
 * @param {Chat} chat @param {OwnerQuestion | undefined} item */
function paintPreview(chat, item) {
  const preview = $('#waiting-preview'),
    hidden = !item;
  if (hidden && preview.hidden) return;
  const row = preview.querySelector('div');
  if (item && row && sameQuestion(row, item)) {
    paintRow(chat, row, item);
    return;
  }
  if (preview.contains(document.activeElement)) $('#waiting-link').focus({ preventScroll: true });
  if (item) preview.replaceChildren(paintRow(chat, rowFor(chat, item, true), item));
  else preview.replaceChildren();
  if (preview.hidden !== hidden) {
    preview.hidden = hidden;
    chat.inbox.renderEmptyCopy();
  }
}
/** The panel's list, empty state and status line. @param {Chat} chat */
function renderPanel(chat) {
  const { state } = chat,
    questions = state.questions,
    panel = $('#waiting-panel');
  if (panel.hidden) return;
  const list = $('.waiting-list', panel),
    previous = new Map(
      [...$$(':scope > .waiting-item', list)].map((row) => [row.dataset.ownerQuestion, row]),
    );
  reconcileChildren(
    list,
    questions.items.map((item) => {
      const row = previous.get(item.topic_root_id);
      if (row && sameQuestion(row, item)) return paintRow(chat, row, item);
      if (row?.contains(document.activeElement)) $('#waiting-link').focus({ preventScroll: true });
      return paintRow(chat, rowFor(chat, item), item);
    }),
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
  if (banner.contains(document.activeElement) && !sameQuestion(banner, item))
    $(selector === '#topic-question' ? '#topic-context' : '#thread-title').focus({
      preventScroll: true,
    });
  banner.dataset.ownerQuestion = item.topic_root_id;
  $('.owner-question-label', banner).textContent =
    `${item.asked_by_name} asked ${isOwner(state) ? 'you' : ownerName(state)}`;
  $('.owner-question-text', banner).textContent = item.question;
  paintQuestionControls(state, banner, item).hidden = !canResolve(state, item);
}
/** @param {ChatState} state @param {HTMLElement} container @param {OwnerQuestion} item */
function paintQuestionControls(state, container, item) {
  paintTime($('time', container), item.asked_at);
  const resolve = $('button.waiting-resolve, button.owner-question-resolve', container);
  const busy = state.questions.resolving.has(item.topic_root_id);
  resolve.disabled = busy;
  resolve.textContent = busy ? 'Resolving…' : 'Resolve';
  return resolve;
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
  const { state, badge } = chat;
  const total = isOwner(state) ? state.questions.total : 0;
  $('#waiting-link').hidden = !isOwner(state);
  showBadgeCount($('#waiting-count'), total);
  badge.showQuestions(total);
  paintPreview(chat, total ? state.questions.items[0] : undefined);
  if (isOwner(state)) renderPanel(chat);
  else $('.waiting-list').replaceChildren();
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
// After its row goes, focus moves to the next question, else the Needs you filter.
/** @param {string} rootId */
function nextFocus(rootId) {
  const row = document.activeElement?.closest('.waiting-item');
  if (row?.getAttribute('data-owner-question') !== rootId) return null;
  const next = row.nextElementSibling || row.previousElementSibling;
  return next ? $('button.waiting-item-open', next) : $('#waiting-link');
}
/** A delayed resolution must respect a switch back to messages. @param {HTMLElement | null} focus */
function restoreFocus(focus) {
  if (focus && !$('#inbox-panel').hidden) returnFocus(focus, $('#waiting-link'));
}
/** The same thread can already have a different question by the time the reply arrives.
 * @param {ChatState['questions']} questions @param {string} rootId @param {string} askedAt */
function removeResolved(questions, rootId, askedAt) {
  const index = questions.items.findIndex(
    (item) => item.topic_root_id === rootId && item.asked_at === askedAt,
  );
  if (index < 0) return;
  // An older list request cannot put the resolved version back.
  questions.requests++;
  questions.items.splice(index, 1);
  questions.total = Math.max(0, questions.total - 1);
}

/** @param {Chat} chat @param {HTMLElement} row */
async function resolveQuestion(chat, row) {
  const { state, api } = chat,
    questions = state.questions;
  const item = questions.items.find((question) => sameQuestion(row, question));
  if (!item || questions.resolving.has(item.topic_root_id)) return;
  const { topic_root_id: rootId, asked_at: askedAt } = item;
  const focus = nextFocus(rootId);
  questions.resolving.add(rootId);
  renderQuestions(chat);
  try {
    const result = await api(`/topics/${encodeURIComponent(rootId)}/owner-question`, {
      method: 'DELETE',
      expected: askedAt,
    });
    if (state.questions !== questions) return;
    if (result.topic_root_id !== rootId || result.owner_question !== null)
      throw new Error('Couldn’t confirm the resolution. Check the latest question.');
    removeResolved(questions, rootId, askedAt);
  } catch (error) {
    if (state.questions === questions) chat.actions.handleError(error);
  } finally {
    questions.resolving.delete(rootId);
    if (state.questions === questions) {
      renderQuestions(chat);
      restoreFocus(focus);
    }
  }
}

/** Shows the panel and reads the questions again. @param {Chat} chat */
export function showWaiting(chat) {
  chat.inbox.setVisible(true, true);
  renderPanel(chat);
  void refreshQuestions(chat);
}
/** @param {Chat} chat */
export function wireOwnerQuestions(chat) {
  $('#waiting-retry').addEventListener('click', () => {
    chat.state.questions.error = '';
    renderPanel(chat);
    void refreshQuestions(chat);
  });
  for (const selector of ['#topic-question', '#conversation-question']) {
    const banner = $(selector);
    banner.prepend(icon(WAITING_ICON));
    $('button', banner).addEventListener('click', () => void resolveQuestion(chat, banner));
  }
}
