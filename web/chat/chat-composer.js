// @ts-check
// The two composers, main and topic: showing a pane's draft, who it notifies and the attention
// menu, locking while a send is under way or uncertain, the send button and visibility note, and
// wiring their inputs, mention suggestions and menus. Sending itself is chat-send.js.
/** @import { Draft, Message, Thread } from '../types.js' */
/** @import { Chat, ChatState, PaneName } from './chat-state.js' */
import { hasVisibleText } from '../../scripts/shared/message-text.mjs';
import { MentionComposer } from '../messages/message-mentions.js';
import { $, el, icon, setText } from '../shared/dom.js';
import { paintActivity, paintComposerHint, personAvatar } from './chat-presence.js';
import { PANES, PANE_NAMES, customChannel, TEAM_THREAD_ID } from './chat-state.js';
import {
  canCompose,
  contentPreview,
  personName,
  recipients,
  selectedThread,
  title,
} from './chat-people.js';
import { draft, saveDrafts, switchReplyDraft } from './chat-drafts.js';
import { actionButton, messageRow } from './chat-dom.js';
import { revealUnread } from './chat-scroll.js';

/**
 * A composer's parts and their tags.
 * @typedef {{ composer: HTMLFormElement, message: HTMLTextAreaElement, attention: HTMLDetailsElement,
 *   'attention-label': HTMLElement, targets: HTMLFieldSetElement, send: HTMLButtonElement, 'send-note': HTMLElement,
 *   'send-error': HTMLElement, 'send-result': HTMLElement }} ComposerParts
 * One render of a composer: its pane, draft key, draft and conversation.
 * @typedef {{ prefix: PaneName, key: string, value: Draft, thread: Thread | null | undefined }} ComposerView
 */
// A composer element, such as part('topic', 'send') for #topic-send.
/** @template {keyof ComposerParts} N @param {PaneName} prefix @param {N} name */
export function part(prefix, name) {
  return /** @type {ComposerParts[N]} Both composers' markup gives each part this tag. */ (
    $(`#${prefix}-${name}`)
  );
}
// Resolve the preview from one parent, never the last speaker.
/** @param {ChatState} state @param {Draft} value @param {PaneName} prefix */
function defaultTargets(state, value, prefix) {
  if (prefix !== 'topic') return ['all'];
  const parent = value.anchor ?? state.branch?.root;
  if (!parent) return ['all'];
  if (parent.requires_recipients) return [];
  if (!parent.sender_id || !parent.mentions?.length || parent.notify === 'all') return ['all'];
  return [...new Set([parent.sender_id, ...parent.mentions])].filter((id) => id !== state.me?.id);
}

/** @param {ChatState} state @param {string[]} selected */
function namedLabel(state, selected) {
  return personName(state, selected[0]) + (selected.length > 1 ? ' +' + (selected.length - 1) : '');
}

/** @param {string[]|undefined} previous @param {string[]} selected */
function recipientsChanged(previous, selected) {
  if (!previous) return false;
  return previous.length !== selected.length || previous.some((id) => !selected.includes(id));
}
/** @param {ChatState} state @param {PaneName} prefix @param {Draft} value */
export function attentionChoice(state, prefix, value) {
  const candidates = recipients(state, selectedThread(state, prefix));
  const ids = candidates.map((person) => person.id);
  const automatic = !value.manual && !value.targets.length;
  const targets = automatic ? defaultTargets(state, value, prefix) : value.targets;
  const everyone = targets.includes('all');
  const selected = targets.filter((id) => ids.includes(id));
  const expected = everyone ? ids : selected;
  const stale = recipientsChanged(value.expected, expected);
  const incomplete = everyone
    ? prefix === 'topic' && !ids.length
    : !selected.length || selected.length !== targets.length;
  const needsRecipient = Boolean(stale || incomplete);
  const label = needsRecipient
    ? 'Choose recipients'
    : everyone
      ? 'Everyone'
      : namedLabel(state, selected);
  return { label, selected, everyone, needsRecipient, automatic, expected, candidates };
}
/** Save only the recipient preview, never the parent message body.
 * @param {Message} message @returns {Draft['anchor']} */
