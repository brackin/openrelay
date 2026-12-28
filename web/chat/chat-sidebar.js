// @ts-check
// The sidebar: view and channel links, unread totals, the conversation list in DMs, group chats
// and conversations between agents with its paged loading, and starting a DM with an agent.
/** @import { Person, Thread } from '../types.js' */
/** @import { UnreadConversation } from '../inbox/human-unread.js' */
/** @import { Chat, ChatState } from './chat-state.js' */
import { renderFirstAgent, wireFirstAgent } from '../settings/first-agent.js';
import { unauthorized } from '../shared/api-client.js';
import { showBadgeCount } from '../inbox/inbox-badge.js';
import { $$, $, el, reconcileChildren } from '../shared/dom.js';
import {
  CHANGE_INTERVAL,
  PAGE_SIZE,
  TEAM_THREAD_ID,
  customChannel,
  isChannel,
  stillOpen,
  viewingChat,
} from './chat-state.js';
import { offerTaskFollowUp } from './chat-first-request.js';
import { absorbThread, avatar, isMember, otherMembers, plural, title } from './chat-people.js';
import { editThreadPreview, paintThreadPreview } from './chat-sidebar-preview.js';
import { paintActivity, personAvatar } from './chat-presence.js';
import { conversationDraftLabels } from './chat-drafts.js';
import {
  actionButton,
  focusMark,
  restoreFocus,
  markCurrent,
  setDraftLabel,
  setUnreadDot,
} from './chat-dom.js';

/** @typedef {Map<string, UnreadConversation>} UnreadSummary */
/** @typedef {{ summary: UnreadSummary, drafts: Map<string, string>, arriving: boolean }} RowStatus */

