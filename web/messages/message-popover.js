// @ts-check
// Shared viewport and anchor lifetime for message controls. Each control decides which side to open.
import { $, viewportBox } from '../shared/dom.js';

/** @param {HTMLElement} anchor @param {DOMRect} rect */
function outsidePane(anchor, rect) {
  const pane = anchor.closest('.message-scroll,.topic-scroll')?.getBoundingClientRect();
  return pane && (rect.bottom <= pane.top || rect.top >= pane.bottom);
}

/** @param {HTMLElement} popup @param {HTMLElement} anchor
 * @param {{width:number,height?:number,margin?:number}} size */
export function fitPopover(popup, anchor, { width, height = Infinity, margin = 8 }) {
  if (document.hidden || !anchor.getClientRects().length) return null;
  const view = viewportBox(),
    rect = anchor.getBoundingClientRect();
  const leftEdge = view.left + margin,
    topEdge = view.top + margin,
    right = view.left + view.width - margin,
    bottom = view.top + view.height - margin;
  if (
    outsidePane(anchor, rect) ||
    rect.bottom <= topEdge ||
    rect.top >= bottom ||
    rect.right <= leftEdge ||
    rect.left >= right
  )
    return null;
  popup.style.maxWidth = Math.max(0, Math.min(width, right - leftEdge)) + 'px';
  popup.style.maxHeight = Math.max(0, Math.min(height, bottom - topEdge)) + 'px';
  return { rect, leftEdge, topEdge, right, bottom };
}

/** @param {{anchor:HTMLElement|null, hide:()=>void}} popup @param {()=>void} resize */
export function watchMessageAnchor(popup, resize) {
  window.addEventListener('resize', resize);
  window.visualViewport?.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) popup.hide();
  });
  new MutationObserver(() => {
    if (popup.anchor && !popup.anchor.isConnected) popup.hide();
  }).observe($('#workspace'), { childList: true, subtree: true });
}
