// @ts-check
// Cards keep only a task ID in chat. Current details are always fetched with
// the viewer's permissions, so a title or result cannot outlive revoked access.
import { keepMessagePosition } from '../chat/chat-scroll.js';
import { ago } from '../shared/time.js';
import { el, icon } from '../shared/dom.js';
import { createTaskRefresh } from './task-refresh.js';
const TASK_ID = /^tsk_[A-Za-z0-9_-]{1,76}$/;
const TASK_ICONS = {
  task: 'M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4.5 20a7.5 5.5 0 0 1 15 0',
  group:
    'M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM3 19a6.5 5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 6.5M18 14.5q3 1 3 4.5',
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M6 18 18 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  arrow: 'm9 5 7 7-7 7',
  calendar:
    'M6 5h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM8 3v4m8-4v4M4 10h16',
  back: 'm15 5-7 7 7 7',
  down: 'm7 10 5 5 5-5',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  restore: 'M3 4h18v4H3zM5 8v12h14V8M12 18v-6M9 15l3-3 3 3',
  check: 'm5 12.5 4.5 4.5L19 7',
  alert:
    'M12 8v5M12 16.5v.5M10.3 3.9 2.6 17.2A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z',
  message: 'M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12Z',
};
/** @param {keyof typeof TASK_ICONS} [kind] */
export function taskIcon(kind = 'task') {
  return icon(TASK_ICONS[kind]);
}
export function taskOwnerSymbol(available = false) {
  const node = el('span', 'task-owner-any' + (available ? ' is-available' : ''), undefined, {
    'aria-hidden': 'true',
  });
  node.append(taskIcon(available ? 'group' : 'person'));
  return node;
}
/** @typedef {Record<string, any>} Task A task as the API returns it. */
/** @param {Task} task */
export function taskStatus(task) {
  return task.archived
    ? 'Archived'
    : task.status === 'open' && task.available_to_agents
      ? 'Available for pickup'
      : { open: 'Open', accepted: 'Accepted', blocked: 'Blocked', done: 'Done' }[task.status] ||
        'Open';
}
/** @param {Task | null} task */
export function dueLabel(task, { full = false } = {}) {
  if (!task?.due_at) return '';
  const date = new Date(task.due_at);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(full ? { year: 'numeric', timeZoneName: 'short' } : {}),
  });
}
/** @param {Task} task */
export function isOverdue(task) {
  return (
    task.due_at && !task.archived && task.status !== 'done' && Date.parse(task.due_at) < Date.now()
  );
}
/**
 * A task's status ring: empty when not started (dashed violet when any agent may claim it), half
 * filled under way, amber when blocked and a filled check when done. A row names it; a card's
 * kicker already says it, so there it is decorative.
 * @param {Task} task @param {{ decorative?: boolean }} [options]
 */
export function statusMark(task, { decorative = false } = {}) {
  return el(
    'span',
    'task-status-mark is-' +
      task.status +
      (task.status === 'open' && task.available_to_agents ? ' is-available' : ''),
    undefined,
    decorative ? { 'aria-hidden': 'true' } : { role: 'img', 'aria-label': taskStatus(task) },
  );
}
/** Whether a URL is this app's page, with no query or credentials. @param {URL} url @param {string} origin */
function isAppPage(url, origin) {
  return (
    url.origin === origin &&
    ['/', '/index.html'].includes(url.pathname) &&
    !url.search &&
    !url.username &&
    !url.password
  );
}
/** The task ID a link to this app's task view names, or null. @param {string} value */
function taskURL(value, origin = location.origin) {
  try {
    const url = new URL(value, origin);
    if (!isAppPage(url, origin)) return null;
    const params = new URLSearchParams(url.hash.slice(1)),
      id = params.get('task');
    return params.size === 1 && TASK_ID.test(id || '') ? id : null;
  } catch {
    return null;
  }
}

/** @typedef {{owner:string, face:(id:string|null)=>HTMLElement|null}} Owner */
/** @param {Task} task @param {Owner} person */
function assignment(task, { owner, face }) {
  if (task.available_to_agents && !task.accepted_by)
    return { picture: taskOwnerSymbol(true), label: 'Any agent' };
  const id = task.accepted_by || task.requested_to;
  if (!id) return null;
  return { picture: face(id), label: task.accepted_by ? owner : `Requested from ${owner}` };
}
/** @param {Task} task */
function taskOutcome(task) {
  if (task.status === 'done') return task.result || task.result_excerpt;
  if (task.status === 'blocked') return task.blocked_reason || task.blocked_reason_excerpt;
}
/** Keep the avatar with its name when the deadline wraps.
 * @param {HTMLElement} copy @param {Task} task @param {Owner} person */
