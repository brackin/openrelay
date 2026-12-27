// @ts-check
// Avatar and profile icon rendering shared by Chat, Settings and Access.
/** @import { Person } from '../types.js' */
import { el } from '../shared/dom.js';
/** @param {Partial<Person>} person */
export function avatarIcon(person) {
  if (person.avatar?.startsWith('data:image/')) return person.avatar;
  if (person.avatar && /^preset:(dots|grok|muse)$/.test(person.avatar))
    return '/avatars/' + person.avatar.slice(7) + '.svg';
  return null;
}

// Identity presentation is shared across Chat, Settings and Access. Surfaces
// own the size; a saved icon or the same stable fallback follows the person.
/** @param {Partial<Person>} person */
export function profileIcon(person) {
  const name = String(person.name || '?').trim();
  const tone =
    Array.from(String(person.id || name)).reduce(
      (sum, character) => sum + Number(character.codePointAt(0)),
      0,
    ) % 5;
  const icon = el('span', { class: `avatar tone-${tone}`, 'aria-hidden': 'true' });
  const src = avatarIcon(person);
  if (src) {
    const image = el('img');
    image.src = src;
    image.alt = '';
    icon.append(image);
  } else
    icon.textContent = name
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => Array.from(word)[0] || '')
      .join('')
      .toUpperCase();
  return icon;
}
