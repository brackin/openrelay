// @ts-check
// The sidebar: view and channel links, unread totals, the conversation list in DMs, group chats
// and conversations between agents with its paged loading, and starting a DM with an agent.
/** @import { Person, Thread } from '../types.js' */
/** @import { UnreadConversation } from '../inbox/human-unread.js' */
/** @import { Chat, ChatState } from './chat-state.js' */
import { renderFirstAgent, wireFirstAgent } from '../settings/first-agent.js';
import { unauthorized } from '../shared/api-client.js';
import { $$, $, el, reconcileChildren } from '../shared/dom.js';
import {
  CHANGE_INTERVAL,
  PAGE_SIZE,
  SHARED_CHANNELS,
  customChannel,
  sharedChannel,
  viewingChat,
} from './chat-state.js';
import {
  absorbPeople,
  avatar,
  contentPreview,
  isMember,
  members,
  plural,
  title,
} from './chat-people.js';
import { paintActivity, personAvatar } from './chat-presence.js';
import { actionButton, focusMark, restoreFocus, markCurrent, setUnreadDot } from './chat-dom.js';
import { paintWorkingRow, workingDirects } from './chat-working.js';

/** @typedef {Map<string, UnreadConversation>} UnreadSummary */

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
// Team always shows; Random shows once listed or when it failed to load, which disables it.
/** @param {ChatState} state @param {UnreadSummary} summary @param {boolean} arriving */
function renderChannelLinks(state, summary, arriving) {
  for (const channel of SHARED_CHANNELS) {
    const button = /** @type {HTMLButtonElement} Channel links are buttons. */ ($(channel.link)),
      selected = viewingChat(state) && state.selected === channel.id,
      error = state.channelErrors.get(channel.id);
    button.hidden = !state.channels.has(channel.id) && !error && channel.id !== 'thr_team';
    button.disabled = Boolean(error);
    button.title = error?.message || '';
    if (error) button.setAttribute('aria-describedby', 'channel-status');
    else button.removeAttribute('aria-describedby');
    markCurrent(button, selected);
    setUnreadDot(button, { show: summary.get(channel.id)?.unread_count, arriving });
  }
  $('#channel-status').hidden = !state.channelErrors.size;
  $('#channel-status').textContent = [...state.channelErrors.values()]
    .map((error) => error.message)
    .join(' ');
}
// Names from discovery stay visible even when a channel has no activity.
/** @param {Chat} chat @param {UnreadSummary} summary @param {boolean} arriving */
function renderCustomChannels(chat, summary, arriving) {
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
        el('span', 'channel-symbol', '#', { 'aria-hidden': 'true' }),
        el('strong', '', title),
      );
    }
    markCurrent(row, viewingChat(state) && state.selected === id);
    setUnreadDot(row, { show: summary.get(id)?.unread_count, arriving });
    return row;
  });
  reconcileChildren(list, rows);
}
// Jump to unread and the phone menu's count, for people only.
/** @param {Chat} chat @param {UnreadSummary} summary */
function renderUnreadTotal({ unread }, summary) {
  const total = [...summary.values()].reduce((sum, item) => sum + item.unread_count, 0);
  $('#missed-messages').hidden = !unread.enabled || !total;
  $('#missed-count').textContent = String(total);
  $('#missed-messages').setAttribute('aria-label', `Jump to unread: ${total} unread messages`);
  $('#nav-unread').hidden = !unread.enabled || !total;
  $('#nav-unread').textContent = total > 99 ? '99+' : String(total);
  $('#open-nav').setAttribute(
    'aria-label',
    total
      ? 'Open conversations, ' + plural(total, 'unread message', 'unread messages')
      : 'Open conversations',
  );
}
/** @param {Thread} thread @param {boolean} observer */
const threadPreview = (thread, observer) =>
  observer
    ? 'View conversation'
    : thread.last_message
      ? contentPreview(thread.last_message).slice(0, 100)
      : 'No messages yet';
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
/** @param {ChatState} state @param {Thread} thread @param {{ observer: boolean, participants: Person[] }} meta @returns {'direct' | 'agents' | 'group' | 'archived'} */
function listFor(state, thread, { observer, participants }) {
  if (observer) return 'agents';
  if (thread.kind === 'direct' && participants.length === 1) {
    const other = state.people.get(participants[0].id) ?? participants[0];
    if (/** @type {Person & { archived_at?: string | null }} */ (other).archived_at)
      return 'archived';
  }
  return thread.kind === 'direct' && participants.length <= 1 ? 'direct' : 'group';
}
// A conversation's row and its list: DMs for a DM of mine with one other person, agents for a
// conversation between agents I can read but not join, groups for the rest.
/**
 * @param {Chat} chat @param {Thread} thread
 * @param {{ summary: UnreadSummary, shown: Map<string, boolean>, arriving: boolean }} dots
 */
