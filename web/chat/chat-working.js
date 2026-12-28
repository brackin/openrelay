// @ts-check
// The working read runs independently of slower metadata. Each paint derives the lines
// and reply hints from the pickups and messages already on screen.
/** @import { Chat, ChatState, PaneName } from './chat-state.js' */
/** @import { Message } from '../types.js' */
/** @import { WorkingAgent } from './working-agents.js' */
import { unauthorized } from '../shared/api-client.js';
import { $, el, openrelayMark, setText } from '../shared/dom.js';
import { PANES, PANE_NAMES, viewingChat } from './chat-state.js';
import { profileIcon } from './conversation-view.js';
import { keepPlace } from './chat-scroll.js';
import {
  stillWorking,
  workingEntries,
  workingFor,
  workingLabel,
  workingSentence,
} from './working-agents.js';

/** The slot under each pane's transcript. @type {Record<PaneName, string>} */
const SLOTS = { main: '#main-working', topic: '#topic-working' };

/** @param {ChatState} state @param {string} id @returns {Generator<Message>} */
function* loadedMessages(state, id) {
  if (state.feed.threadId === id) yield* state.feed.items.values();
  if (state.branch?.thread_id === id) yield* state.branch.items.values();
  const latest = state.threads.get(id)?.last_message;
  if (latest) yield latest;
}

/** @param {ChatState} state */
function openPanes(state) {
  const { feed, branch } = state;
  const main =
    viewingChat(state) && feed.loaded && feed.threadId === state.selected ? feed.threadId : null;
  const topic = main && branch?.loaded && branch.thread_id === main ? branch.root.id : null;
  return { main: main || '', topic: topic || '' };
}

// A pickup belongs in one place. DMs have no reply links, and a topic without a loaded
// root stays in the main pane until the root is available.
/** @param {ChatState} state @param {WorkingAgent[]} agents @param {string} topic */
function places(state, agents, topic) {
  const links = state.threads.get(state.selected)?.kind !== 'direct';
  /** @type {{ main: WorkingAgent[], topic: WorkingAgent[], links: Map<string, WorkingAgent[]> }} */
  const shown = { main: [], topic: [], links: new Map() };
  for (const agent of agents) {
    if (agent.topic && agent.topic === topic) shown.topic.push(agent);
    else if (agent.topic && links && state.feed.items.has(agent.topic)) {
      const group = shown.links.get(agent.topic) || [];
      group.push(agent);
      shown.links.set(agent.topic, group);
    } else shown.main.push(agent);
  }
  return shown;
}
/** @param {ChatState} state @param {WorkingAgent} agent */
const agentName = (state, agent) => state.people.get(agent.id)?.name || agent.name || 'An agent';

// Redraw an avatar only when the roster or pickup changes its appearance.
/** @param {ChatState} state @param {HTMLElement} face @param {WorkingAgent} agent */
function paintFace(state, face, agent) {
  const person = state.people.get(agent.id) || agent;
  const key = [person.id, person.name, person.avatar].join('\n');
  if (face.dataset.face === key) return;
  face.dataset.face = key;
  face.replaceChildren(profileIcon(person));
}
// Keep one live announcement per pane. The visible clocks tick separately and only
// the first agent gets an animated mark, even as the group grows or shrinks.
const MAX_ROWS = 3;
function workingLine() {
  const line = el('div', 'working-line');
  line.append(
    el('div', { class: 'working-rows', 'aria-hidden': 'true' }),
    el('span', { class: 'working-more', 'aria-hidden': 'true' }),
    el('span', 'sr-only working-announcement'),
  );
  return line;
}

/** @param {boolean} first */
function workingRow(first) {
  const row = el('div', 'working-row'),
    status = el('span', 'working-status'),
    copy = el('span', 'working-copy');
  if (first) status.append(openrelayMark());
  status.append(el('span', 'working-label'), el('span', 'working-elapsed'));
  copy.append(el('strong', 'working-name'), status);
  row.append(el('span', 'working-avatar'), copy);
  return row;
}

