// @ts-check
// The reader's place in each transcript: reading and restoring a scroll anchor (the first row in
// view and its offset), pinning to the end, keeping the place through a change outside a render,
// the channel's place while a reply thread is open, and scrolling one pane to a message without
// moving the page.
/** @import { Anchor, Chat, ChatState, FeedPosition } from './chat-state.js' */
import { hasTranscriptInteraction } from './chat-motion.js';
import { PANES, stillOpen } from './chat-state.js';
import { METADATA_BATCH_SIZE } from '../messages/message-metadata.js';
import { highlightMessage, setArrivalPill } from './chat-feedback.js';
import { $$, $ } from '../shared/dom.js';
import { messageRow } from './chat-dom.js';

// Transcript rows stack in document order. Seek to the first one whose bottom
// crosses the pane's top without measuring every older message.
/** @param {NodeListOf<HTMLElement>} rows @param {number} top */
export function firstRowBelow(rows, top) {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid].getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** @param {Element} pane @param {string} selector @param {string|null} [preferredId] */
function firstVisible(pane, selector, preferredId) {
  const { top, bottom } = pane.getBoundingClientRect();
  const preferred = preferredId && messageRow(pane, preferredId, selector);
  if (preferred instanceof HTMLElement) {
    // Keep the discussion the user opened in place when earlier messages rewrap.
    const y = preferred.getBoundingClientRect().top;
    if (y >= top && y < bottom) return { row: preferred, offset: y - top };
  }
  const rows = $$(selector, pane);
  const row = rows[firstRowBelow(rows, top)];
  return row ? { row, offset: row.getBoundingClientRect().top - top } : { row: null, offset: 0 };
}
// A pinned transcript never restores a row, so skip the walk through its history.
/** @param {Element} container @param {string} selector
 * @param {{pin?:boolean, atEnd?:boolean, preferredId?:string|null}} options @returns {FeedPosition} */
