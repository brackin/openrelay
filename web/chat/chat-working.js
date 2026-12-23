// @ts-check
// The working read runs independently of slower metadata. Each paint derives the lines,
// reply hints and DM indicators from the same pickups and the messages already on screen.
/** @import { Chat, ChatState, PaneName } from './chat-state.js' */
/** @import { Message, Thread } from '../types.js' */
/** @import { WorkingAgent } from './working-agents.js' */
import { unauthorized } from '../shared/api-client.js';
import { $, $$, el, openrelayMark } from '../shared/dom.js';
import { PANES, PANE_NAMES, viewingChat } from './chat-state.js';
import { isMember, members } from './chat-people.js';
import { profileIcon } from './conversation-view.js';
import { keepPlace } from './chat-scroll.js';
import {
  stillWorking,
  workingEntries,
  workingFor,
  workingNames,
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

// Look at conversations with pickups only. Keep the original pickups until expiry. A
// local message may drop out of the loaded history when the reader switches conversations.
/** @param {ChatState} state @param {number} now */
function activeThreads(state, now) {
  /** @type {Map<string, WorkingAgent[]>} */
  const active = new Map();
  for (const [id, agents] of state.working.threads) {
    if (agents.every((agent) => agent.expiresAt <= now)) {
      state.working.threads.delete(id);
      continue;
    }
    const live = stillWorking(agents, now, loadedMessages(state, id));
    if (live.length) active.set(id, live);
  }
  return active;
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
// The agent in a DM of mine with one agent, else null.
/** @param {ChatState} state @param {Thread | undefined} thread */
function directAgent(state, thread) {
  if (thread?.kind !== 'direct' || !isMember(state, thread)) return null;
  const others = members(thread).filter((person) => person.id !== state.me?.id);
  const [only] = others;
  return others.length === 1 && (state.people.get(only.id)?.kind || only.kind) === 'agent'
    ? only.id
    : null;
}

/** @param {ChatState} state */
export function workingDirects(state, active = activeThreads(state, Date.now())) {
  /** @type {Map<string, WorkingAgent>} */
  const rows = new Map();
  for (const [id, agents] of active) {
    const agent = directAgent(state, state.threads.get(id));
    const match = agents.find((item) => item.id === agent);
    if (match) rows.set(id, match);
  }
  return rows;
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
/**
 * The agents at work, as one row laid out like the message to come: the first agent's avatar where
 * a message's avatar sits, with a second face, or a count of the others, at its corner; then their
 * names above the activity ring, status and elapsed time. The status region reads one sentence.
 */
function workingLine() {
  const line = el('div', 'working-line'),
    row = el('div', 'working-row', undefined, { 'aria-hidden': 'true' }),
    faces = el('span', 'working-faces'),
    status = el('span', 'working-status'),
    copy = el('span', 'working-copy');
  faces.append(el('span', 'working-avatar'), el('span', 'working-companion'));
  status.append(openrelayMark(), el('span', 'working-label'), el('span', 'working-elapsed'));
  copy.append(el('strong', 'working-name'), status);
  row.append(faces, copy);
  line.append(row, el('span', 'sr-only working-announcement'));
  return line;
}

/** @param {ChatState} state @param {HTMLElement} row @param {WorkingAgent[]} agents */
function fillFaces(state, row, agents) {
  paintFace(state, $('.working-avatar', row), agents[0]);
  const corner = $('.working-companion', row);
  corner.hidden = agents.length === 1;
  if (agents.length === 2) return paintFace(state, corner, agents[1]);
  const count = String(agents.length - 1);
  if (corner.dataset.face === count) return;
  corner.dataset.face = count;
  if (corner.hidden) corner.replaceChildren();
  else corner.replaceChildren(el('span', 'working-count', '+' + count));
}
/** @param {Element} element @param {string} text */
function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}
/**
 * Brings the line up to date for these agents, earliest pickup first: faces, names, the longest
 * time at work, and, under the transcript when every one works in a thread, where they are.
 * @param {Chat} chat @param {HTMLElement} line
 * @param {{ agents: WorkingAgent[], now: number, prefix: PaneName }} filling
 */
function fillLine({ state }, line, { agents, now, prefix }) {
  const row = $('.working-row', line),
    names = agents.map((agent) => agentName(state, agent));
  row.dataset.agents = agents.map((agent) => agent.id).join(' ');
  fillFaces(state, row, agents);
  setText($('.working-name', row), workingNames(names));
  setText(
    $('.working-elapsed', row),
    workingFor(now - Math.min(...agents.map((agent) => agent.pickedAt))),
  );
  setText(
    $('.working-label', row),
    prefix === 'main' && agents.every((agent) => agent.topic)
      ? 'Replying in a thread…'
      : workingLabel(agents),
  );
  const status = agents.length === 1 ? agents[0].status : null;
  setText($('.working-announcement', line), workingSentence(names) + (status ? ': ' + status : ''));
}

/** @param {Chat} chat @param {HTMLElement} line @param {(change: () => void) => void} hold */
function fadeLine(chat, line, hold) {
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
    if (!line) return;
    if (render === prefix || !same) {
      chat.motion.stop(line);
      hold(() => line.remove());
    } else fadeLine(chat, line, hold);
    return;
  }
  const next = line || workingLine();
  if (next.dataset.leaving) {
    delete next.dataset.leaving;
    chat.motion.stop(next);
  }
  fillLine(chat, next, { agents, now, prefix });
  if (!line) {
    hold(() => slot.append(next));
    if (same && !quiet) chat.motion.surface(next);
  }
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
// A DM's heading says "Working…" while an agent works in it: beside the title, and on a phone
// under it in place of the subtitle.
/** @param {Chat} chat @param {Map<string, WorkingAgent[]>} [active] */
export function paintWorkingHeading({ state }, active) {
  const thread = state.threads.get(state.selected);
  const working =
    viewingChat(state) &&
    thread?.kind === 'direct' &&
    (active ?? activeThreads(state, Date.now())).has(thread.id);
  $('#thread-working').hidden = !working;
  $('#thread-summary').hidden = working;
}
// A DM row of mine shows "Working…" in place of its short time while its agent works there.
/** @param {HTMLElement} row @param {boolean} working */
export function paintWorkingRow(row, working) {
  const label = row.querySelector(':scope > .thread-working');
  row.classList.toggle('is-working', working);
  if (!working) label?.remove();
  else if (!label) {
    const added = el('span', 'thread-working shimmer', 'Working…');
    added.append(
      el('span', 'shimmer-band', undefined, { 'aria-hidden': 'true', 'data-text': 'Working…' }),
    );
    const when = row.querySelector(':scope > .thread-when');
    if (when) when.after(added);
    else row.append(added);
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
  const active = activeThreads(state, now);
  const keys = openPanes(state);
  const agents = active.get(keys.main) || [];
  const shown = places(state, agents, keys.topic);
  for (const prefix of PANE_NAMES) {
    paintLine(chat, prefix, { agents: shown[prefix], key: keys[prefix], render, quiet, now });
  }
  paintReplyLinks(chat, shown.links);
  paintWorkingHeading(chat, active);
  const rows = workingDirects(state, active);
  for (const row of $$('#dm-list > .thread-item'))
    paintWorkingRow(row, rows.has(row.dataset.id || ''));
  scheduleTick(chat, now, {
    lines: [...shown.main, ...shown.topic],
    all: [...agents, ...rows.values()],
  });
}
/**
 * Reads who is working, for a person only: an agent's session is refused, so it never asks.
 * Resolves to false when a short retry should follow. A server without the read, or one that
 * refuses this page, shows nobody working from then on.
 * @param {Chat} chat @returns {Promise<boolean>}
 */
export async function refreshWorking(chat) {
  const { state, api } = chat,
    working = state.working,
    me = state.me;
  if (!me || me.kind === 'agent' || !working.supported) return true;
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
    working.supported = error.status === 409;
    working.threads.clear();
    renderWorking(chat);
    return true;
  }
}
// Leaving an identity: no timer, no line and no "Working…" heading.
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
  $('#thread-working').hidden = true;
  $('#thread-summary').hidden = false;
}