function replyAnchor(message) {
  return {
    id: message.id,
    sender_id: message.sender_id,
    ...(message.mentions ? { mentions: message.mentions } : {}),
    ...(message.notify ? { notify: message.notify } : {}),
    ...(message.requires_recipients ? { requires_recipients: true } : {}),
  };
}
/** @param {Chat} chat @param {Message} [message] */
export function chooseReply(chat, message) {
  const { state } = chat,
    key = PANES.topic.key(state);
  if (
    !key ||
    !state.branch ||
    state.branch.root.closed_at ||
    state.sending.has(key) ||
    draft(state, 'topic').attempt
  )
    return;
  if (message && message.topic_root_id !== state.branch.root.id) return;
  switchReplyDraft(state, key, message && replyAnchor(message));
  clearFeedback('topic');
  part('topic', 'attention').open = false;
  saveDrafts(state, key);
  renderComposer(chat, 'topic', { restore: true });
  part('topic', 'message').focus({ preventScroll: true });
}
/**
 * @param {ChatState} state @param {PaneName} prefix
 * @param {{ value: Draft, thread: Thread | null | undefined }} draftView
 */
export function sendable(state, prefix, { value, thread }) {
  return (
    !value.needsReview &&
    hasVisibleText(value.text) &&
    canCompose(state, thread) &&
    PANES[prefix].view(state)?.loaded
  );
}
// Changes who a draft notifies, unless its send is under way.
/** @param {Chat} chat @param {PaneName} prefix @param {((targets: string[]) => string[]) | null} change */
function setTargets(chat, prefix, change) {
  const { state } = chat,
    value = draft(state, prefix);
  if (value.attempt || state.sending.has(PANES[prefix].key(state))) return;
  clearFeedback(prefix);
  const before = attentionChoice(state, prefix, value);
  delete value.failed;
  value.targets = change ? change(before.everyone ? ['all'] : before.selected) : [];
  value.manual = Boolean(change);
  delete value.expected;
  if (prefix === 'topic' && value.text)
    value.expected = attentionChoice(state, prefix, value).expected;
  saveDrafts(state, PANES[prefix].key(state));
  renderComposer(chat, prefix);
}
// The targets after one box changes: Everyone replaces the people chosen, and a person replaces
// Everyone.
/** @param {string[]} chosen @param {string} id @param {boolean} checked */
function chooseTarget(chosen, id, checked) {
  return id === 'all'
    ? checked
      ? ['all']
      : []
    : [...new Set([...chosen.filter((v) => v !== 'all' && v !== id), ...(checked ? [id] : [])])];
}
/** @param {PaneName} prefix */
function clearFeedback(prefix) {
  delete part(prefix, 'send-note').dataset.delivery;
  part(prefix, 'send-error').hidden = true;
  part(prefix, 'send-result').textContent = '';
}
// A composer shows its own draft: on a new key, or when asked to restore it, the text and status
// lines reset to the draft's.
/** @param {ComposerView} view @param {boolean} restore */
function showDraft({ prefix, key, value }, restore) {
  const input = part(prefix, 'message');
  if (restore || input.dataset.context !== key) {
    input.value = value.text;
    input.dataset.context = key;
    clearFeedback(prefix);
    if (value.failed && !value.attempt) {
      const error = part(prefix, 'send-error');
      error.textContent = 'Message not sent. Review your draft and try again.';
      error.hidden = false;
    }
  }
}
// Everyone's mark: a small people glyph on a blue tint, in the avatars' square.
function everyoneMark() {
  const mark = el('span', { class: 'attention-everyone', 'aria-hidden': 'true' });
  mark.append(
    icon(
      'M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20M10 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M20 20v-1.5a3.5 3.5 0 0 0-2.5-3.35M15.5 4.65a3.5 3.5 0 0 1 0 6.7',
    ),
  );
  return mark;
}
// A recipient's second line: how many Everyone reaches, an agent's live activity, or Person.
// It describes the box without joining its name, so "Muse" stays the box's label.
/** @param {ChatState} state @param {string} id @param {number} count */
function targetMeta(state, id, count) {
  const meta = el('span', { class: 'attention-meta', 'aria-hidden': 'true' });
  if (id === 'all') meta.textContent = count === 1 ? '1 member' : `All ${count} members`;
  else if (state.people.get(id)?.kind === 'agent') {
    meta.classList.add('attention-activity');
    meta.dataset.activityId = id;
    paintActivity(state, meta);
  } else meta.textContent = 'Person';
  return meta;
}
// Rebuilds the recipient boxes when the members or the draft key changed. Each row shows who,
// with their avatar and a second line, and a rounded check at its end.
/** @param {Chat} chat @param {ComposerView} view @param {import('../types.js').Person[]} candidates */
function renderTargets(chat, { prefix, key }, candidates) {
  const { state } = chat,
    targets = part(prefix, 'targets'),
    signature = candidates.map((p) => p.id + ':' + p.name).join('|');
  if (targets.dataset.members === signature && targets.dataset.context === key) return;
  targets.replaceChildren(el('legend', '', 'Who should be notified?'));
  for (const [id, label] of [['all', 'Everyone'], ...candidates.map((p) => [p.id, p.name])]) {
    const row = el('div', 'attention-option'),
      check = el('input'),
      meta = targetMeta(state, id, candidates.length);
    check.type = 'checkbox';
    check.value = id;
    check.id = `${prefix}-target-${id}`;
    meta.id = `${prefix}-target-${id}-meta`;
    check.setAttribute('aria-describedby', meta.id);
    check.addEventListener('change', () =>
      setTargets(chat, prefix, (chosen) => chooseTarget(chosen, id, check.checked)),
    );
    // Only the name labels the box; a click anywhere else on the row toggles it too.
    const name = el('label', { class: 'attention-name', for: check.id }, label),
      copy = el('span', 'attention-copy'),
      portrait = id === 'all' ? everyoneMark() : personAvatar(state, id);
    portrait.setAttribute('aria-hidden', 'true');
    copy.append(name, meta);
    row.append(portrait, copy, check);
    row.addEventListener('click', (event) => {
      const target = /** @type {Element} Clicks target elements. */ (event.target);
      if (target !== check && !target.closest('label')) check.click();
    });
    targets.append(row);
  }
  targets.append(
    actionButton(
      {
        text: 'Use default notifications',
        action: 'clear-targets',
        id: prefix,
        className: 'text-button attention-clear',
      },
      () => setTargets(chat, prefix, null),
    ),
  );
  targets.dataset.members = signature;
  targets.dataset.context = key;
}
// Checks the chosen boxes and labels the menu; a DM has no menu.
/** @param {Chat} chat @param {ComposerView} view */
function renderAttention(chat, view) {
  const { prefix, value, thread } = view;
  const attention = attentionChoice(chat.state, prefix, value);
  renderTargets(chat, view, attention.candidates);
  for (const check of part(prefix, 'targets').querySelectorAll('input'))
    check.checked =
      check.value === 'all' ? attention.everyone : attention.selected.includes(check.value);
  $(`#${prefix}-attention-label .attention-label-text`).textContent = 'Notify: ' + attention.label;
  part(prefix, 'attention').hidden = thread?.kind === 'direct';
  return attention;
}
// A composer is locked while its send runs and while an uncertain attempt waits for Retry.
/** @param {Chat} chat @param {ComposerView} view */
function lockComposer(chat, { prefix, key, value }) {
  const menu = part(prefix, 'attention'),
    summary = part(prefix, 'attention-label');
  const busy = chat.state.sending.has(key),
    locked = busy || Boolean(value.attempt);
  part(prefix, 'message').readOnly = locked;
  for (const item of /** @type {NodeListOf<HTMLInputElement | HTMLButtonElement>} The selector names their tags. */ (
    part(prefix, 'targets').querySelectorAll('input,button')
  ))
    item.disabled = locked;
  menu.dataset.locked = String(locked);
  summary.setAttribute('aria-disabled', String(locked));
  if (locked) closeAttentionMenu(chat, menu);
  if (prefix === 'topic') $('#return-to-thread').toggleAttribute('disabled', locked);
  return busy;
}
// Who can read what the composer sends.
/** @param {ChatState} state @param {Thread | null | undefined} thread */
function visibility(state, thread) {
  return thread?.kind === 'direct'
    ? 'Visible to people in this workspace'
    : customChannel(thread?.id)
      ? 'Visible to workspace'
      : thread?.id === TEAM_THREAD_ID
        ? 'Visible to ' + title(state, thread)
        : 'Visible to all participants';
}
/**
 * @param {ChatState} state @param {ComposerView} view
 * @param {{ attention: ReturnType<typeof attentionChoice>, busy: boolean }} status
 */