/** @param {ChatState} state @param {HTMLElement} line
 * @param {{ agents: WorkingAgent[], now: number, prefix: PaneName }} filling */
function fillLine(state, line, { agents, now, prefix }) {
  const rows = $('.working-rows', line),
    visible = agents.slice(0, MAX_ROWS),
    extra = agents.length - visible.length;
  while (rows.childElementCount > visible.length) rows.lastElementChild?.remove();
  while (rows.childElementCount < visible.length) rows.append(workingRow(!rows.childElementCount));
  const names = visible.map((agent) => agentName(state, agent));
  for (const [index, agent] of visible.entries()) {
    const row = rows.children[index];
    paintFace(state, $('.working-avatar', row), agent);
    setText($('.working-name', row), names[index]);
    setText($('.working-elapsed', row), workingFor(now - agent.pickedAt));
    setText($('.working-label', row), workingLabel(agent, prefix));
  }
  setText($('.working-more', line), extra ? '+' + extra + ' more working' : '');
  const speech = visible.some((agent) => agent.status)
    ? visible
        .map(({ status }, i) => workingSentence([names[i]]) + (status ? ': ' + status : ''))
        .join('. ')
    : workingSentence(names);
  setText($('.working-announcement', line), speech + (extra ? '. ' + extra + ' more working' : ''));
}

/** @param {Chat} chat @param {HTMLElement} line
 * @param {{hold: (change: () => void) => void, immediate: boolean}} options */
function removeLine(chat, line, { hold, immediate }) {
  if (immediate) {
    chat.motion.stop(line);
    hold(() => line.remove());
    return;
  }
  if (line.dataset.leaving) return;
  // A cancelled fade can finish after the same line starts leaving again.
  const token = String(Date.now() + Math.random());
  line.dataset.leaving = token;
  chat.motion.fadeOut(line, () => {
    if (line.dataset.leaving === token && line.isConnected) hold(() => line.remove());
  });
}

// A transcript render already holds the scroll position. Elsewhere, preserve it around
// insertions and removals, including delayed removal after a fade.
/** @param {Chat} chat @param {PaneName} prefix
 * @param {{ agents: WorkingAgent[], key: string, render?: PaneName, quiet: boolean, now: number }} options */
function paintLine(chat, prefix, { agents, key, render, quiet, now }) {
  const slot = $(SLOTS[prefix]),
    pane = PANES[prefix];
  const same = slot.dataset.thread === key;
  slot.dataset.thread = key;
  const line = /** @type {HTMLElement | null} */ (slot.firstElementChild);
  /** @param {() => void} change */
  const hold = (change) =>
    render === prefix ? change() : keepPlace($(pane.scroll), pane.row, change);
  if (!agents.length) {
    if (line) removeLine(chat, line, { hold, immediate: render === prefix || !same });
    return;
  }
  const next = line || workingLine();
  if (next.dataset.leaving) {
    delete next.dataset.leaving;
    chat.motion.stop(next);
  }
  const fill = () => fillLine(chat.state, next, { agents, now, prefix });
  // Only a change to the row count can affect height. A clock tick must never
  // measure the transcript or move a reader.
  const size = String(Math.min(MAX_ROWS + 1, agents.length));
  if (next.dataset.size === size) return fill();
  hold(() => {
    next.dataset.size = size;
    next.classList.toggle('working-group', agents.length > 1);
    fill();
    if (!line) slot.append(next);
  });
  if (!line && same && !quiet) chat.motion.surface(next);
}
// "Muse is replying…" beside a closed thread's reply link while its agents work there. It takes
// the place of the last reply's time.
/** @param {Chat} chat @param {Map<string, WorkingAgent[]>} links */
function paintReplyLinks({ state }, links) {
  for (const note of document.querySelectorAll('#messages .topic-actions > .reply-working')) {
    const entry = /** @type {HTMLElement | null} */ (note.closest('.topic-entry'));
    if (!links.has(entry?.dataset.message || '')) note.remove();
  }
  for (const [root, agents] of links) {
    const actions = document.querySelector(
      `#messages > .topic-entry[data-message="${CSS.escape(root)}"] > .topic-actions`,
    );
    if (!actions) continue;
    const text =
        workingSentence(
          agents.map((agent) => agentName(state, agent)),
          'replying',
        ) + '…',
      signature = agents.map((agent) => agent.id).join(' ') + '\n' + text;
    let note = /** @type {HTMLElement | null} */ (actions.querySelector(':scope > .reply-working'));
    if (note?.dataset.signature === signature) continue;
    note?.remove();
    note = el('span', 'reply-working');
    note.dataset.signature = signature;
    note.append(openrelayMark(), el('span', 'reply-working-label', text));
    actions.append(note);
  }
}
// Tick once per second only for a visible elapsed time. Otherwise wake at the next expiry.
/** @param {Chat} chat @param {number} now
 * @param {{lines: WorkingAgent[], all: WorkingAgent[]}} visible */
