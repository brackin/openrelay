// @ts-check
// Shared DOM helpers for every page. Nothing runs at import time, so Node tests can import
// modules that use them.

/** @template {string} S @typedef {S extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[S] : S extends `${infer K extends keyof HTMLElementTagNameMap}${'#'|':'|'.'|'['}${string}` ? HTMLElementTagNameMap[K] : HTMLElement} Selected */

/**
 * A required HTML element in a page or component. A selector that starts with a tag name, such as
 * 'input#main-message', is typed as that element.
 * @template {string} S
 * @param {S} selector
 * @param {ParentNode} [root]
 * @returns {Selected<S>}
 */
export const $ = (selector, root = document) => /** @type {any} */ (root.querySelector(selector));

/** @template {string} S @param {S} selector @param {ParentNode} [root] @returns {NodeListOf<Selected<S>>} */
export const $$ = (selector, root = document) =>
  /** @type {any} */ (root.querySelectorAll(selector));

/** @typedef {string | Record<string,string>} Attributes CSS class shorthand or named HTML attributes. */
/**
 * Pass a class string for simple elements or a set of named attributes, including class.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Attributes} [attributes]
 * @param {string | null} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, attributes = '', text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (typeof attributes === 'string') {
    if (attributes) node.className = attributes;
  } else {
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  }
  return node;
}

/** Keep selections and screen-reader announcements intact when a live label has not changed.
 * @param {Element} element @param {string} text */
export function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

/**
 * Gives focus back to `control` after it was disabled or hidden for a while, or to `fallback` if
 * it can't take it any more. Leaves focus alone if it has moved on. A browser drops focus from a
 * disabled or hidden element only at its next frame, so either counts as lost.
 * @param {Element | null} control
 * @param {HTMLElement} [fallback]
 */
export function returnFocus(control, fallback) {
  for (const target of [control, fallback]) {
    const held = document.activeElement;
    const lost =
      !held || held === document.body || held.matches(':disabled') || !held.getClientRects().length;
    if (lost && target instanceof HTMLElement) target.focus({ preventScroll: true });
  }
}

/** Keeps the skip link's hash away from the page's router: it only moves focus. */
export function wireSkipLink() {
  const link = $('a.skip-link');
  link.addEventListener('click', (event) => {
    event.preventDefault();
    $(link.hash).focus();
  });
}

/** The nine tiles of the app icon, animated only while a surface is busy. */
export function openrelayMark() {
  const mark = el('span', { class: 'openrelay-logo openrelay-mark', 'aria-hidden': 'true' });
  for (let tile = 0; tile < 9; tile++) mark.append(el('span'));
  return mark;
}

/**
 * A type="button" button that runs onClick.
 * @param {string} text
 * @param {Attributes} attributes
 * @param {(event: MouseEvent) => void} onClick
 */
export function button(text, attributes, onClick) {
  const node = el('button', attributes, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/**
 * A decorative single-path SVG icon.
 * @param {string} path
 * @param {string} [viewBox]
 */
export function icon(path, viewBox = '0 0 24 24') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

/** The visual viewport's visible box, falling back to the layout viewport. */
export function viewportBox() {
  const view = window.visualViewport;
  return {
    left: view?.offsetLeft || 0,
    top: view?.offsetTop || 0,
    width: view?.width || innerWidth,
    height: view?.height || innerHeight,
  };
}

/**
 * Makes container's children exactly desired, in order, moving as few as possible.
 * @param {Element} container
 * @param {Element[]} desired
 */
export function reconcileChildren(container, desired) {
  const retained = new Set(desired);
  // children is live: copy it before removing from it.
  for (const child of Array.from(container.children)) if (!retained.has(child)) child.remove();
  let next = container.firstElementChild;
  for (const child of desired) {
    // Never detach an unchanged element: moving it would clear text selections,
    // drop focus and disconnect open reaction/receipt anchors.
    if (child === next) next = next.nextElementSibling;
    else container.insertBefore(child, next);
  }
}

let basePageTitle = '';
let unreadTitleCount = 0;

function applyPageTitle() {
  if (typeof document === 'undefined') return;
  const title = basePageTitle || document.title.replace(/^\(\d+\+?\)\s+/, '');
  basePageTitle = title;
  const badge = unreadTitleCount > 99 ? '99+' : String(unreadTitleCount);
  const next = unreadTitleCount > 0 ? `(${badge}) ${title}` : title;
  if (document.title !== next) document.title = next;
}

/** Updates the page title while preserving any active unread count badge. @param {string} title */
export function setPageTitle(title) {
  basePageTitle = title;
  applyPageTitle();
}

/** Updates the unread count prefix shown in the browser tab title. @param {number} count */
export function setUnreadTitleCount(count) {
  unreadTitleCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  applyPageTitle();
}