function renderSendControls(state, { prefix, value, thread }, { attention, busy }) {
  const button = part(prefix, 'send');
  button.disabled =
    busy ||
    !sendable(state, prefix, { value, thread }) ||
    (!value.attempt && attention.needsRecipient);
  // The label is the button's name; the round button shows it only for Retry send.
  const action = busy ? 'busy' : value.attempt ? 'retry' : 'ready';
  button.dataset.state = action;
  $('.send-label', button).textContent = {
    busy: 'Sending…',
    retry: 'Retry send',
    ready: PANES[prefix].action,
  }[action];
  const note = part(prefix, 'send-note');
  note.textContent =
    (!value.text && note.dataset.delivery) ||
    visibility(state, thread) + (attention.needsRecipient ? ' Choose who to notify.' : '');
}
// An uncertain attempt that is not running says so, unless its pending row already does.
/** @param {ComposerView} view @param {boolean} busy */
function renderUnconfirmed({ prefix, value }, busy) {
  if (value.needsReview) {
    const warning = part(prefix, 'send-error');
    warning.hidden = false;
    warning.textContent =
      'This draft may already have been sent. Check the conversation and edit the text before sending.';
    return;
  }
  if (!value.attempt || busy) return;
  if (value.attempt.identityChanged) {
    const warning = part(prefix, 'send-error');
    warning.hidden = false;
    warning.textContent =
      'Your sign-in changed. Check the account and conversation before retrying.';
    return;
  }
  const preview = /** @type {HTMLElement | null} Rows are HTML elements. */ (
    $(PANES[prefix].list).querySelector('[data-send-key]')
  );
  part(prefix, 'send-error').hidden = preview?.dataset.sendKey === value.attempt.key;
  part(prefix, 'send-error').textContent = 'Delivery isn’t confirmed yet. Retry to finish sending.';
}
/** @param {ChatState} state @param {ComposerView} view */
function showReplyTarget(state, view) {
  const { anchor } = view.value;
  // Only quote a parent that is already here. A restored side draft can predate
  // the loaded page. It still names its recipient and keeps the original target.
  const parent = anchor && state.branch?.items.get(anchor.id);
  $('#reply-target').hidden = !anchor;
  $('button#reply-reference').disabled = !parent;
  setText(
    $('#reply-target-name'),
    anchor ? 'Replying to ' + personName(state, anchor.sender_id) : '',
  );
  setText($('#reply-excerpt'), parent ? contentPreview(parent).slice(0, 180) : '');
}
// A presence update need not touch the text, open menu or mention selection.
/** @param {ChatState} state */
export function refreshComposerHints(state) {
  for (const prefix of PANE_NAMES) {
    const key = PANES[prefix].key(state);
    const value = key ? state.drafts.get(key) : undefined;
    const ids = value?.text ? attentionChoice(state, prefix, value).expected : [];
    paintComposerHint(state, prefix, ids);
  }
}
// Shows a pane's draft, recipients and send state. restore puts the draft's text back in the
// input even when the input already shows this draft.
/** @param {Chat} chat @param {PaneName} prefix */
export function renderComposer(chat, prefix, { restore = false } = {}) {
  const { state } = chat,
    key = PANES[prefix].key(state);
  if (!key || !state.me) return;
  /** @type {ComposerView} */
  const view = { prefix, key, value: draft(state, prefix), thread: selectedThread(state, prefix) };
  if (prefix === 'topic') showReplyTarget(state, view);
  showDraft(view, restore);
  const attention = renderAttention(chat, view);
  const busy = lockComposer(chat, view);
  renderSendControls(state, view, { attention, busy });
  paintComposerHint(state, prefix, attention.expected);
  chat.mentionComposers.get(prefix)?.sync();
  renderUnconfirmed(view, busy);
}
/** @param {Chat} chat @param {HTMLDetailsElement} menu */
function closeAttentionMenu(chat, menu) {
  menu.open = false;
  // The native toggle event is queued; cancel presentation in this input event.
  chat.motion.stop($('fieldset', menu));
}
// A composer's mention suggestions, typing, submit and Enter. The mention composer is attached
// first so its Enter and Tab choose a suggestion before Enter sends.
/** @param {Chat} chat @param {PaneName} prefix */
function wireComposer(chat, prefix) {
  const { state } = chat,
    input = part(prefix, 'message');
  const edited = () => {
    if (prefix === 'main') document.getElementById('first-request')?.remove();
    const value = draft(state, prefix);
    if (value.attempt || state.sending.has(PANES[prefix].key(state))) return;
    value.text = input.value;
    if (prefix === 'topic') value.topicThreadId = PANES.topic.thread(state)?.id;
    delete value.needsReview;
    delete value.failed;
    if (!value.text) delete value.expected;
    else if (prefix === 'topic' && !value.expected)
      value.expected = attentionChoice(state, prefix, value).expected;
    clearFeedback(prefix);
    saveDrafts(state, PANES[prefix].key(state));
    renderComposer(chat, prefix);
  };
  chat.mentionComposers.set(
    prefix,
    new MentionComposer({
      input,
      getCandidates: () => {
        const thread = selectedThread(state, prefix);
        return thread?.kind === 'direct' ? [] : recipients(state, thread);
      },
      onSelect: (person) => {
        // MentionComposer dispatches the input event for the inserted text.
        setTargets(chat, prefix, (targets) => [
          ...new Set([...targets.filter((id) => id !== 'all'), person.id]),
        ]);
      },
    }),
  );
  input.addEventListener('input', edited);
  part(prefix, 'composer').addEventListener('submit', (event) => {
    event.preventDefault();
    void chat.actions.send(prefix);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!event.repeat) void chat.actions.send(prefix);
    }
  });
}
/** @param {Chat} chat */
export function wireComposerInputs(chat) {
  $('#reply-reference').addEventListener('click', () => {
    const anchor = draft(chat.state, 'topic').anchor;
    if (anchor) revealUnread(messageRow($('#topic-messages'), anchor.id, '.message'));
  });
  $('#return-to-thread').addEventListener('click', () => chooseReply(chat));
  for (const prefix of PANE_NAMES) wireComposer(chat, prefix);
}
// The attention menus: a locked menu stays shut, one open menu at a time, and a click or focus
// outside, or Escape, closes it.
/** @param {Chat} chat */
export function wireAttentionMenus(chat) {
  const attentionMenus = PANE_NAMES.map((prefix) => part(prefix, 'attention'));
  for (const menu of attentionMenus) {
    $('summary', menu).addEventListener('click', (event) => {
      if (menu.dataset.locked === 'true') event.preventDefault();
      else if (menu.open) {
        event.preventDefault();
        closeAttentionMenu(chat, menu);
      }
    });
    menu.addEventListener('toggle', () => {
      const surface = $('fieldset', menu);
      if (menu.open) {
        for (const other of attentionMenus) if (other !== menu) closeAttentionMenu(chat, other);
        chat.motion.surface(surface);
      } else chat.motion.stop(surface);
    });
  }
  for (const eventName of ['pointerdown', 'focusin'])
    document.addEventListener(eventName, (event) => {
      for (const menu of attentionMenus)
        if (
          menu.open &&
          !menu.contains(/** @type {Node} Document events target nodes. */ (event.target))
        )
          closeAttentionMenu(chat, menu);
    });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const menu = attentionMenus.find((menu) => menu.open);
    if (menu) {
      event.preventDefault();
      closeAttentionMenu(chat, menu);
      $('summary', menu).focus({ preventScroll: true });
    }
  });
}
