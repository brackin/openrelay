// @ts-check
// Shared controls keep the same visible and accessible names across task surfaces.
import { el, button as domButton } from '../shared/dom.js';
import { taskIcon as icon } from './task-cards.js';
import { appendMessageText } from '../messages/message-formatting.js';
/** @typedef {Parameters<typeof icon>[0]} IconName */
/** @typedef {(event: MouseEvent) => void} Click */

/** @param {string} text @param {Click} action @param {string | {className:string, symbol:IconName}} [style] */
export function button(text, action, style = 'task-button') {
  const node = domButton('', typeof style === 'string' ? style : style.className, action);
  if (typeof style !== 'string') node.append(icon(style.symbol));
  node.append(el('span', '', text));
  return node;
}
/** @param {string} label @param {Click} action @param {IconName} symbol */
export function iconButton(label, action, symbol) {
  const node = domButton('', { class: 'task-icon-button', 'aria-label': label }, action);
  node.append(icon(symbol), el('span', 'sr-only', label));
  return node;
}

/** @param {...Node} children */
export function empty(...children) {
  const node = el('div', 'tasks-empty');
  node.append(...children);
  return node;
}

/** @param {string} value @param {string} className */
export function prose(value, className) {
  const node = el('p', className);
  appendMessageText(node, value || '');
  return node;
}