// The conversations each list showed with and without an unread dot, so a dot that appears
// while the page is in use can fade in.
/** @returns {Map<string, boolean>} */
function shownDots() {
  return new Map(
    [
      ...$$(
        '#dm-list > .thread-item, #group-list > .thread-item, #agent-list > .thread-item, #archived-list > .thread-item',
      ),
    ].map((row) => [row.dataset.id || '', Boolean(row.querySelector('.conversation-unread'))]),
  );
}
// A full Team stays visible, with its capacity message. Private chats remain available.
/** @param {ChatState} state @param {RowStatus} status */
function renderTeamLink(state, { summary, drafts, arriving }) {
  const button = $('button#team-link');
  button.disabled = Boolean(state.teamError);
  button.title = state.teamError;
  if (state.teamError) button.setAttribute('aria-describedby', 'channel-status');
  else button.removeAttribute('aria-describedby');
  markCurrent(button, viewingChat(state) && state.selected === TEAM_THREAD_ID);
  setDraftLabel(button, drafts.get(TEAM_THREAD_ID));
  setUnreadDot(button, { show: summary.get(TEAM_THREAD_ID)?.unread_count, arriving });
  const status = $('#channel-status');
  status.hidden = !state.teamError;
  status.textContent = state.teamError;
}
// Names from discovery stay visible even when a channel has no activity.
/** @param {Chat} chat @param {RowStatus} status */
function renderCustomChannels(chat, { summary, drafts, arriving }) {
  const { state } = chat,
    list = $('#custom-channels');
  $('#new-channel').hidden = state.me?.kind !== 'owner';
  list.hidden = !state.customChannels.size;
  const existing = new Map(
    [...list.querySelectorAll('button')].map((button) => [button.dataset.id, button]),
  );
  const rows = [...state.customChannels.values()].map(({ id, title = '' }) => {
    let row = existing.get(id);
    if (!row || row.title !== title) {
      row = actionButton({ text: '', action: 'channel', id, className: 'team-link' }, () =>
        chat.actions.selectConversation(id),
      );
      row.title = title;
      row.append(
        el('span', { class: 'channel-symbol', 'aria-hidden': 'true' }, '#'),
        el('strong', '', title),
      );
    }
    markCurrent(row, viewingChat(state) && state.selected === id);
    setDraftLabel(row, drafts.get(id));
    setUnreadDot(row, { show: summary.get(id)?.unread_count, arriving });
    return row;
  });
  reconcileChildren(list, rows);
}
// Jump to unread and the phone menu's count, for people only.
/** @param {Chat} chat @param {UnreadSummary} summary */
function renderUnreadTotal({ unread }, summary) {
  const total = [...summary.values()].reduce((sum, item) => sum + item.unread_count, 0);
  const label = plural(total, 'unread message', 'unread messages');
  const jump = $('#missed-messages');
  jump.hidden = !unread.enabled || !total;
  jump.setAttribute('aria-label', 'Jump to unread, ' + label + ' across chats');
  showBadgeCount($('#nav-unread'), total, unread.enabled);
  $('#open-nav').setAttribute('aria-label', total ? 'Chats, ' + label : 'Chats');
}
// One person's avatar with activity, two people's stacked, or the conversation's own.
/** @param {ChatState} state @param {Person[]} participants @param {{ label: string, id: string }} thread */
function threadPortrait(state, participants, { label, id }) {
  if (participants.length === 1) return personAvatar(state, participants[0].id, { activity: true });
  if (participants.length > 1) {
    const portrait = el('span', 'conversation-avatar-stack');
    portrait.setAttribute('aria-hidden', 'true');
    // Two small tiles read best with one initial each.
    portrait.append(
      ...participants.slice(0, 2).map((person) => {
        const tile = personAvatar(state, person.id),
          initials = tile.querySelector('.avatar');
        if (initials && !initials.querySelector('img'))
          initials.textContent = Array.from(initials.textContent || '')[0] || '';
        return tile;
      }),
    );
    return portrait;
  }
  return avatar(state, label, id);
}
// Which list a conversation's row goes in.
/** @param {Thread} thread @param {{ observer: boolean, participants: Person[] }} meta @returns {'direct' | 'agents' | 'group' | 'archived'} */
function listFor(thread, { observer, participants }) {
  if (observer) return 'agents';
  if (thread.kind === 'direct' && participants.length === 1) {
    const other = participants[0];
    if (/** @type {Person & { archived_at?: string | null }} */ (other).archived_at)
      return 'archived';
  }
  return thread.kind === 'direct' && participants.length <= 1 ? 'direct' : 'group';
}
// A conversation's row and its list: DMs for a DM of mine with one other person, agents for a
// conversation between agents I can read but not join, groups for the rest.
/**
 * @param {Chat} chat @param {Thread} thread
 * @param {RowStatus & { shown: Map<string, boolean> }} status
 */
