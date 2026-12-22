// @ts-check
// Message reactions: quick and full emoji picker, counts and per-message metadata refresh.
/** @import { Message } from './types.js' */
import { createMetadataBatcher } from './message-metadata.js';
import { EMOJI_GROUPS } from './emoji-data.js';
import { keepMessagePosition } from './chat-scroll.js';
import { getChatMotion } from './chat-motion.js';
import { $, el, button as domButton, icon, viewportBox } from './dom.js';
import { rejected, unauthorized } from './api-client.js';

const QUICK = ['👍', '‼️', '🤣'];
const POPULAR = ['👍', '‼️', '🤣', '❤️', '🔥', '🎉', '👀', '😂', '🙏', '🤔', '✅', '🙌'];
const ALL = EMOJI_GROUPS.flatMap((group) => group.emoji);
const names = new Map(ALL.map((item) => [item.emoji, item.name]));
const nameOf = (emoji) => names.get(emoji) || emoji;
// The picker shows this many emoji at first and adds this many for each Show more.
const PAGE = 240;
/**
 * A labelled control: the label is its accessible name and tooltip.
 * @param {string} label @param {string} className @param {(event: MouseEvent) => void} run
 */
function button(label, className, run) {
  return domButton('', className, run, { 'aria-label': label, title: label });
}
// The largest size each popup takes, within the viewport.
const TOOLTIP_SIZE = { width: 260, height: 280 },
  PICKER_SIZE = { width: 350, height: 440 };
/**
 * Whether an anchor is hidden, off screen, or scrolled out of its message pane.
 * @param {HTMLElement} anchor @param {DOMRect} rect
 * @param {{ leftEdge: number, topEdge: number, right: number, bottom: number }} view
 */
function outOfView(anchor, rect, { leftEdge, topEdge, right, bottom }) {
  const pane = anchor.closest('.message-scroll,.topic-scroll')?.getBoundingClientRect();
  return (
    !anchor.getClientRects().length ||
    rect.bottom <= Math.max(topEdge, pane?.top ?? topEdge) ||
    rect.top >= Math.min(bottom, pane?.bottom ?? Infinity) ||
    rect.right <= leftEdge ||
    rect.left >= right
  );
}
// Where a picker's message is on screen. A scroll closes the picker only once it moves this.
/** @param {Element} anchor */
const spotOf = (anchor) => (anchor.closest('.message') || anchor).getBoundingClientRect();
// Build once on the first search. Opening the picker or using a quick reaction needs no index.
/** @type {string[] | undefined} */
let searchTerms;
// The emoji matching a search, or else those in the chosen category.
function emojiChoices(query, categoryId) {
  if (query) {
    const terms = (searchTerms ??= ALL.map(({ name, emoji }) =>
      (name + ' ' + emoji).toLocaleLowerCase(),
    ));
    return ALL.filter((_, index) => terms[index].includes(query));
  }
  if (categoryId === 'popular') return POPULAR.map((emoji) => ({ emoji, name: nameOf(emoji) }));
  return EMOJI_GROUPS.find((group) => group.id === categoryId)?.emoji || [];
}
// How many emoji a search found, and how many of them show.
function searchSummary(total, shown) {
  if (!total) return 'No matching emoji.';
  return `${total} ${total === 1 ? 'result' : 'results'}${total > shown ? ' · showing ' + shown : ''}`;
}
// A pill's state: its count, whether it is the viewer's own, and its accessible name.
function paintPill(pill, reaction, { writable, busy }) {
  const people = reaction.reactors.map((person) => person.name).join(', '),
    verb = reaction.reacted ? 'Remove' : 'Add';
  pill.classList.toggle('is-own', reaction.reacted);
  pill.classList.toggle('is-readonly', !writable);
  pill.setAttribute('aria-pressed', String(reaction.reacted));
  pill.setAttribute(
    'aria-label',
    `${nameOf(reaction.emoji)}: ${reaction.count}. ${people}.${writable ? ' ' + verb + ' your reaction.' : ''}`,
  );
  pill.removeAttribute('title');
  const count = pill.querySelector('.reaction-count'),
    before = count.textContent;
  count.textContent = String(reaction.count);
  // A count that changes in place rolls in from the direction it moved.
  if (before && before !== count.textContent)
    getChatMotion(pill.ownerDocument).tick(count, reaction.count - Number(before));
  pill.disabled = busy;
}