function threadButton(chat, thread, { summary, shown, arriving }) {
  const { state } = chat,
    me = /** @type {Person} The sidebar shows a signed-in identity. */ (state.me);
  const selected = viewingChat(state) && state.selected === thread.id,
    observer = thread.kind === 'direct' && !isMember(state, thread);
  const label = title(state, thread),
    button = actionButton(
      {
        text: '',
        action: 'thread',
        id: thread.id,
        className: 'thread-item' + (selected ? ' selected' : ''),
      },
      () => void chat.actions.selectConversation(thread.id),
    );
  button.setAttribute('aria-pressed', String(selected));
  // Show the avatar and name on one line. Keep the preview in the tooltip
  // and the agent activity or conversation preview available to screen readers.
  const copy = el('div', 'thread-copy');
  copy.append(el('strong', '', label));
  const preview = threadPreview(thread, observer);
  button.title = preview;
  const participants = members(thread).filter((person) => observer || person.id !== me.id),
    [only] = participants;
  // A conversation with one agent shows its activity in place of the preview.
  if (participants.length === 1 && only.kind === 'agent') {
    const activity = el('span', 'thread-activity');
    activity.dataset.activityId = only.id;
    copy.append(activity);
    button.append(copy, el('span', 'thread-when', undefined, { 'aria-hidden': 'true' }));
    paintActivity(state, activity);
  } else {
    copy.append(el('p', 'thread-preview', preview));
    button.append(copy);
  }
  const portrait = threadPortrait(state, participants, { label, id: thread.id });
  const unreadCount = summary.get(thread.id)?.unread_count;
  button.prepend(portrait);
  setUnreadDot(button, {
    show: unreadCount,
    count: unreadCount,
    arriving: arriving && shown.get(thread.id) === false,
  });
  return {
    button,
    list: listFor(state, thread, { observer, participants }),
    empty: !thread.last_message && !thread.last_message_seq,
  };
}
/** @type {Array<{ name: 'agents' | 'archived', key: string, legacy: string, prefix: string, shownFor: string }>} */
const FOLDED_SECTIONS = [
  ['agents', 'openrelay.sidebar.agentChats', 'relay.sidebar.agentChats', '#agent'],
  ['archived', 'openrelay.sidebar.archivedChats', '', '#archived'],
].map(([name, key, legacy, prefix]) => ({
  name: /** @type {'agents' | 'archived'} */ (name),
  key,
  legacy,
  prefix,
  shownFor: '',
}));
const foldedOpen = (/** @type {(typeof FOLDED_SECTIONS)[number]} */ cfg) => {
  try {
    return (
      (localStorage.getItem(cfg.key) ?? (cfg.legacy ? localStorage.getItem(cfg.legacy) : null)) ===
      'open'
    );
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
/** @param {Chat} chat @param {UnreadSummary} summary @param {boolean} arriving */
function renderThreadLists(chat, summary, arriving) {
  const { state } = chat,
    shown = shownDots(),
    working = workingDirects(state);
  /** @type {Record<'direct' | 'agents' | 'group' | 'archived', HTMLButtonElement[]>} */
  const lists = { direct: [], agents: [], group: [], archived: [] };
  for (const thread of [...state.threads.values()].sort(
    (a, b) => Number(b.last_message_seq || 0) - Number(a.last_message_seq || 0),
  )) {
    if (sharedChannel(thread.id) || customChannel(thread.id)) continue;
    const { button, list, empty } = threadButton(chat, thread, { summary, shown, arriving });
    if (list === 'archived' && empty && state.selected !== thread.id) continue;
    paintWorkingRow(button, working.has(thread.id));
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
  markCurrent($('#inbox-link'), state.view === 'inbox');
  markCurrent($('#tasks-link'), state.view === 'tasks');
  markCurrent($('#waiting-link'), state.view === 'waiting');
  const summary = chat.unread.conversations;
  // Dots appear without motion until the person has used the page.
  const arriving = chat.motion.armed;
  renderChannelLinks(state, summary, arriving);
  renderCustomChannels(chat, summary, arriving);
  renderUnreadTotal(chat, summary);
  renderThreadLists(chat, summary, arriving);
  $('#more-threads').hidden = !state.threadPages.at(-1)?.hasMore;
  restoreFocus($('#sidebar'), focused);
  renderDirectPicker(state);
}
/**
 * Whether a page of the conversation list can load now, and from which cursor. A first page asked
 * for while another loads is queued; a page after the last one is not loaded.
 * @typedef {{ load: false, result: false | undefined } | { load: true, after: string }} ThreadPageStart
 * @param {ChatState} state @param {number} index @returns {ThreadPageStart}
 */
function threadPageStart(state, index) {
  if (!state.me) return { load: false, result: false };
  if (state.threadBusy) {
    if (index === 0) state.threadRefreshQueued = true;
    return { load: false, result: false };
  }
  const after = index === 0 ? '0' : state.threadPages[index - 1]?.next;
  if (after === undefined) return { load: false, result: undefined };
  return { load: true, after };
}
/** @param {ChatState} state @param {number} index @param {any} result */
function absorbThreadPage(state, index, result) {
  for (const thread of result.items) {
    // The custom directory owns these rows. Late activity pages cannot put
    // back a deleted channel or replace the open channel's full membership.
    if (customChannel(thread.id)) continue;
    state.threads.set(thread.id, thread);
    absorbPeople(state, members(thread));
  }
  state.threadPages[index] = { next: result.next_cursor, hasMore: result.has_more };
  if (index === 0) state.threadListDirty = false;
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
/** @param {Chat} chat */
export async function loadThreadPage(chat, index = 0) {
  const { state, api } = chat;
  const start = threadPageStart(state, index);
  if (!start.load) return start.result;
  const epoch = state.epoch;
  state.threadBusy = true;
  $('button#more-threads').disabled = true;
  try {
    const result = await api(
      `/threads?sort=activity&order=desc&after=${encodeURIComponent(start.after)}&limit=${PAGE_SIZE}`,
    );
    if (epoch !== state.epoch) return;
    absorbThreadPage(state, index, result);
    renderSidebar(chat);
    return true;
  } catch (error) {
    if (epoch === state.epoch) throw error;
  } finally {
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
/** @param {Chat} chat @param {SubmitEvent} event */
async function startDirect(chat, event) {
  const { state, api } = chat;
  event.preventDefault();
  const id = $('select#dm-person').value;
  if (!id) return;
  const epoch = state.epoch;
  $('button#start-dm').disabled = true;
  $('#dm-error').hidden = true;
  try {
    const { thread } = await api('/threads', {
      method: 'POST',
      data: { kind: 'direct', members: [id] },
    });
    if (epoch !== state.epoch) return;
    state.threads.set(thread.id, thread);
    absorbPeople(state, members(thread));
    $('#new-dm-form').hidden = true;
    $('#new-dm').setAttribute('aria-expanded', 'false');
    const opened = chat.actions.selectConversation(thread.id);
    $('#thread-title').focus({ preventScroll: true });
    await opened;
  } catch (error) {
    if (epoch !== state.epoch) return;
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
    form.hidden = true;
    opener.setAttribute('aria-expanded', 'false');
    if (restoreFocus) opener.focus();
  };
  wireFirstAgent(chat);
  opener.addEventListener('click', () => {
    if ($('select#dm-person').options.length < 2) {
      if (chat.state.me?.kind === 'owner') location.assign($('a#first-agent-connect').href);
      return;
    }
    const opening = form.hidden;
    form.hidden = !opening;
    opener.setAttribute('aria-expanded', String(opening));
    if (opening) $('#dm-person').focus();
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