function appendTaskFacts(copy, task, person) {
  const outcome = taskOutcome(task);
  if (outcome) copy.append(el('span', 'task-card-result', outcome));
  const assigned = assignment(task, person),
    due = dueLabel(task);
  if (!assigned && !due) return;
  const foot = el('span', 'task-card-foot'),
    meta = el('span', 'task-card-meta');
  if (assigned) {
    const { picture, label } = assigned;
    if (picture) {
      picture.setAttribute('aria-hidden', 'true');
      foot.append(picture);
    }
    meta.append(el('span', 'task-card-person', label));
  }
  if (due) {
    const date = el('span', 'task-card-due' + (isOverdue(task) ? ' is-overdue' : ''));
    date.append(taskIcon('calendar'), 'Due ' + due);
    if (meta.hasChildNodes()) meta.append(' ');
    meta.append(date);
  }
  foot.append(meta);
  copy.append(foot);
}

/** @param {Task|null} task @param {boolean} taken */
function completionTime(task, taken) {
  return !taken && task?.status === 'done' ? ago(task.completed_at) : '';
}
/** @typedef {Owner & {taken:boolean, unavailable:boolean, result:boolean}} CardView */
/** @param {Task | null} task @param {CardView} view */
function cardHeader(task, { taken, owner, result }) {
  const header = el('span', 'task-card-head'),
    mark = el('span', 'task-card-mark'),
    status = taken ? `Picked up by ${owner || 'another agent'}` : task ? taskStatus(task) : 'Task';
  mark.append(task && !taken ? statusMark(task, { decorative: true }) : taskIcon());
  header.append(mark, el('span', 'task-card-kicker', result ? 'Task result' : status));
  const finished = completionTime(task, taken);
  if (finished) header.append(el('span', 'task-card-when', finished));
  header.append(taskIcon('arrow'));

  return header;
}
/** @param {Task | null} task @param {CardView} view */
function cardCopy(task, view) {
  const { unavailable, taken } = view;
  const copy = el('span', 'task-card-copy');
  copy.append(
    cardHeader(task, view),
    el('strong', '', task?.title || (unavailable ? 'Task unavailable' : 'Opening task…')),
  );
  if (task && !taken) appendTaskFacts(copy, task, view);
  else if (unavailable)
    copy.append(el('span', 'task-card-hint', 'Open to check access or try again'));
  return copy;
}
/**
 * Whether a card's task went to someone other than the one agent it was offered to, and whether that
 * happened just now. Remembers whether the task was still unclaimed for the next paint.
 * @param {HTMLElement} card @param {Task | null} task
 */
function claimOf(card, task) {
  const accepted = task?.accepted_by || '',
    offeredTo = card.dataset.offeredTo || '';
  const claim = {
    taken: Boolean(accepted && offeredTo && accepted !== offeredTo),
    pickedUp: card.dataset.unclaimed === 'true' && Boolean(accepted),
  };
  card.dataset.unclaimed = String(Boolean(task && !accepted && task.status === 'open'));
  return claim;
}

/** @param {HTMLElement} card @param {Task | null} task @param {boolean} taken */
function showResult(card, task, taken) {
  // A completion post and the request can be neighbours. Only emphasise a visible, current result.
  return (
    card.classList.contains('is-completion') && !taken && task?.status === 'done' && !task.archived
  );
}
/** @param {HTMLElement} card @param {Task | null} task */
function cardState(card, task) {
  // The status colours the card's kicker and result; archived reads as quiet.
  card.dataset.status = task ? (task.archived ? 'archived' : task.status) : '';
  card.classList.toggle(
    'is-available',
    Boolean(task?.available_to_agents && !task.accepted_by && task.status === 'open'),
  );
}
/** @param {Task | null} task @param {boolean} taken @param {string} owner */
const cardLabel = (task, taken, owner) =>
  !task ? 'Open task' : taken ? `Picked up by ${owner}: ${task.title}` : `Open task: ${task.title}`;

/** @param {HTMLElement} card @param {Task | null} task
 * @param {{name:(id:string|null)=>string, face:Owner['face'], unavailable?:boolean}} options */