export function readPosition(container, selector, { pin, atEnd, preferredId } = {}) {
  if (pin || ((atEnd ?? nearBottom(container)) && !hasTranscriptInteraction(container)))
    return { pinned: true };
  const { row, offset } = firstVisible(container, selector, preferredId);
  return {
    pinned: false,
    anchor: { id: row?.dataset.message, offset, scroll: container.scrollTop },
  };
}
// A short channel transcript rests on the composer: its column's auto top margin takes the spare
// height, so a row added below lifts the rows above it. A reader holding their place keeps it:
// a lift that scrolling cannot undo is held as a fixed top margin until a render pinned to the end
// lets the column rest on the composer again.
/** @param {Element} container */
function restingColumn(container) {
  const column = container.querySelector(':scope > .message-column');
  return column instanceof HTMLElement ? column : null;
}
/** @param {Element} container @param {Anchor} anchor */
function restoreAnchor(container, anchor) {
  const column = restingColumn(container);
  column?.style.removeProperty('margin-top');
  const element = anchor.id && messageRow(container, anchor.id);
  if (!element) {
    container.scrollTop = anchor.scroll;
    return;
  }
  const drift = () =>
    element.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
  container.scrollTop += drift();
  if (!column || drift() > -0.5) return;
  // Layout works in 1/64px, so a second pass removes what the first one rounded away.
  let held = parseFloat(getComputedStyle(column).marginTop);
  for (let pass = 0; pass < 2 && Math.abs(drift()) > 0.001; pass++) {
    held -= drift();
    column.style.marginTop = Math.round(held * 64) / 64 + 'px';
  }
}
/** @param {Element} container */
export function nearBottom(container) {
  return container.scrollHeight - container.scrollTop - container.clientHeight < 96;
}
// More than about a screen above the end, where the jump control offers a way back.
/** @param {Element} container */
export function farFromEnd(container) {
  return (
    container.clientHeight > 0 &&
    container.scrollHeight - container.scrollTop - container.clientHeight > container.clientHeight
  );
}
// Scrolls a transcript to its end: smoothly, or at once under reduced motion.
/** @param {Element} container @param {boolean} smooth */
export function scrollToEnd(container, smooth) {
  container.scrollTo({ top: container.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}
// Settles a transcript after a render: pinned to its end, else back at its anchor.
/** @param {Element} container @param {FeedPosition} position */
export function finishScroll(container, position) {
  if (position.pinned) {
    restingColumn(container)?.style.removeProperty('margin-top');
    container.scrollTop = container.scrollHeight;
  } else restoreAnchor(container, position.anchor);
}
// Changes a transcript's content outside a render without moving its reader, as quiet metadata
// does: a reader right at the end stays there, anyone else keeps the first row in view where it
// was, held by the same rule as a render. A hidden transcript just changes.
/** @param {Element} container @param {string} selector @param {() => void} change */
export function keepPlace(container, selector, change) {
  if (!container.getClientRects().length) {
    change();
    return;
  }
  const position = readPosition(container, selector, {
    atEnd: container.scrollHeight - container.scrollTop - container.clientHeight <= 2,
  });
  change();
  finishScroll(container, position);
}
// Reactions and unread markers can change both panes at once. Measure them before
// painting, then restore the same live rows. Full renders use IDs instead (readPosition).
/**
 * @param {() => void} paint
 * @param {{within?: Element, pin?: (distance:number) => boolean, onLayout?: () => unknown}} options
 */
export function keepMessagePosition(
  paint,
  { within, pin = (distance) => distance <= 2, onLayout } = {},
) {
  const selector = '.message-scroll,.topic-scroll';
  const panes = within ? [within.closest(selector)] : [...document.querySelectorAll(selector)];
  const anchors = panes.flatMap((pane) => {
    if (!pane?.getClientRects().length) return [];
    const height = pane.scrollHeight;
    const pinned =
      pin(height - pane.scrollTop - pane.clientHeight) && !hasTranscriptInteraction(pane);
    const anchor = pinned ? { row: null, offset: 0 } : firstVisible(pane, '.message');
    return [{ pane, height, pinned, ...anchor }];
  });
  paint();
  for (const { pane, row, pinned, offset } of anchors) {
    if (pinned) pane.scrollTop = pane.scrollHeight;
    else if (row?.isConnected)
      pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - offset;
  }
  if (onLayout && anchors.some(({ pane, height }) => pane.scrollHeight !== height)) onLayout();
}
// A side thread changes the channel width. Capture before that reflow, and keep
// the last visible position while the channel is hidden on a narrow screen.
/** @param {ChatState} state @param {string | null} [preferredId] @returns {FeedPosition | undefined} */
export function captureFeedPosition(state, preferredId = null) {
  const scroll = $('#message-scroll');
  if (!scroll.getClientRects().length) return state.branch?.channelPosition;
  return readPosition(scroll, '.topic-entry', { preferredId });
}
// While a reply thread is open, remembers the channel's place for when it closes.
/** @param {ChatState} state */
export function rememberChannel(state) {
  if (state.branch) state.branch.channelPosition = captureFeedPosition(state);
}
// A jump can precede both the scroll event and the first resize after the mobile drawer
// closes. Remember the new position immediately so the old conversation's end pin cannot win.
/** @type {WeakSet<Element>} */
const readingHistory = new WeakSet();
/** @param {Element} scroll */
function rememberEndPin(scroll) {
  if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2)
    readingHistory.delete(scroll);
  else readingHistory.add(scroll);
}

/** @param {Element | null} element */
export function revealUnread(element) {
  if (!element) return;
  const scroll = element.closest('.message-scroll,.topic-scroll');
  if (!scroll) return;
  // Scroll only the message pane, to the start of long messages. scrollIntoView
  // can move the entire app and cannot position a pane hidden by mobile navigation.
  scroll.scrollTop = Math.max(
    0,
    scroll.scrollTop +
      element.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top -
      12,
  );
  rememberEndPin(scroll);
  element.setAttribute('tabindex', '-1');
  /** @type {HTMLElement} Message rows are HTML elements. */ (element).focus({
    preventScroll: true,
  });
  highlightMessage(element.matches('.message') ? element : element.querySelector('.message'));
}

// The two panes share a single scheduled sync, even when both come back at once.
/** @param {Chat} chat */
function refreshShown(chat, programmaticScroll = false) {
  const { state } = chat;
  state.visibleDirty = true;
  if (programmaticScroll) chat.reactions.refreshAfterScroll();
  else if (state.syncing) state.changeQueued = true;
  else chat.actions.scheduleLive(120);
}
/** @param {Chat} chat @param {typeof PANES[keyof typeof PANES]} pane @param {HTMLElement} scroll */
function observePaneSize(chat, pane, scroll) {
  const { state } = chat;
  // A transcript at its end stays there when it changes size, as when its composer grows.
  let observedWidth = scroll.clientWidth,
    observedHeight = scroll.clientHeight;
  /** @type {(() => boolean) | null} */
  let missedDetails = null;
  new ResizeObserver(() => {
    // The drawer or a narrow thread can hide every row from a metadata batch. Only
    // catch up when the same pane returns. Changing conversations renders its own rows.
    observedWidth = scroll.clientWidth;
    observedHeight = scroll.clientHeight;
    if (!observedHeight) {
      const current = stillOpen(state, { thread: true }),
        previous = state.detailsRevision;
      missedDetails = () =>
        current() &&
        (!previous ||
          previous !== state.detailsRevision ||
          [...state.details.values()].some((lane) => lane.running));
      return;
    }
    if (!readingHistory.has(scroll)) scroll.scrollTop = scroll.scrollHeight;
    if (missedDetails?.() && pane.view(state)?.loaded) refreshShown(chat);
    missedDetails = null;
  }).observe(scroll);
  return () => {
    // WebKit can clamp scrollTop and dispatch scroll before ResizeObserver runs.
    // Keep the reader's previous intent until the new pane has actually been laid out.
    if (
      scroll.clientHeight !== observedHeight ||
      scroll.clientWidth !== observedWidth ||
      !observedHeight
    )
      return false;
    rememberEndPin(scroll);
    return true;
  };
}

// Scrolling a transcript to its end clears its new-arrivals count and hides the jump control,
// which shows again a screen or more above the end. Only history beyond the bounded metadata
// page can reveal a row that missed the last update.
const READER_SCROLL_MS = 1500;
/** @param {Chat} chat */
export function wireTranscriptScrolling(chat) {
  const { state } = chat;
  for (const [prefix, pane] of Object.entries(PANES)) {
    const scroll = $(pane.scroll),
      jump = $(pane.jump);
    const clearArrivals = () => {
      const view = pane.view(state);
      if (view) view.newCount = 0;
      setArrivalPill(jump, 0);
    };
    // The jump control glides to the end, at once under reduced motion. If a message lands while
    // it glides, it finishes at the new end.
    jump.addEventListener('click', () => {
      const smooth = !chat.motion.reduced;
      scrollToEnd(scroll, smooth);
      clearArrivals();
      if (smooth)
        scroll.addEventListener(
          'scrollend',
          () => {
            if (!nearBottom(scroll)) scrollToEnd(scroll, false);
          },
          { once: true },
        );
    });
    let readerAt = -Infinity;
    const reader = () => {
      readerAt = performance.now();
    };
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown'])
      scroll.addEventListener(type, reader, { passive: true });
    jump.addEventListener('click', reader);
    const recordPosition = observePaneSize(chat, pane, scroll);
    scroll.addEventListener(
      'scroll',
      () => {
        if (!recordPosition()) return;
        if (nearBottom(scroll)) clearArrivals();
        else setArrivalPill(jump, pane.view(state)?.newCount || 0, { away: farFromEnd(scroll) });
        if (prefix === 'main') rememberChannel(state);
        // Both panes share one batch. Include the root in case it is outside the loaded feed.
        const rows = state.feed.items.size + (state.branch ? state.branch.items.size + 1 : 0);
        if (rows > METADATA_BATCH_SIZE)
          refreshShown(chat, performance.now() - readerAt > READER_SCROLL_MS);
      },
      { passive: true },
    );
  }
}
