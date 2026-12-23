// @ts-check
// Mentions in message text: "@Name" for a known member is marked, outside links and code. Given
// `open`, an active agent's mention is a link that opens a DM with it; a mention of the reader
// is highlighted. Names match whole and case-insensitively, the longest first, so "@Grok Bot" wins
// over a member named "Grok"; an "@" inside a word, as in an email address, starts no mention.
/** @import { Person } from '../types.js' */
import { el } from '../shared/dom.js';

const WORD = /[\p{L}\p{N}_]/u;
/**
 * @param {HTMLElement} content
 * @param {{ people: Iterable<Person>, recipients?: string[] | undefined, me: string | undefined, open?: (id: string) => void }} options
 */
export function linkMentions(content, { people, me, open, recipients }) {
  if (!content.textContent?.includes('@')) return;
  const known = [...people]
    .filter((person) => person.name)
    .sort((a, b) => b.name.length - a.name.length);
  if (!known.length) return;
  // Skip text inside a link, code or a control within content, not the control content sits in.
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const skip = node.parentElement?.closest('a, code, pre, button, .message-mention');
      return skip && content.contains(skip) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  /** @type {Text[]} */
  const texts = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    texts.push(/** @type {Text} The walker shows text only. */ (node));
  for (const node of texts)
    markText(node, known, (person, label) => {
      const reference = recipients !== undefined && !recipients.includes(person.id);
      const element = mention(person, label, { me, open });
      if (reference) {
        element.dataset.reference = 'true';
        element.classList.remove('is-me');
        element.title = 'Named in the message but not notified';
      }
      return element;
    });
}
/**
 * Replaces node with its text and a mention for each "@Name" in it.
 * @param {Text} node @param {Person[]} known
 * @param {(person: Person, label: string) => HTMLElement} make
 */
function markText(node, known, make) {
  const text = node.data;
  /** @type {(string | HTMLElement)[]} */
  const parts = [];
  let from = 0;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (at < from || (at > 0 && WORD.test(text[at - 1]))) continue;
    const person = known.find(
      ({ name }) =>
        text.slice(at + 1, at + 1 + name.length).toLowerCase() === name.toLowerCase() &&
        !WORD.test(text[at + 1 + name.length] || ''),
    );
    if (!person) continue;
    const end = at + 1 + person.name.length;
    parts.push(text.slice(from, at), make(person, text.slice(at, end)));
    from = end;
  }
  if (!parts.length) return;
  parts.push(text.slice(from));
  node.replaceWith(...parts.filter((part) => part !== ''));
}
/**
 * @param {Person} person @param {string} label
 * @param {{ me: string | undefined, open: ((id: string) => void) | undefined }} reader
 */
function mention(person, label, { me, open }) {
  const agent = person.kind === 'agent',
    className = 'message-mention' + (agent ? ' is-agent' : '') + (person.id === me ? ' is-me' : '');
  // Partial records may not say whether an agent is active; only a known inactive one is plain.
  if (!open || person.id === me || !agent || person.active === 0 || person.active === false) {
    const node = el('span', className, label);
    node.dataset.personId = person.id;
    return node;
  }
  const node = el('button', className, label, { type: 'button' });
  node.dataset.personId = person.id;
  node.addEventListener('click', () => open(person.id));
  return node;
}
