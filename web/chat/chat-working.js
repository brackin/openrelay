// @ts-check
// Chat: the agents working on a request. A person's page reads GET /browser/working in the detail
// refresh (an agent's never does), keeps each entry on this page's clock, and shows the agents at
// work as one row shaped like the start of a message: under the open conversation's transcript, or
// under the open reply thread for those that picked the request up there. A thread that is not open shows "Muse is
// replying…" on its reply link instead. A DM's row and heading say "Working…". An agent's post
// that has loaded ends its entry at once, before the next read says so. One timer ticks each
// second while a row shows, for its elapsed time, and drops entries as they expire.
/** @import { Chat, ChatState, PaneName } from './chat-state.js' */
/** @import { Message, Thread } from '../types.js' */
/** @import { WorkingAgent } from './working-agents.js' */
import { unauthorized } from '../shared/api-client.js';
import { $, el, openrelayMark } from '../shared/dom.js';
import { PANES, viewingChat } from './chat-state.js';
import { avatar, isMember, members } from './chat-people.js';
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

/** @typedef {(change: () => void) => void} Hold Applies a change to the line. */
/** In a render, which keeps the reader's place itself. @type {Hold} */
const applyNow = (change) => change();
/** The slot under each pane's transcript. @type {Record<PaneName, string>} */
const SLOTS = { main: '#main-working', topic: '#topic-working' };
/** Elsewhere, keeping the reader's place in the pane. @param {PaneName} prefix @returns {Hold} */
const keepReaderPlace = (prefix) => (change) =>
  keepPlace($(PANES[prefix].scroll), PANES[prefix].row, change);

/**
 * Text a light band sweeps across. The band carries a copy of the text and the two move in
 * opposite directions, so the copy's letters stay over the text's while the band crosses them;
 * only transforms move. The copy is decoration: assistive tech reads the text once.
 * @param {string} className @param {string} text
 */
function shimmerText(className, text) {
  const element = el('span', className + ' shimmer');
  element.append(
    document.createTextNode(text),
    el('span', 'shimmer-band', undefined, { 'aria-hidden': 'true', 'data-text': text }),
  );
  return element;
}
/** @param {Element} element @param {string} text */
function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}
// The messages loaded in a conversation: its transcript, a reply thread open in it, and its
// latest message from the conversation list.
/** @param {ChatState} state @param {string} threadId @returns {Message[]} */
function loadedMessages(state, threadId) {
  /** @type {Message[]} */
  const messages = [];
  if (state.feed.threadId === threadId) messages.push(...state.feed.items.values());
  if (state.branch?.thread_id === threadId) messages.push(...state.branch.items.values());
  const latest = state.threads.get(threadId)?.last_message;
  if (latest) messages.push(latest);
  return messages;
}
/**
 * The agents working in a conversation at now. One whose post there, at or after its pickup, has
 * loaded is done, as the server's next read will say.
 * @param {ChatState} state @param {string} threadId @param {number} now
 */
function workingIn(state, threadId, now) {
  const agents = stillWorking(state.working.threads.get(threadId) || [], now);
  if (!agents.length) return agents;
  const messages = loadedMessages(state, threadId);
  return agents.filter(
    (agent) =>
      !messages.some(
        (message) =>
          message.sender_id === agent.id && Date.parse(message.created_at) >= agent.since,
      ),
  );
}
// The open conversation, once its transcript has loaded and while the chat shows.
/** @param {ChatState} state */
function openConversation(state) {
  return viewingChat(state) && state.feed.loaded && state.feed.threadId === state.selected
    ? state.feed.threadId
    : null;
}
// The reply thread open beside it, once loaded.
/** @param {ChatState} state @param {string | null} conversation */
function openThread(state, conversation) {
  const branch = state.branch;
  return conversation && branch?.loaded && branch.thread_id === conversation
    ? branch.root.id
    : null;
}
/**
 * Where each agent working in the open conversation shows: under the open reply thread when it
 * picked the request up there; on its thread's reply link when that thread is closed but its first
 * message is loaded; otherwise under the transcript, marked as in a thread when it is.
 * @typedef {{ main: WorkingAgent[], topic: WorkingAgent[], links: Map<string, WorkingAgent[]> }} Places
 * @param {ChatState} state @param {number} now @returns {Places}
 */