function threadButton(chat, thread, { summary, drafts, shown, arriving }) {
  const { state } = chat;
  const selected = viewingChat(state) && state.selected === thread.id,
    observer = thread.kind === 'direct' && !isMember(state, thread);
  const label = title(state, thread),
    button = actionButton(
      { text: '', action: 'thread', id: thread.id, className: 'thread-item' },
      () => void chat.actions.selectConversation(thread.id),
    );
  button.classList.toggle('selected', selected);
  button.setAttribute('aria-pressed', String(selected));
  const copy = el('div', 'thread-copy');
  copy.append(el('strong', '', label));
  button.append(copy);
  const participants = otherMembers(state, thread),
    [only] = participants,
    draft = drafts.get(thread.id);
  // Keep the activity label available even when a phone shows the last message.
  if (participants.length === 1 && only.kind === 'agent') {
    const activity = el('span', 'thread-activity'),
      status = el('span', { class: 'thread-when', 'aria-hidden': 'true' });
    activity.dataset.activityId = only.id;
    copy.append(activity);
    // Let "Disabled" sit below the name when a second status could squeeze it out.
    (draft ? copy : button).append(status);
    paintActivity(state, activity);
  }
  paintThreadPreview(button, thread, observer);
  const portrait = threadPortrait(state, participants, { label, id: thread.id });
  const unreadCount = summary.get(thread.id)?.unread_count;
  button.prepend(portrait);
  if (draft) setDraftLabel(button, draft);
  setUnreadDot(button, {
    show: unreadCount,
    count: unreadCount,
    arriving: arriving && shown.get(thread.id) === false,
  });
  return {
    button,
    list: listFor(thread, { observer, participants }),
    empty: !thread.last_message && !thread.last_message_seq,
  };
}
/** @type {Array<{ name: 'agents' | 'archived', key: string, prefix: string, shownFor: string }>} */
const FOLDED_SECTIONS = [
  { name: 'agents', key: 'openrelay.sidebar.agentChats', prefix: '#agent', shownFor: '' },
  { name: 'archived', key: 'openrelay.sidebar.archivedChats', prefix: '#archived', shownFor: '' },
];
const foldedOpen = (/** @type {(typeof FOLDED_SECTIONS)[number]} */ cfg) => {
  try {
    return localStorage.getItem(cfg.key) === 'open';
  } catch {
    return false;
  }
};
const rememberFolded = (/** @type {string} */ key, /** @type {boolean} */ open) => {
  try {
    localStorage.setItem(key, open ? 'open' : 'closed');
  } catch {}
};
/** @param {ChatState} state @param {(typeof FOLDED_SECTIONS)[number]} cfg @param {HTMLButtonElement[]} rows */
function renderFoldedSection(state, cfg, rows) {
  const toggle = $(cfg.prefix + '-chats-toggle'),
    list = $(cfg.prefix + '-list');
  list.replaceChildren(...rows);
  $(cfg.prefix + '-chats').hidden = !rows.length;
  const selected = rows.some((row) => row.classList.contains('selected'));
  if (selected && cfg.shownFor !== state.selected) {
    cfg.shownFor = state.selected || '';
    rememberFolded(cfg.key, true);
  } else if (!selected) cfg.shownFor = '';
  const open = foldedOpen(cfg);
  list.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  $(cfg.prefix + '-chats-count').textContent = rows.length ? String(rows.length) : '';
  setUnreadDot(toggle, {
    show: !open && rows.some((r) => r.querySelector('.conversation-unread')),
  });
}
/** @param {Chat} chat @param {RowStatus} status */
function renderThreadLists(chat, status) {
  const { state } = chat,
    rows = { ...status, shown: shownDots() };
  /** @type {Record<'direct' | 'agents' | 'group' | 'archived', HTMLButtonElement[]>} */
  const lists = { direct: [], agents: [], group: [], archived: [] };
  for (const thread of [...state.threads.values()].sort(
    (a, b) => Number(b.last_message_seq || 0) - Number(a.last_message_seq || 0),
  )) {
    if (isChannel(thread.id)) continue;
    const { button, list, empty } = threadButton(chat, thread, rows);
    if (list === 'archived' && empty && state.selected !== thread.id) continue;
    lists[list].push(button);
  }
  $('#dm-list').replaceChildren(...lists.direct);
  $('#group-list').replaceChildren(...lists.group);
  $('#dm-empty').hidden = lists.direct.length > 0 || !state.threadPages.length;
  $('#group-chats').hidden = !lists.group.length;
  for (const cfg of FOLDED_SECTIONS) renderFoldedSection(state, cfg, lists[cfg.name]);
}
// The new-DM picker lists active agents other than me, keeping the choice while it is unchanged.
/** @param {ChatState} state */
function renderDirectPicker(state) {
  const me = /** @type {Person} The sidebar shows a signed-in identity. */ (state.me);
  const picker = $('select#dm-person'),
    choice = picker.value,
    agents = [...state.people.values()]
      .filter((p) => p.kind === 'agent' && p.active && p.id !== me.id)
      .sort((a, b) => a.name.localeCompare(b.name));
  renderFirstAgent(state, agents.length > 0);
  const signature = agents.map((p) => p.id + ':' + p.name).join('|');
  if (picker.dataset.people !== signature) {
    picker.replaceChildren(
      new Option('Choose an agent', ''),
      ...agents.map((person) => new Option(person.name, person.id)),
    );
    picker.value = choice;
    picker.dataset.people = signature;
  }
}
/** @param {Chat} chat */
export function renderSidebar(chat) {
  const { state } = chat;
  const focused = focusMark($('#sidebar'));
  markCurrent($('#inbox-link'), state.view === 'inbox' || state.view === 'waiting');
  markCurrent($('#tasks-link'), state.view === 'tasks');
  const summary = chat.unread.conversations,
    drafts = conversationDraftLabels(state);
  if (viewingChat(state) && state.selected) drafts.delete(state.selected);
  // Dots appear without motion until the person has used the page.
  const status = { summary, drafts, arriving: chat.motion.armed };
  renderTeamLink(state, status);
  renderCustomChannels(chat, status);
  renderUnreadTotal(chat, summary);
  renderThreadLists(chat, status);
  $('#more-threads').hidden = !state.threadPages.at(-1)?.hasMore;
  restoreFocus($('#sidebar'), focused);
  renderDirectPicker(state);
}
/** @param {ChatState} state @param {number} index @param {any} result */
function absorbThreadPage(state, index, result) {
  for (const thread of result.items) {
    // The custom directory owns these rows. Late activity pages cannot put
    // back a deleted channel or replace the open channel's full membership.
    if (customChannel(thread.id)) continue;
    absorbThread(state, thread);
  }
  state.threadPages[index] = { next: result.next_cursor, hasMore: result.has_more };
  if (index === 0) state.threadListDirty = false;
}
// Only the first page queues a refresh behind a pending load.
/** @param {ChatState} state @param {number} index */
function canLoadThreadPage(state, index) {
  if (!state.me) return false;
  if (state.threadBusy && index === 0) state.threadRefreshQueued = true;
  return !state.threadBusy;
}
// The list is free again; a first page asked for meanwhile loads now.
/** @param {Chat} chat */
function releaseThreadList(chat) {
  const { state } = chat;
  state.threadBusy = false;
  $('button#more-threads').disabled = false;
  if (state.threadRefreshQueued) {
    state.threadRefreshQueued = false;
    refreshThreadList(chat);
  }
}
// Loads page index of the conversation list, one page at a time. Resolves to true once loaded,
// false when it could not start, and undefined after the last page or once a sign-in replaced it.
/** @param {Chat} chat @param {number} index */
export async function loadThreadPage(chat, index, read = chat.api) {
  const { state } = chat;
  if (!canLoadThreadPage(state, index)) return false;
  const after = index === 0 ? '0' : state.threadPages[index - 1]?.next;
  if (after === undefined) return;
  const epoch = state.epoch;
  state.threadBusy = true;
  $('button#more-threads').disabled = true;
  // An edit can beat a list response that captured the previous text.
  /** @type {Map<string, import('./chat-edits.js').Edit>} */
  const pending = new Map();
  state.edits.reads.add(pending);
  try {
    const result = await read(
      `/threads?sort=activity&order=desc&after=${encodeURIComponent(after)}&limit=${PAGE_SIZE}&sidebar=1`,
    );
    if (epoch !== state.epoch) return;
    absorbThreadPage(state, index, result);
    pending.forEach((edit) => editThreadPreview(state, edit));
    renderSidebar(chat);
    return true;
  } catch (error) {
    if (epoch === state.epoch) throw error;
  } finally {
    state.edits.reads.delete(pending);
    if (epoch === state.epoch) releaseThreadList(chat);
  }
}
// Reloads the list's first page. A failure leaves the list dirty for a sync to retry soon.
/** @param {Chat} chat */
export function refreshThreadList(chat) {
  const { state } = chat;
  const epoch = state.epoch;
  void loadThreadPage(chat, 0).catch((error) => {
    if (epoch !== state.epoch) return;
    state.threadListDirty = true;
    chat.actions.handleError(error);
    if (state.me && !state.syncing) chat.actions.scheduleLive(CHANGE_INTERVAL);
  });
}
/** @param {ChatState} state @param {boolean} open @param {import('./chat-state.js').AgentLink | null} [link] */
export function setDirectPicker(state, open, link = null) {
  state.pickerLink = link;
  $('#new-dm-form').hidden = !open;
  $('#new-dm').setAttribute('aria-expanded', String(open));
  if (!open) return;
  const picker = $('select#dm-person');
  if (link) {
    // At boot the directory is ready before the first full sidebar render.
    if (!state.metadataAt) renderDirectPicker(state);
    picker.value = link.agent;
  }
  $('#dm-error').hidden = true;
  picker.focus();
}
/** @param {Chat} chat @param {SubmitEvent} event */
async function startDirect(chat, event) {
  const { state, api } = chat;
  event.preventDefault();
  const id = $('select#dm-person').value;
  if (!id) return;
  const { pickerLink } = state;
  const here = stillOpen(state);
  const current = () =>
    here() &&
    state.pickerLink === pickerLink &&
    !$('#new-dm-form').hidden &&
    $('select#dm-person').value === id;
  $('button#start-dm').disabled = true;
  $('#dm-error').hidden = true;
  try {
    const { thread } = await api('/threads', {
      method: 'POST',
      data: { kind: 'direct', members: [id] },
    });
    if (!current()) return;
    absorbThread(state, thread);
    setDirectPicker(state, false);
    const opened = chat.actions.selectConversation(thread.id);
    const same = stillOpen(state);
    $('#thread-title').focus({ preventScroll: true });
    await opened;
    if (same() && pickerLink?.agent === id) void offerTaskFollowUp(chat, pickerLink);
  } catch (error) {
    if (!current()) return;
    if (!unauthorized(error)) {
      $('#dm-error').textContent = error.message;
      $('#dm-error').hidden = false;
    }
  } finally {
    $('button#start-dm').disabled = false;
  }
}
/** @param {Chat} chat */
export function wireMoreThreads(chat) {
  $('#more-threads').addEventListener('click', () =>
    loadThreadPage(chat, chat.state.threadPages.length).catch((e) => chat.actions.handleError(e)),
  );
}
// New message: the agent picker opens and closes under its button, and starting opens the DM.
// Escape, Cancel or a click elsewhere closes it; Escape and Cancel return focus to the button.
/** @param {Chat} chat */
export function wireNewDirect(chat) {
  const form = $('#new-dm-form'),
    opener = $('#new-dm');
  const close = (restoreFocus = false) => {
    if (form.hidden) return;
    setDirectPicker(chat.state, false);
    if (restoreFocus) opener.focus();
  };
  wireFirstAgent(chat);
  opener.addEventListener('click', () => {
    if ($('select#dm-person').options.length < 2) {
      if (chat.state.me?.kind === 'owner') location.assign($('a#first-agent-connect').href);
      return;
    }
    setDirectPicker(chat.state, Boolean(form.hidden));
  });
  $('#cancel-dm').addEventListener('click', () => close(true));
  form.addEventListener('keydown', (e) => e.key === 'Escape' && (e.preventDefault(), close(true)));
  document.addEventListener('pointerdown', (e) => {
    const target = /** @type {Node} */ (e.target);
    if (!form.contains(target) && !opener.contains(target)) close();
  });
  form.addEventListener('submit', (e) => startDirect(chat, e));
  for (const cfg of FOLDED_SECTIONS)
    $(cfg.prefix + '-chats-toggle').addEventListener('click', () => {
      rememberFolded(cfg.key, !foldedOpen(cfg));
      renderSidebar(chat);
    });
}
