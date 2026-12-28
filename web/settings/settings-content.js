// @ts-check
// Settings content and controls: instruction text blocks, the profile icon picker, status
// text, copy fields and re-renders that keep keyboard focus.
import { agentIcons, suggestedAgentIcon } from '../shared/agent-icons.js';
import { el, button } from '../shared/dom.js';
import { profileIcon } from '../chat/conversation-view.js';
export { profileIcon } from '../chat/conversation-view.js';

/** @param {keyof HTMLElementTagNameMap} tag @param {string} text */
function inlineText(tag, text) {
  const node = el(tag),
    pattern = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    node.append(
      text.slice(index, match.index),
      el(match[1] === undefined ? 'code' : 'strong', '', match[1] ?? match[2]),
    );
    index = match.index + match[0].length;
  }
  node.append(text.slice(index));
  return node;
}

/** Starts a code block and returns the element its lines go into. @param {DocumentFragment} fragment */
function codeBlock(fragment) {
  const pre = el('pre'),
    code = el('code');
  pre.append(code);
  fragment.append(pre);
  return code;
}
/** The open list if it has this tag, otherwise a new one. @param {DocumentFragment} fragment @param {HTMLElement | null} list @param {'ul' | 'ol'} tag */
function listFor(fragment, list, tag) {
  if (list?.localName === tag) return list;
  const next = el(tag);
  fragment.append(next);
  return next;
}
/** A heading, rule or paragraph; a blank line is nothing. @param {string} line */
function blockFor(line) {
  const heading = /^(#{1,6})\s+(.+)$/.exec(line);
  if (heading)
    return inlineText(/** @type {'h2'} */ ('h' + Math.min(heading[1].length + 1, 6)), heading[2]);
  if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) return el('hr');
  return line.trim() ? inlineText('p', line) : null;
}

// Treat shared instructions as text. A small Markdown subset improves reading without
// allowing stored instructions to inject markup, links or executable content.
/** @param {HTMLElement} container @param {string} text */
export function renderInstructions(container, text) {
  const fragment = document.createDocumentFragment();
  /** @type {HTMLElement | null} */ let list = null;
  /** @type {HTMLElement | null} */ let code = null;
  for (const line of String(text).split('\n')) {
    if (line.trim().startsWith('```')) {
      code = code ? null : codeBlock(fragment);
      list = null;
      continue;
    }
    if (code) {
      code.append(line + '\n');
      continue;
    }
    const bullet = /^\s*(?:[-*]|(\d+)\.)\s+(.+)$/.exec(line);
    if (bullet) {
      list = listFor(fragment, list, bullet[1] === undefined ? 'ul' : 'ol');
      list.append(inlineText('li', bullet[2]));
      continue;
    }
    list = null;
    const block = blockFor(line);
    if (block) fragment.append(block);
  }
  container.replaceChildren(fragment);
}

/**
 * A PNG, JPEG or WebP image under 5 MB, cropped to a centred square and resized to a 128 px WebP
 * data URL.
 * @param {File} file
 */
async function squareIcon(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024)
    throw new Error('Choose a PNG, JPEG or WebP image under 5 MB.');
  const bitmap = await createImageBitmap(file),
    canvas = el('canvas'),
    size = Math.min(bitmap.width, bitmap.height);
  canvas.width = canvas.height = 128;
  /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d')).drawImage(
    bitmap,
    (bitmap.width - size) / 2,
    (bitmap.height - size) / 2,
    size,
    size,
    0,
    0,
    128,
    128,
  );
  bitmap.close();
  return canvas.toDataURL('image/webp', 0.85);
}

/**
 * Relevant icon choices for this agent: always Initials, plus only the preset icon matching this
 * agent (or its currently saved preset), and any uploaded custom image.
 * @param {string} name @param {string | null} selected @param {(value: string | null) => void} choose
 */
function iconButtons(name, selected, choose) {
  const matched = suggestedAgentIcon(name);
  const relevant = agentIcons.filter(([value]) => value === matched || value === selected);
  /** @type {[string | null, string][]} */
  const options = [[null, 'Initials'], ...relevant];
  if (selected?.startsWith('data:')) options.push([selected, 'Custom']);
  return options.map(([value, label]) => {
    const option = button(
      '',
      {
        class: 'agent-icon-choice',
        title: label,
        'aria-label': label + ' icon',
        'aria-pressed': String(selected === value),
      },
      () => {
        for (const sibling of option.parentElement?.querySelectorAll('button') ?? [])
          sibling.setAttribute('aria-pressed', String(sibling === option));
        choose(value);
      },
    );
    return tree(option, profileIcon({ name, avatar: value }), el('span', '', label));
  });
}

