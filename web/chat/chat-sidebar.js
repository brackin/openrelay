// @ts-check
// The sidebar: view and channel links, unread totals, the conversation list in DMs, group chats
// and conversations between agents with its paged loading, and starting a DM with an agent.
/** @import { Person, Thread } from '../types.js' */
/** @import { UnreadConversation } from '../inbox/human-unread.js' */
/** @import { Chat, ChatState } from './chat-state.js' */
import { renderFirstAgent, wireFirstAgent } from '../settings/first-agent.js';
import { unauthorized } from '../shared/api-client.js';
import { $, el, reconcileChildren } from '../shared/dom.js';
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
import { paintWorkingRow } from './chat-working.js';

/** @typedef {Map<string, UnreadConversation>} UnreadSummary */

// The conversations each list showed with and without an unread dot, so a dot that appears
// while the page is in use can fade in.
/** @returns {Map<string, boolean>} */
function shownDots() {
  return new Map(
    [
      .../** @type {NodeListOf<HTMLElement>} Rows are buttons. */ (
        document.querySelectorAll(
          '#dm-list > .thread-item, #group-list > .thread-item, #agent-list > .thread-item',
        )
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
  const rows = [];
  for (const { id, title = '' } of state.customChannels.values()) {
    let row = existing.get(id);
    if (!row || row.title !== title) {
      row = actionButton(
        { text: '', action: 'channel', id, className: 'team-link' },
        () => void chat.actions.selectConversation(id),
      );
      row.title = title;
      row.append(
        el('span', 'channel-symbol', '#', { 'aria-hidden': 'true' }),
        el('strong', '', title),
      );
    }
    markCurrent(row, viewingChat(state) && state.selected === id);
    setUnreadDot(row, { show: summary.get(id)?.unread_count, arriving });
    rows.push(row);
  }
  reconcileChildren(list, rows);
}
// Jump to unread and the phone menu's count, for people only.
/** @param {Chat} chat @param {UnreadSummary} summary */
function renderUnreadTotal({ unread }, summary) {
  const totalUnread = [...summary.values()].reduce((sum, item) => sum + item.unread_count, 0);
  $('#missed-messages').hidden = !unread.enabled || !totalUnread;
  $('#missed-count').textContent = String(totalUnread);
  $('#missed-messages').setAttribute(
    'aria-label',
    `Jump to unread: ${totalUnread} unread messages`,
  );
  $('#nav-unread').hidden = !unread.enabled || !totalUnread;
  $('#nav-unread').textContent = totalUnread > 99 ? '99+' : String(totalUnread);
  $('#open-nav').setAttribute(
    'aria-label',
    totalUnread
      ? 'Open conversations, ' + plural(totalUnread, 'unread message', 'unread messages')
      : 'Open conversations',
  );
}
/** @param {Thread} thread @param {boolean} observer */
function threadPreview(thread, observer) {
  return observer
    ? 'View conversation'
    : thread.last_message
      ? contentPreview(thread.last_message).slice(0, 100)
      : 'No messages yet';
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
/**
 * @param {Thread} thread @param {boolean} observer @param {number} others
 * @returns {'direct' | 'agents' | 'group'}
 */
function listFor(thread, observer, others) {
  if (observer) return 'agents';
  return thread.kind === 'direct' && others <= 1 ? 'direct' : 'group';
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
      () => {
        void chat.actions.selectConversation(thread.id);
      },
    );
  button.setAttribute('aria-pressed', String(selected));
  // One line: avatar, name, and for an agent a short activity time at the end. The preview is the
  // row's title; the preview or full activity text stays in the row for assistive tech.
  const copy = el('div', 'thread-copy');
  copy.append(el('strong', '', label));
  const preview = threadPreview(thread, observer);
  button.title = preview;
  const participants = members(thread).filter((person) => observer || person.id !== me.id),
    [only] = participants;
  const when = el('span', 'thread-when');
  when.setAttribute('aria-hidden', 'true');
  // A conversation with one agent shows its activity in place of the preview.
  if (participants.length === 1 && only.kind === 'agent') {
    const activity = el('span', 'thread-activity');
    activity.dataset.activityId = only.id;
    copy.append(activity);
    button.append(copy, when);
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
  paintWorkingRow(chat, button, { thread });
  return { button, list: listFor(thread, observer, participants.length) };
}
// Whether Between agents is open: the person's last choice, kept in this browser.
const AGENT_CHATS_KEY = 'openrelay.sidebar.agentChats';
/** @returns {boolean} */
function agentChatsOpen() {
  try {
    return (
      (localStorage.getItem(AGENT_CHATS_KEY) ??
        localStorage.getItem('relay.sidebar.agentChats')) === 'open'
    );
  } catch {
    return false;
  }
}
/** @param {boolean} open */
function rememberAgentChats(open) {
  try {
    localStorage.setItem(AGENT_CHATS_KEY, open ? 'open' : 'closed');
  } catch {
    // Private windows may refuse storage; the section still opens for this page.
  }
}
// The conversation Between agents last opened itself for, so closing it afterwards sticks.
let agentChatsShownFor = '';
// Between agents: conversations between agents, folded by default under one heading with their
// count and, while folded, one dot for any unread. Opening a conversation there unfolds it.
/** @param {ChatState} state @param {HTMLButtonElement[]} rows */
function renderAgentChats(state, rows) {
  const toggle = $('#agent-chats-toggle'),
    list = $('#agent-list');
  list.replaceChildren(...rows);
  $('#agent-chats').hidden = !rows.length;
  const selected = rows.some((row) => row.classList.contains('selected'));
  if (selected && agentChatsShownFor !== state.selected) {
    agentChatsShownFor = state.selected || '';
    rememberAgentChats(true);
  }
  if (!selected) agentChatsShownFor = '';
  const open = agentChatsOpen();
  list.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  $('#agent-chats-count').textContent = rows.length ? String(rows.length) : '';
  setUnreadDot(toggle, {
    show: !open && rows.some((row) => row.querySelector('.conversation-unread')),
  });
}
// Conversations by latest activity: DMs, then group chats under their own heading, always shown
// in full, then conversations between agents.
/** @param {Chat} chat @param {UnreadSummary} summary @param {boolean} arriving */
function renderThreadLists(chat, summary, arriving) {
  const { state } = chat,
    shown = shownDots();
  /** @type {Record<'direct' | 'agents' | 'group', HTMLButtonElement[]>} */
  const lists = { direct: [], agents: [], group: [] };
  for (const thread of [...state.threads.values()].sort(
    (a, b) => Number(b.last_message_seq || 0) - Number(a.last_message_seq || 0),
  )) {
    if (sharedChannel(thread.id) || customChannel(thread.id)) continue;
    const { button, list } = threadButton(chat, thread, { summary, shown, arriving });
    lists[list].push(button);
  }
  $('#dm-list').replaceChildren(...lists.direct);
  $('#group-list').replaceChildren(...lists.group);
  $('#dm-empty').hidden = lists.direct.length > 0 || !state.threadPages.length;
  $('#group-chats').hidden = !lists.group.length;
  renderAgentChats(state, lists.agents);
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
// Opens my DM with a person, starting it if there is none: two people share one DM. Throws when it
// cannot start; once it has, `opened` runs before the DM is selected.
/** @param {Chat} chat @param {string} id @param {() => void} [opened] */
export async function openDirect(chat, id, opened) {
  const { state, api } = chat,
    epoch = state.epoch;
  const result = await api('/threads', { method: 'POST', data: { kind: 'direct', members: [id] } });
  if (epoch !== state.epoch) return;
  state.threads.set(result.thread.id, result.thread);
  absorbPeople(state, members(result.thread));
  opened?.();
  await chat.actions.selectConversation(result.thread.id);
}
/** @param {Chat} chat @param {SubmitEvent} event */
async function startDirect(chat, event) {
  const { state } = chat;
  event.preventDefault();
  const id = $('select#dm-person').value;
  if (!id) return;
  const epoch = state.epoch;
  $('button#start-dm').disabled = true;
  $('#dm-error').hidden = true;
  try {
    await openDirect(chat, id, () => {
      $('#new-dm-form').hidden = true;
      $('#new-dm').setAttribute('aria-expanded', 'false');
    });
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
  $('#more-threads').addEventListener('click', async () => {
    try {
      await loadThreadPage(chat, chat.state.threadPages.length);
    } catch (error) {
      chat.actions.handleError(error);
    }
  });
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
  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close(true);
  });
  document.addEventListener('pointerdown', (event) => {
    const target = /** @type {Node} Pointer events target nodes. */ (event.target);
    if (!form.contains(target) && !opener.contains(target)) close();
  });
  form.addEventListener('submit', (event) => startDirect(chat, event));
  // Between agents folds and unfolds on its heading.
  $('#agent-chats-toggle').addEventListener('click', () => {
    rememberAgentChats(!agentChatsOpen());
    renderSidebar(chat);
  });
}