function scheduleTick(chat, now, { lines, all }) {
  const { working } = chat.state;
  clearTimeout(working.timer);
  working.timer = null;
  if (!all.length) return;
  const ends = Math.min(...all.map((agent) => agent.expiresAt)) - now,
    // The next whole second of the longest-running row's time at work.
    second = lines.length
      ? 1000 - ((now - Math.min(...lines.map((a) => a.pickedAt))) % 1000)
      : ends,
    delay = Math.min(ends, second);
  working.timer = setTimeout(
    () => {
      if (chat.state.working !== working) return;
      working.timer = null;
      renderWorking(chat);
    },
    Math.max(0, delay) + 4,
  );
}

/** @param {Chat} chat @param {{ quiet?: boolean, render?: PaneName }} [options] */
export function renderWorking(chat, { quiet = false, render } = {}) {
  const { state } = chat,
    now = Date.now();
  const keys = openPanes(state);
  // Only the open transcript needs an expiry timer. Recheck older pickups on navigation.
  const pickups = state.working.threads.get(keys.main);
  const agents = pickups ? stillWorking(pickups, now, loadedMessages(state, keys.main)) : [];
  const shown = places(state, agents, keys.topic);
  chat.receipts.setWorking(shown.main.length > 0);
  for (const prefix of PANE_NAMES) {
    paintLine(chat, prefix, { agents: shown[prefix], key: keys[prefix], render, quiet, now });
  }
  paintReplyLinks(chat, shown.links);
  scheduleTick(chat, now, {
    lines: [...shown.main.slice(0, MAX_ROWS), ...shown.topic.slice(0, MAX_ROWS)],
    all: agents,
  });
}
/**
 * Refresh the working indicators. A failed lookup leaves the cursor open for retry.
 * @param {Chat} chat @returns {Promise<boolean>}
 */
export async function refreshWorking(chat) {
  const { state, api } = chat,
    working = state.working,
    me = state.me;
  if (!me) return true;
  // Only the latest of overlapping lookups is shown, and only for the identity that asked.
  const request = (working.requests = (working.requests || 0) + 1),
    stale = () => state.working !== working || request !== working.requests;
  try {
    const result = await api('/browser/working?expected_principal_id=' + encodeURIComponent(me.id));
    if (stale()) return false;
    const first = !working.loaded;
    working.threads = workingEntries(result, Date.now());
    working.loaded = true;
    renderWorking(chat, { quiet: first });
    return true;
  } catch (error) {
    if (stale() || unauthorized(error)) return false;
    if (![403, 404, 409].includes(error.status)) return false;
    // 409 means another tab signed in as someone else; the Inbox ends this session.
    working.threads.clear();
    renderWorking(chat);
    return true;
  }
}
// Leaving an identity clears timers and visible work.
/** @param {ChatState} state */
export function stopWorking(state) {
  clearTimeout(state.working.timer);
  state.working.timer = null;
  for (const selector of Object.values(SLOTS)) {
    const slot = $(selector);
    slot.replaceChildren();
    slot.dataset.thread = '';
  }
  for (const note of document.querySelectorAll('.reply-working')) note.remove();
}