function places(state, now) {
  /** @type {Places} */
  const shown = { main: [], topic: [], links: new Map() };
  const conversation = openConversation(state);
  if (!conversation) return shown;
  const thread = openThread(state, conversation),
    // A DM's rows have no reply links.
    links = state.threads.get(conversation)?.kind !== 'direct';
  for (const agent of workingIn(state, conversation, now)) {
    if (agent.topic && agent.topic === thread) shown.topic.push(agent);
    else if (agent.topic && links && state.feed.items.has(agent.topic))
      shown.links.set(agent.topic, [...(shown.links.get(agent.topic) || []), agent]);
    else shown.main.push(agent);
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
/** @param {ChatState} state @param {Thread | undefined} thread @param {number} now */
function rowWorking(state, thread, now) {
  const agent = directAgent(state, thread);
  return Boolean(
    agent && thread && workingIn(state, thread.id, now).some((item) => item.id === agent),
  );
}
/** @param {ChatState} state @param {WorkingAgent} agent */
const agentName = (state, agent) => state.people.get(agent.id)?.name || agent.name || 'An agent';
// Prefers the roster's avatar: the read's copy of a saved picture can be large.
/** @param {ChatState} state @param {WorkingAgent} agent */
function workingAvatar(state, agent) {
  const person = state.people.get(agent.id);
  return person
    ? avatar(state, person.name, agent.id)
    : profileIcon({ id: agent.id, name: agent.name, avatar: agent.avatar });
}
/** What a face shows, to redraw it only when that changes. @param {ChatState} state @param {WorkingAgent} agent */
const faceKey = (state, agent) =>
  agent.id +
  '\n' +
  agentName(state, agent) +
  '\n' +
  (state.people.get(agent.id)?.avatar || agent.avatar || '');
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
/**
 * The lead face and the one at its corner: the second agent's, or "+2" for the others. Each is
 * redrawn only when it changes.
 * @param {ChatState} state @param {HTMLElement} row @param {WorkingAgent[]} agents
 */
function fillFaces(state, row, agents) {
  const face = /** @type {HTMLElement} */ (row.querySelector('.working-avatar')),
    corner = /** @type {HTMLElement} */ (row.querySelector('.working-companion')),
    [lead, ...rest] = agents,
    key = faceKey(state, lead),
    cornerKey = rest.length === 1 ? faceKey(state, rest[0]) : String(rest.length || '');
  if (face.dataset.face !== key) {
    face.dataset.face = key;
    face.replaceChildren(workingAvatar(state, lead));
  }
  corner.hidden = !rest.length;
  if (corner.dataset.face === cornerKey) return;
  corner.dataset.face = cornerKey;
  if (!rest.length) corner.replaceChildren();
  else
    corner.replaceChildren(
      rest.length === 1
        ? workingAvatar(state, rest[0])
        : el('span', 'working-count', '+' + rest.length),
    );
}
/**
 * Brings the line up to date for these agents, earliest pickup first: faces, names, the longest
 * time at work, and, under the transcript when every one works in a thread, where they are.
 * @param {Chat} chat @param {HTMLElement} line
 * @param {{ agents: WorkingAgent[], now: number, prefix: PaneName }} filling
 */
function fillLine({ state }, line, { agents, now, prefix }) {
  const row = /** @type {HTMLElement} */ (line.querySelector('.working-row')),
    names = agents.map((agent) => agentName(state, agent));
  row.dataset.agents = agents.map((agent) => agent.id).join(' ');
  fillFaces(state, row, agents);
  setText(/** @type {Element} */ (row.querySelector('.working-name')), workingNames(names));
  setText(
    /** @type {Element} */ (row.querySelector('.working-elapsed')),
    workingFor(now - Math.min(...agents.map((agent) => agent.pickedAt))),
  );
  setText(
    /** @type {Element} */ (row.querySelector('.working-label')),
    prefix === 'main' && agents.every((agent) => agent.topic)
      ? 'Replying in a thread…'
      : workingLabel(agents),
  );
  const status = agents.length === 1 ? agents[0].status : null;
  setText(
    /** @type {Element} */ (line.querySelector('.working-announcement')),
    workingSentence(names) + (status ? ': ' + status : ''),
  );
}
// A line leaving outside a render fades, then goes while the reader keeps their place. Showing
// the line again before then keeps it.
/** @param {Chat} chat @param {HTMLElement} line @param {PaneName} prefix */
function fadeLine(chat, line, prefix) {
  const token = String(Date.now() + Math.random());
  line.dataset.leaving = token;
  chat.motion.fadeOut(line, () => {
    if (line.dataset.leaving !== token || !line.isConnected) return;
    keepReaderPlace(prefix)(() => line.remove());
  });
}
/**
 * Shows the line for these agents: the one showing, kept if it was leaving, else a new one that
 * rises in when animate is set.
 * @param {Chat} chat @param {HTMLElement} slot
 * @param {{ agents: WorkingAgent[], hold: Hold, animate: boolean, now: number, prefix: PaneName }} showing
 */
function showLine(chat, slot, { agents, hold, animate, now, prefix }) {
  const line = /** @type {HTMLElement | null} */ (slot.querySelector(':scope > .working-line'));
  if (line) {
    if (line.dataset.leaving) {
      delete line.dataset.leaving;
      chat.motion.stop(line);
    }
    fillLine(chat, line, { agents, now, prefix });
    return;
  }
  const added = workingLine();
  fillLine(chat, added, { agents, now, prefix });
  hold(() => slot.append(added));
  if (animate) chat.motion.surface(added);
}
// Takes the line away: at once, or after it fades when it may.
/**
 * @param {Chat} chat @param {HTMLElement} line
 * @param {{ atOnce: boolean, hold: Hold, prefix: PaneName }} leaving
 */
function dropLine(chat, line, { atOnce, hold, prefix }) {
  if (atOnce) {
    chat.motion.stop(line);
    hold(() => line.remove());
  } else if (!line.dataset.leaving) fadeLine(chat, line, prefix);
}
/**
 * Paints one pane's line. A render keeps the reader's place around its own changes, so there the
 * line changes at once; elsewhere a line arriving keeps the reader's place and one leaving fades
 * first. Another conversation's or thread's line goes at once. A line rises in only where it last
 * painted, and not from the first read.
 * @param {Chat} chat @param {PaneName} prefix
 * @param {{ agents: WorkingAgent[], key: string, render: boolean, quiet: boolean, now: number }} painting
 */
function paintLine(chat, prefix, { agents, key, render, quiet, now }) {
  const slot = $(SLOTS[prefix]),
    same = slot.dataset.thread === key,
    line = /** @type {HTMLElement | null} */ (slot.querySelector(':scope > .working-line')),
    hold = render ? applyNow : keepReaderPlace(prefix);
  slot.dataset.thread = key;
  if (agents.length) showLine(chat, slot, { agents, hold, animate: same && !quiet, now, prefix });
  else if (line) dropLine(chat, line, { atOnce: render || !same, hold, prefix });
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
/**
 * Paints the lines under both panes and the reply links' notes. render names the pane a render
 * just drew, whose line changes at once.
 * @param {Chat} chat @param {{ render?: PaneName | null, quiet?: boolean, now: number }} options
 */
function paintLines(chat, { render = null, quiet = false, now }) {
  const { state } = chat,
    shown = places(state, now),
    conversation = openConversation(state) || '';
  paintLine(chat, 'main', {
    agents: shown.main,
    key: conversation,
    render: render === 'main',
    quiet,
    now,
  });
  paintLine(chat, 'topic', {
    agents: shown.topic,
    key: openThread(state, conversation) || '',
    render: render === 'topic',
    quiet,
    now,
  });
  paintReplyLinks(chat, shown.links);
  return shown;
}
// A DM's heading says "Working…" while an agent works in it: beside the title, and on a phone
// under it in place of the subtitle.
/** @param {Chat} chat */
export function paintWorkingHeading({ state }, now = Date.now()) {
  const thread = state.threads.get(state.selected),
    working =
      viewingChat(state) &&
      thread?.kind === 'direct' &&
      workingIn(state, thread.id, now).length > 0;
  $('#thread-working').hidden = !working;
  $('#thread-summary').hidden = working;
}
// A DM row of mine shows "Working…" in place of its short time while its agent works there.
/**
 * @param {Chat} chat @param {HTMLElement} row
 * @param {{ thread: Thread | undefined, now?: number }} conversation
 */
export function paintWorkingRow({ state }, row, { thread, now = Date.now() }) {
  const working = rowWorking(state, thread, now),
    label = row.querySelector(':scope > .thread-working');
  row.classList.toggle('is-working', working);
  if (!working) label?.remove();
  else if (!label) {
    const added = shimmerText('thread-working', 'Working…'),
      when = row.querySelector(':scope > .thread-when');
    if (when) when.after(added);
    else row.append(added);
  }
}
/**
 * One timer while anything working shows: each second while a row shows its time at work, else
 * for when the first shown entry ends. With nothing showing there is no timer.
 * @param {Chat} chat @param {{ now: number, shown: Places }} showing
 */
function scheduleTick(chat, { now, shown }) {
  const { state } = chat,
    working = state.working;
  clearTimeout(working.timer);
  working.timer = null;
  const lines = [...shown.main, ...shown.topic],
    rows = [...state.threads.values()].flatMap((thread) => {
      const agent = rowWorking(state, thread, now) && directAgent(state, thread);
      return agent ? workingIn(state, thread.id, now).filter((item) => item.id === agent) : [];
    }),
    all = [...lines, ...[...shown.links.values()].flat(), ...rows];
  if (!all.length) return;
  const ends = Math.min(...all.map((agent) => agent.expiresAt)) - now,
    // The next whole second of the longest-running row's time at work.
    second = lines.length
      ? 1000 - ((now - Math.min(...lines.map((a) => a.pickedAt))) % 1000)
      : ends,
    delay = Math.min(ends, second);
  working.timer = setTimeout(
    () => {
      if (state.working !== working) return;
      working.timer = null;
      renderWorking(chat);
    },
    Math.max(0, delay) + 4,
  );
}
/**
 * Paints every place that shows who is working, drops entries that have ended and sets the timer.
 * @param {Chat} chat @param {{ quiet?: boolean }} [options] quiet: the first read, which shows
 *   who was already working without motion.
 */
export function renderWorking(chat, { quiet = false } = {}) {
  const { state } = chat,
    now = Date.now();
  for (const [id, agents] of state.working.threads) {
    const live = stillWorking(agents, now);
    if (live.length) state.working.threads.set(id, live);
    else state.working.threads.delete(id);
  }
  const shown = paintLines(chat, { quiet, now });
  paintWorkingHeading(chat, now);
  for (const row of /** @type {NodeListOf<HTMLElement>} Rows are buttons. */ (
    document.querySelectorAll('#dm-list > .thread-item')
  ))
    paintWorkingRow(chat, row, { thread: state.threads.get(row.dataset.id), now });
  scheduleTick(chat, { now, shown });
}
// After a render of a pane: the lines and reply links, with the timer they need.
/** @param {Chat} chat @param {PaneName} prefix */
export function renderWorkingLine(chat, prefix) {
  const now = Date.now();
  scheduleTick(chat, { now, shown: paintLines(chat, { render: prefix, now }) });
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
    if (state.working !== working || unauthorized(error)) return false;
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