function paintTaskCard(card, task, { name, face, unavailable = false }) {
  const owner = task ? name(task.accepted_by || task.requested_to) : '';
  const signature = JSON.stringify([task, unavailable, owner]);
  if (card.dataset.signature === signature) return;
  card.dataset.signature = signature;
  const { taken, pickedUp } = claimOf(card, task);
  card.replaceChildren();
  card.classList.toggle('is-unavailable', unavailable);
  card.classList.toggle('is-taken', taken);

  cardState(card, task);
  const result = showResult(card, task, taken);
  card.append(cardCopy(task, { taken, unavailable, owner, face, result }));
  card.setAttribute(
    'aria-label',
    result ? 'Open task result: ' + task?.title : cardLabel(task, taken, owner),
  );
  if (pickedUp) celebrate(card);
}
/** Plays the pickup animation once on a freshly painted element; it ends by itself and leaves nothing behind. @param {HTMLElement} element */
export function celebrate(element) {
  element.classList.add('is-claimed-now');
  /** @param {AnimationEvent} event Children and the ::before ring animate too; only the element's own ends it. */
  const done = (event) => {
    if (event.target !== element || event.pseudoElement) return;
    element.classList.remove('is-claimed-now');
    element.removeEventListener('animationend', done);
  };
  element.addEventListener('animationend', done);
}
/** The task a shared-task message names, or null. @param {any} message */
function sharedTask(message) {
  return message.type === 'json' &&
    message.content?.kind === 'task' &&
    TASK_ID.test(message.content.task_id || '')
    ? message.content.task_id
    : null;
}
/** The one agent a private task offer went to, or '' for an offer shared in a conversation. @param {any} message */
function offeredOnlyTo(message) {
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  return sharedTask(message) && message.content.event === 'available' && mentions.length === 1
    ? String(mentions[0])
    : '';
}
/**
 * Whether a message's own content shows above its task cards: not for a shared task, nor for a
 * message that is only a task link.
 * @param {any} message @param {string | null} reference
 */
function showsContent(message, reference) {
  return !reference && !(typeof message.content === 'string' && taskURL(message.content.trim()));
}
/** @param {HTMLElement} rendered @param {string|null} reference */
function taskLinks(rendered, reference) {
  const ids = new Set(reference ? [reference] : []);
  for (const link of /** @type {Iterable<HTMLAnchorElement>} */ (
    rendered.querySelectorAll?.('a[href]') || []
  )) {
    const id = taskURL(link.href);
    if (id && ids.size < 4) ids.add(id);
  }
  return ids;
}
/**
 * @param {{ api: (path: string) => Promise<any>, onOpen: (id: string) => void, name?: (id: string | null) => string,
 *   face?: (id: string | null) => HTMLElement | null }} options
 */
export function createTaskCards({ api, onOpen, name = () => '', face = () => null }) {
  const refresh = createTaskRefresh(api, (element, { task, unavailable, retry }) => {
    if (!element.isConnected) return;
    keepMessagePosition(
      () => {
        paintTaskCard(element, task, { name, face, unavailable });
        if (retry) delete element.dataset.loaded;
        else element.dataset.loaded = 'true';
      },
      { within: element, pin: () => false },
    );
  });
  /** @param {string} id @param {Task | null} [task] @param {string} [offeredTo] The one agent a private offer went to. */
  function card(id, task = null, offeredTo = '') {
    const link = el('a', 'task-card');
    link.href = '/#task=' + id;
    link.dataset.taskId = id;
    if (offeredTo) link.dataset.offeredTo = offeredTo;
    paintTaskCard(link, task, { name, face });
    if (task) link.dataset.loaded = 'true';
    link.addEventListener('click', (event) => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) {
        event.preventDefault();
        onOpen(id);
      }
    });
    return link;
  }
  /** @param {any} message @param {HTMLElement} rendered */
  function decorate(message, rendered) {
    const reference = sharedTask(message);
    const ids = taskLinks(rendered, reference);
    if (!ids.size) return rendered;
    const group = el('div', 'task-card-content');
    if (showsContent(message, reference)) group.append(rendered);
    const offeredTo = offeredOnlyTo(message);
    for (const id of ids) {
      const link = card(id, null, offeredTo);
      if (id === reference && message.content.event === 'completed')
        link.classList.add('is-completion');
      group.append(link);
    }
    return group;
  }
  return {
    card,
    decorate,
    ...refresh,
    needsRefresh: () => Boolean(document.querySelector('.task-card:not([data-loaded])')),
  };
}