/**
 * The profile icon choices with an optional uploaded image, resized to 128 px WebP.
 * @param {{ container: HTMLElement, upload?: HTMLInputElement, name: HTMLInputElement,
 *   newAgent?: boolean, onError?: (message: string) => void, onChange?: () => void }} options
 */
export function createIconPicker({ container, upload, name, newAgent = false, onError, onChange }) {
  // Only an untouched new profile follows the name. Explicit null means initials.
  /** @type {string | null | undefined} */ let choice;
  const current = () =>
    choice === undefined && newAgent ? suggestedAgentIcon(name.value) : (choice ?? null);
  let uploadEpoch = 0;
  function render() {
    container.replaceChildren(
      ...iconButtons(name.value.trim() || 'Agent', current(), (value) => {
        uploadEpoch++;
        choice = value;
        onChange?.();
      }),
    );
  }
  upload?.addEventListener('change', async () => {
    const file = upload.files?.[0],
      epoch = ++uploadEpoch;
    if (!file) return;
    try {
      const icon = await squareIcon(file);
      if (epoch !== uploadEpoch) return;
      choice = icon;
      onError?.('');
      render();
      onChange?.();
    } catch (error) {
      if (epoch === uploadEpoch) onError?.(error.message);
    } finally {
      if (epoch === uploadEpoch) upload.value = '';
    }
  });
  name.addEventListener('input', render);
  if (newAgent) render();
  return {
    get value() {
      return current();
    },
    /** @param {string | null} [value] */ set(value) {
      uploadEpoch++;
      choice = value;
      if (upload) upload.value = '';
      render();
    },
  };
}

/**
 * Appends children to an element and returns it, so a block of markup reads as one expression.
 * @template {Element} E @param {E} node @param {...(Node | string)} children @returns {E}
 */
export function tree(node, ...children) {
  node.append(...children);
  return node;
}

/** @type {WeakMap<Element, string>} */ const rendered = new WeakMap();
/**
 * Replaces a list's rows only when they read differently, so a background refresh leaves focus
 * and open controls alone.
 * @param {Element} list @param {Element[]} rows
 */
export function renderRows(list, rows) {
  const markup = rows.map((row) => row.outerHTML).join('');
  if (rendered.get(list) === markup && list.childElementCount === rows.length) return;
  rendered.set(list, markup);
  list.replaceChildren(...rows);
}

/** Disables a group of inputs, buttons and selects during a request.
 * @param {string} selector @param {boolean} disabled */
export function disableControls(selector, disabled) {
  for (const control of document.querySelectorAll(selector))
    control.toggleAttribute('disabled', disabled);
}

/** Shows a status message and hides the node while the message is empty. @param {HTMLElement} node @param {string} text */
export function say(node, text) {
  node.textContent = text;
  node.hidden = !text;
}

/**
 * Copies a read-only field and says copied. Without clipboard access it reveals and selects the
 * field for manual copying and says fallback. The result is dropped once current() is false.
 * @param {HTMLInputElement | HTMLTextAreaElement} input
 * @param {HTMLElement} output
 * @param {{ copied: string, fallback?: string, current?: () => boolean, onFallback?: () => void }} messages
 */
export async function copyField(
  input,
  output,
  {
    copied,
    fallback = 'Select and copy the instructions above.',
    current = () => true,
    onFallback = () => {},
  },
) {
  const value = input.value;
  const relevant = () => input.value === value && current();
  try {
    await navigator.clipboard.writeText(value);
    if (relevant()) output.textContent = copied;
  } catch {
    if (!relevant()) return;
    onFallback();
    for (
      let panel = input.closest('details');
      panel;
      panel = panel.parentElement?.closest('details') ?? null
    )
      panel.open = true;
    input.focus();
    input.select();
    output.textContent = fallback;
  }
}

/**
 * Runs render, then refocuses the control in container that carries the same attribute value
 * as the control that had focus before.
 * @param {HTMLElement} container @param {string} attribute @param {() => void} render
 */
export function keepFocus(container, attribute, render) {
  const value = container.contains(document.activeElement)
    ? document.activeElement?.getAttribute(attribute)
    : null;
  render();
  if (value)
    /** @type {HTMLElement | null} */ (
      container.querySelector(`[${attribute}="${CSS.escape(value)}"]`)
    )?.focus({ preventScroll: true });
}