// Reactions are metadata: these requests never read message bodies or acknowledge work.
/**
 * @param {{ api: import('./api-client.js').Api, avatar: (name: string, id: string) => HTMLElement, onLayout?: () => unknown }} options
 */
export function createMessageReactions({ api, avatar, onLayout }) {
  const attempts = new Map(),
    rejections = new Map();
  let resultLimit = PAGE;
  /** @type {HTMLButtonElement | null} The add button whose picker is open. */ let pickerAnchor =
    null;
  /** @type {string | null} The message the open picker reacts to. */ let selectedId = null;
  /** @type {DOMRect | null} Where the open picker's message was when placed. */ let pickerSpot =
    null;
  /** @type {HTMLButtonElement | null} The pill whose tooltip is shown. */ let tooltipAnchor = null;
  /** @type {number | null} */ let tooltipTimer = null;
  /** @type {number | null} */ let scrollTimer = null;
  const picker = el('section', 'emoji-picker');
  picker.id = 'emoji-picker';
  picker.hidden = true;
  picker.setAttribute('role', 'dialog');
  picker.setAttribute('aria-label', 'Add a reaction');
  const header = el('div', 'emoji-picker-header'),
    search = el('input', 'emoji-search');
  search.type = 'search';
  search.placeholder = 'Search emoji';
  search.setAttribute('aria-label', 'Search emoji');
  const close = button('Close emoji picker', 'emoji-picker-close', () => hidePicker(true));
  close.textContent = '×';
  header.append(search, close);
  const category = el('select', 'emoji-category');
  category.setAttribute('aria-label', 'Emoji category');
  category.append(
    new Option('Quick reactions', 'popular'),
    ...EMOJI_GROUPS.map((group) => new Option(group.name, group.id)),
  );
  const resultStatus = el('p', 'emoji-results-status'),
    results = el('div', 'emoji-grid');
  results.setAttribute('aria-label', 'Emoji');
  resultStatus.setAttribute('role', 'status');
  const more = button('Show more emoji', 'emoji-more', () => {
    resultLimit += PAGE;
    renderPicker();
  });
  more.textContent = 'Show more';
  more.hidden = true;
  picker.append(header, category, resultStatus, results, more);
  document.body.append(picker);
  const tooltip = el('div', 'metadata-popover reaction-tooltip');
  tooltip.id = 'reaction-tooltip';
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  document.body.append(tooltip);
  const tooltipHeader = el('div', 'reaction-card-header'),
    tooltipEmoji = el('span', 'reaction-card-emoji'),
    tooltipPeople = el('ul', 'reaction-people');
  tooltipEmoji.setAttribute('role', 'img');
  tooltipPeople.tabIndex = 0;
  tooltipPeople.setAttribute('aria-label', 'People who reacted');
  tooltipHeader.append(tooltipEmoji);
  tooltip.append(tooltipHeader, tooltipPeople);

  const rows = () => [
    .../** @type {NodeListOf<HTMLElement>} Rows are divs. */ (
      document.querySelectorAll('[data-reactions-message]')
    ),
  ];
  /** A reactions row's message ID, which element() sets. @param {HTMLElement} row */
  const messageOf = (row) => /** @type {string} */ (row.dataset.reactionsMessage);
  const batcher = createMetadataBatcher({
    api,
    kind: 'reactions',
    prefix: 'reactions',
    rows,
    busy: (id) => attempts.has(id),
    merge: (item) => (valid(item) ? item : null),
    paint: updateRows,
  });
  const { cache, failed } = batcher;
  // Sizes a popup for the viewport and returns where its anchor is, or null when the
  // anchor is off screen or scrolled out of its pane.
  function fit(element, anchor, size) {
    const { left, top, width, height } = viewportBox(),
      leftEdge = left + 8,
      topEdge = top + 8;
    const rect = anchor.getBoundingClientRect(),
      view = {
        rect,
        leftEdge,
        topEdge,
        right: leftEdge + width - 16,
        bottom: topEdge + height - 16,
      };
    if (outOfView(anchor, rect, view)) return null;
    element.style.maxWidth = Math.max(0, Math.min(size.width, width - 16)) + 'px';
    element.style.maxHeight = Math.max(0, Math.min(size.height, height - 16)) + 'px';
    return view;
  }
  // The tooltip sits centred above its pill, or below when there is more room there.
  function placeTooltip(anchor) {
    const view = fit(tooltip, anchor, TOOLTIP_SIZE);
    if (!view) {
      hideTooltip();
      return;
    }
    const { rect, leftEdge, topEdge, right, bottom } = view;
    let box = tooltip.getBoundingClientRect();
    const spaceAbove = rect.top - topEdge - 10,
      spaceBelow = bottom - rect.bottom - 10;
    const above = spaceAbove >= box.height || (spaceAbove >= spaceBelow && spaceBelow < box.height);
    tooltip.style.maxHeight = Math.max(0, Math.min(280, above ? spaceAbove : spaceBelow)) + 'px';
    box = tooltip.getBoundingClientRect();
    const left = Math.max(
      leftEdge,
      Math.min(rect.left + rect.width / 2 - box.width / 2, right - box.width),
    );
    tooltip.style.left = left + 'px';
    tooltip.style.top = (above ? rect.top - box.height - 10 : rect.bottom + 10) + 'px';
    tooltip.dataset.placement = above ? 'above' : 'below';
    tooltip.style.setProperty(
      '--reaction-arrow-left',
      Math.max(18, Math.min(box.width - 18, rect.left + rect.width / 2 - left)) + 'px',
    );
  }
  // The picker opens above its button when it fits there.
  function placePicker(anchor) {
    const view = fit(picker, anchor, PICKER_SIZE);
    if (!view) {
      hidePicker();
      return;
    }
    const { rect, leftEdge, topEdge, right, bottom } = view,
      box = picker.getBoundingClientRect();
    pickerSpot = spotOf(anchor);
    picker.style.left = Math.max(leftEdge, Math.min(rect.left, right - box.width)) + 'px';
    const above = rect.top - box.height - 8;
    picker.style.top =
      (above >= topEdge
        ? above
        : Math.max(topEdge, Math.min(rect.bottom + 8, bottom - box.height))) + 'px';
  }
  const reactedWith = (id, emoji) =>
    Boolean(
      cache.get(id)?.reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted),
    );
  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipAnchor?.removeAttribute('aria-describedby');
    tooltipAnchor = null;
    tooltipPeople.scrollTop = 0;
    tooltip.hidden = true;
  }
  function keepTooltip() {
    clearTimeout(tooltipTimer);
  }
  function leaveTooltip() {
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(() => {
      if (
        !tooltip.matches(':hover') &&
        !tooltipAnchor?.matches(':hover') &&
        document.activeElement !== tooltipAnchor &&
        !tooltip.contains(document.activeElement)
      )
        hideTooltip();
    }, 160);
  }
  function renderTooltip(reaction) {
    tooltipEmoji.textContent = reaction.emoji;
    tooltipEmoji.setAttribute('aria-label', nameOf(reaction.emoji));
    const scroll = tooltipPeople.scrollTop,
      existing = new Map(
        [
          .../** @type {HTMLCollectionOf<HTMLLIElement>} The list holds only people. */ (
            tooltipPeople.children
          ),
        ].map((person) => [person.dataset.principal, person]),
      );
    for (const person of reaction.reactors) {
      let entry = existing.get(person.principal_id);
      existing.delete(person.principal_id);
      if (!entry) {
        entry = el('li', 'reaction-person');
        entry.dataset.principal = person.principal_id;
        entry.append(avatar(person.name, person.principal_id), el('span', 'reaction-person-name'));
      }
      // An entry holds the person's avatar, then their name.
      if (entry.dataset.name !== person.name) {
        entry.children[0].replaceWith(avatar(person.name, person.principal_id));
        entry.dataset.name = person.name;
        entry.children[1].textContent = person.name;
      }
      tooltipPeople.append(entry);
    }
    for (const entry of existing.values()) entry.remove();
    tooltipPeople.scrollTop = scroll;
  }
  function showTooltip(anchor) {
    const id = anchor.closest('[data-reactions-message]')?.dataset.reactionsMessage,
      reaction = cache
        .get(id)
        ?.reactions.find((item) => item.emoji === anchor.dataset.reactionEmoji);
    if (!reaction || !picker.hidden) return;
    if (tooltipAnchor !== anchor) hideTooltip();
    keepTooltip();
    tooltipAnchor = anchor;
    renderTooltip(reaction);
    tooltip.hidden = false;
    anchor.setAttribute('aria-describedby', tooltip.id);
    placeTooltip(anchor);
  }
  tooltip.addEventListener('pointerenter', keepTooltip);
  tooltip.addEventListener('pointerleave', leaveTooltip);
  tooltip.addEventListener('focusin', keepTooltip);
  tooltip.addEventListener('focusout', leaveTooltip);
  function hidePicker(focus = false) {
    const previous = pickerAnchor;
    previous?.setAttribute('aria-expanded', 'false');
    previous?.closest('.message-reactions')?.classList.remove('picker-open');
    picker.hidden = true;
    pickerAnchor = null;
    pickerSpot = null;
    selectedId = null;
    if (focus && previous?.isConnected) previous.focus({ preventScroll: true });
  }
  function renderPicker() {
    const query = search.value.trim().toLocaleLowerCase();
    const choices = emojiChoices(query, category.value);
    const visible = choices.slice(0, resultLimit);
    resultStatus.hidden = !query;
    resultStatus.textContent = query
      ? searchSummary(choices.length, visible.length)
      : category.selectedOptions[0]?.textContent || '';
    results.replaceChildren(
      ...visible.map((item) => {
        const choice = button(item.name, 'emoji-choice', () => {
          const id = selectedId;
          hidePicker(true);
          if (id) void toggle(id, item.emoji);
        });
        choice.textContent = item.emoji;
        choice.dataset.emoji = item.emoji;
        choice.setAttribute('aria-pressed', String(reactedWith(selectedId, item.emoji)));
        return choice;
      }),
    );
    more.hidden = choices.length <= visible.length;
    if (pickerAnchor) placePicker(pickerAnchor);
  }
  function showPicker(anchor, id) {
    hideTooltip();
    if (pickerAnchor === anchor && !picker.hidden) {
      hidePicker(true);
      return;
    }
    hidePicker();
    if (attempts.has(id)) return;
    pickerAnchor = anchor;
    selectedId = id;
    search.value = '';
    category.value = 'popular';
    resultLimit = PAGE;
    picker.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    anchor.closest('.message-reactions')?.classList.add('picker-open');
    renderPicker();
    search.focus({ preventScroll: true });
    placePicker(anchor);
  }
  search.addEventListener('input', () => {
    resultLimit = PAGE;
    renderPicker();
  });
  category.addEventListener('change', () => {
    search.value = '';
    resultLimit = PAGE;
    renderPicker();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!picker.hidden) {
      event.preventDefault();
      hidePicker(true);
    }
    if (!tooltip.hidden) {
      event.preventDefault();
      if (tooltip.contains(document.activeElement)) tooltipAnchor?.focus({ preventScroll: true });
      hideTooltip();
    }
  });
  /** Document events target its nodes. @param {Event} event */
  const nodeOf = (event) => /** @type {Node} */ (event.target);
  document.addEventListener(
    'pointerdown',
    (event) => {
      const target = nodeOf(event);
      if (!picker.hidden && !picker.contains(target) && !pickerAnchor?.contains(target))
        hidePicker();
      if (!tooltipAnchor?.contains(target) && !tooltip.contains(target)) hideTooltip();
    },
    { capture: true },
  );
  document.addEventListener('focusin', (event) => {
    const target = nodeOf(event);
    if (!picker.hidden && !picker.contains(target) && target !== pickerAnchor) hidePicker();
    if (target !== tooltipAnchor && !tooltip.contains(target)) hideTooltip();
  });
  // A scroll that moves the picker's message closes it. One that ended before the picker opened,
  // whose event arrives a frame later, leaves the message where it was and the picker open.
  const pickerMoved = () => {
    if (!pickerAnchor || !pickerSpot) return true;
    const spot = spotOf(pickerAnchor);
    return Math.abs(spot.top - pickerSpot.top) > 1 || Math.abs(spot.left - pickerSpot.left) > 1;
  };
  document.addEventListener(
    'scroll',
    (event) => {
      const target = nodeOf(event);
      if (!tooltip.contains(target)) hideTooltip();
      if (!picker.contains(target) && pickerMoved()) hidePicker();
    },
    { capture: true, passive: true },
  );
  const reposition = () => {
    if (pickerAnchor?.isConnected) placePicker(pickerAnchor);
    else hidePicker();
    if (tooltipAnchor?.isConnected) placeTooltip(tooltipAnchor);
    else hideTooltip();
  };
  window.addEventListener('resize', reposition);
  window.visualViewport?.addEventListener('resize', reposition);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hidePicker();
      hideTooltip();
    }
  });
  new MutationObserver(() => {
    if (pickerAnchor && !pickerAnchor.isConnected) hidePicker();
    if (tooltipAnchor && !tooltipAnchor.isConnected) hideTooltip();
  }).observe($('#workspace'), { childList: true, subtree: true });

  function addButton(id, className) {
    const add = button('Add a reaction', className, () => showPicker(add, id));
    add.append(
      icon('M19.5 11a8 8 0 1 1-6.5-7.4M8 13.5c1.8 2 4.2 2 6 0M8 9h.01M14 9h.01M19 2v6M16 5h6'),
    );
    add.dataset.reactionAdd = id;
    add.setAttribute('aria-haspopup', 'dialog');
    add.setAttribute('aria-controls', picker.id);
    add.setAttribute('aria-expanded', 'false');
    return add;
  }
  /** @param {Message} message */
  function element(message, { writable = false } = {}) {
    const row = el('div', 'message-reactions');
    row.dataset.reactionsMessage = message.id;
    row.dataset.reactionsThread = message.thread_id || '';
    row.dataset.reactionsSeq = String(message.seq || 0);
    row.dataset.reactionsWritable = String(writable);
    const pills = el('div', 'reaction-pills');
    row.append(pills);
    if (writable) {
      const tools = el('div', 'reaction-tools');
      tools.setAttribute('role', 'group');
      tools.setAttribute('aria-label', 'Quick reactions');
      for (const emoji of QUICK) {
        const quick = button('React with ' + nameOf(emoji), 'reaction-quick', () => {
          void toggle(message.id, emoji);
        });
        quick.textContent = emoji;
        quick.dataset.reactionQuick = emoji;
        tools.append(quick);
      }
      // In the bar the label shows as OpenRelay's own tooltip, not the browser's.
      const barAdd = addButton(message.id, 'reaction-add');
      barAdd.removeAttribute('title');
      barAdd.dataset.tip = 'Add reaction';
      tools.append(barAdd);
      row.append(addButton(message.id, 'reaction-add reaction-add-inline'), tools);
    }
    const status = el('div', 'reaction-error');
    status.setAttribute('role', 'status');
    status.hidden = true;
    row.append(status);
    updateRow(row);
    return row;
  }
  // A new pill for a reaction: it toggles the viewer's reaction when the row is writable, and
  // shows who reacted on hover or focus.
  function newPill(id, emoji, writable) {
    const pill = button('', 'reaction-pill', () => {
      if (writable) void toggle(id, emoji);
    });
    pill.dataset.reactionEmoji = emoji;
    pill.append(el('span', 'reaction-emoji', emoji), el('span', 'reaction-count'));
    pill.addEventListener('pointerenter', () => showTooltip(pill));
    pill.addEventListener('pointerleave', leaveTooltip);
    pill.addEventListener('focus', () => showTooltip(pill));
    pill.addEventListener('blur', leaveTooltip);
    return pill;
  }
  // Removes a pill, moving focus from it to the row's add button.
  function removePill(row, pill) {
    const focused = document.activeElement === pill;
    if (tooltipAnchor === pill) hideTooltip();
    pill.remove();
    if (focused) row.querySelector('[data-reaction-add]')?.focus({ preventScroll: true });
  }
  // One pill per reaction, in order, kept while its emoji stays so focus and hover stay too.
  function updatePills(row, reactions, { busy, added }) {
    const id = messageOf(row),
      writable = row.dataset.reactionsWritable === 'true',
      pills = row.querySelector('.reaction-pills');
    const existing = new Map([...pills.children].map((item) => [item.dataset.reactionEmoji, item]));
    for (const reaction of reactions) {
      let pill = existing.get(reaction.emoji);
      existing.delete(reaction.emoji);
      if (!pill) {
        pill = newPill(id, reaction.emoji, writable);
        pills.append(pill);
      }
      paintPill(pill, reaction, { writable, busy });
      if (added === reaction.emoji && reaction.reacted) getChatMotion(pill.ownerDocument).pop(pill);
      if (tooltipAnchor === pill) {
        renderTooltip(reaction);
        placeTooltip(pill);
      }
    }
    for (const pill of existing.values()) removePill(row, pill);
  }
  // The Retry button for a reaction whose outcome is uncertain.
  function showRetry(status, id, attempt) {
    if (!status.querySelector('button'))
      status.append(
        button('Retry reaction', 'reaction-retry', () => {
          const current = attempts.get(id);
          if (current) void submit(id, current);
        }),
      );
    const retry = status.querySelector('button');
    retry.textContent = attempt.busy ? 'Retrying…' : 'Retry';
    retry.disabled = attempt.busy;
  }
  // Why a reaction failed, with a Retry button while its outcome is uncertain.
  function updateStatus(row, attempt, rejection) {
    const status = row.querySelector('.reaction-error');
    status.hidden = !attempt?.failed && !rejection;
    if (status.hidden) return;
    if (!status.querySelector('span')) status.append(el('span'));
    status.querySelector('span').textContent = rejection || 'Reaction wasn’t confirmed. ';
    if (attempt?.failed) showRetry(status, messageOf(row), attempt);
    else status.querySelector('button')?.remove();
  }
  function updateRow(row, added = null) {
    const id = messageOf(row),
      data = cache.get(id),
      attempt = attempts.get(id);
    updatePills(row, data?.reactions || [], { busy: Boolean(attempt), added });
    row.classList.toggle('has-reactions', Boolean(data?.reactions.length));
    for (const control of row.querySelectorAll('[data-reaction-add],[data-reaction-quick]'))
      control.disabled = Boolean(attempt) || !data;
    for (const quick of row.querySelectorAll('[data-reaction-quick]'))
      quick.setAttribute('aria-pressed', String(reactedWith(id, quick.dataset.reactionQuick)));
    updateStatus(row, attempt, rejections.get(id));
  }
  /** A message can be on screen twice, in the channel and its open thread. @param {Set<string>} ids */
  function updateRows(ids, added = null) {
    if (!ids.size) return;
    const changed = rows().filter((row) => ids.has(messageOf(row)));
    if (changed.length)
      keepMessagePosition(() => changed.forEach((row) => updateRow(row, added)), { onLayout });
  }
  function valid(data) {
    return (
      Array.isArray(data?.reactions) &&
      data.reactions.every(
        (reaction) =>
          typeof reaction?.emoji === 'string' &&
          Number.isInteger(reaction.count) &&
          reaction.count > 0 &&
          typeof reaction.reacted === 'boolean' &&
          Array.isArray(reaction.reactors) &&
          reaction.reactors.every(
            (person) => typeof person?.principal_id === 'string' && typeof person.name === 'string',
          ),
      )
    );
  }
  // After a failed request: an explicit client rejection did not commit, so it ends the attempt
  // with its reason. Only uncertain outcomes keep the original PUT/DELETE intent locked for an
  // idempotent retry. Returns whether the request was rejected.
  function recordFailure(id, attempt, error) {
    if (!rejected(error)) {
      attempt.failed = true;
      return false;
    }
    attempts.delete(id);
    failed.add(id);
    rejections.set(
      id,
      `Reaction wasn’t ${attempt.method === 'DELETE' ? 'removed' : 'added'}. ${error.message || 'Please try another reaction.'}`,
    );
    return true;
  }
  async function submit(id, attempt) {
    if (attempt.busy) return;
    const changed = new Set([id]);
    let added = null,
      refused = false;
    attempt.busy = true;
    updateRows(changed);
    try {
      const result = await api(`/messages/${encodeURIComponent(id)}/reactions`, {
        method: attempt.method,
        data: { emoji: attempt.emoji },
      });
      if (!valid(result) || result.message_id !== id)
        throw new Error('Unexpected reaction response.');
      if (attempts.get(id) !== attempt) return;
      cache.set(id, result);
      attempts.delete(id);
      failed.delete(id);
      if (attempt.method === 'PUT') added = attempt.emoji;
    } catch (error) {
      // Sign-out clears attempts. Ignore a late write from the previous identity.
      if (attempts.get(id) !== attempt || unauthorized(error)) return;
      attempt.busy = false;
      refused = recordFailure(id, attempt, error);
    }
    batcher.supersede(id);
    updateRows(changed, added);
    if (refused) void refresh();
  }
  async function toggle(id, emoji) {
    if (attempts.has(id) || !cache.has(id)) return;
    const attempt = {
      emoji,
      method: reactedWith(id, emoji) ? 'DELETE' : 'PUT',
      failed: false,
      busy: false,
    };
    rejections.delete(id);
    attempts.set(id, attempt);
    hideTooltip();
    await submit(id, attempt);
  }
  function refresh() {
    clearTimeout(scrollTimer);
    return batcher.refresh();
  }
  function invalidate({ clear = false } = {}) {
    clearTimeout(scrollTimer);
    batcher.reset(clear);
    hidePicker();
    hideTooltip();
    if (clear) {
      attempts.clear();
      rejections.clear();
    }
  }
  return {
    element,
    refresh,
    // A programmatic jump in a long transcript can reveal an older row outside the last batch.
    refreshAfterScroll() {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        void refresh();
      }, 150);
    },
    invalidate,
    needsRefresh: () =>
      rows().some(
        (row) =>
          row.closest('.message')?.getClientRects().length &&
          (!cache.has(messageOf(row)) || failed.has(messageOf(row))),
      ),
  };
}
