// Avatar validation: built-in presets (public/avatars) or size-limited PNG, JPEG and WebP data URLs.
import { agentIcons, suggestedAgentIcon } from '../../web/shared/agent-icons.js';
import { fail } from '../security';
import { literal } from '../db';

function invalid(message: string): never {
  return fail(400, 'invalid_avatar', message);
}
const imageType = literal('png', 'jpeg', 'webp');
/** Whether decoded image bytes start with each accepted type's file signature. */
const signatures = {
  png: (bytes: string) => bytes.startsWith('\x89PNG\r\n\x1a\n'),
  jpeg: (bytes: string) => bytes.startsWith('\xff\xd8\xff'),
  webp: (bytes: string) => bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP',
};
function decoded(base64: string) {
  try {
    return atob(base64);
  } catch {
    return invalid('Invalid image encoding.');
  }
}
/** A base64 data URL whose bytes really are a small image of its declared type. */
function imageValue(value: string) {
  const type = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)?.[1];
  if (!imageType(type) || value.length > 61000)
    invalid('Avatar must be a PNG, JPEG or WebP image below 45 KB.');
  const bytes = decoded(value.slice(value.indexOf(',') + 1));
  if (!signatures[type](bytes) || bytes.length > 45000) invalid('Invalid or oversized image.');
  return value;
}
export const newAgentAvatarField = {
  type: ['string', 'null'],
  maxLength: 61000,
  description:
    'Omit to match a built-in agent name. Use null for initials or supply a preset or image.',
};

export function newAgentAvatar(name: string, value: unknown) {
  return value === undefined ? suggestedAgentIcon(name) : avatarValue(value);
}

export function avatarValue(value: unknown): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') invalid('Choose a preset or upload a PNG, JPEG or WebP image.');
  if (agentIcons.some(([preset]) => value === preset)) return value;
  return imageValue(value);
}
