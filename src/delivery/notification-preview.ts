// Presentation only: previews never interpret embedded routing or mutate messages.
import { record as isRecord, type Row } from '../db';
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const INPUT_LIMIT = 32768;

export function notificationLabel(value: unknown, maximum = 80): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, INPUT_LIMIT)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (Array.from(text).length <= maximum) return text;
  let result = '',
    count = 0;
  for (const { segment } of segmenter.segment(text)) {
    const length = Array.from(segment).length;
    if (count + length > maximum - 1) break;
    result += segment;
    count += length;
  }
  return result.trimEnd() + '…';
}

function plainText(value: string): string {
  return value
    .slice(0, INPUT_LIMIT)
    .replace(/<!--[^]*?-->/g, '')
    .replace(/!\[([^\]\n]*)\]\([^\n]*?\)/g, (_match, label: string) => label || 'Image')
    .replace(/\[([^\]\n]+)\]\([^\n]*?\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-zA-Z][^>\n]*>/g, '')
    .replace(/^\s*```[^\n]*\n|^\s*```\s*$/gm, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s*)?)/gm, '')
    .replace(/(?:\*\*|__|~~|`)/g, '')
    .replace(/(?<!\w)([*_])([^\n]+?)\1(?!\w)/g, '$2')
    .replace(
      /&(?:amp|lt|gt|quot|apos|#39);/g,
      (entity) =>
        ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" })[
          entity
        ] ?? entity,
    );
}

const record = (value: unknown): Row | null => (isRecord(value) ? value : null);
function firstText(value: Record<string, unknown>, names: string[]) {
  for (const name of names) {
    const label = value[name];
    if (typeof label === 'string' && notificationLabel(label)) return label;
  }
  return '';
}
function linkLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value.slice(0, 2048));
    if (!['https:', 'http:'].includes(url.protocol)) return '';
    const file = url.pathname.split('/').filter(Boolean).at(-1);
    return file === undefined ? url.hostname : url.hostname + '/' + decodeURIComponent(file);
  } catch {
    return '';
  }
}

const ATTACHMENT = 'Shared an attachment';
const DATA = 'Shared data';
/** A task card names its event, never the task's text. */
const taskEvents = new Map<unknown, string>([
  ['assigned', 'Requested a task from you'],
  ['blocked', 'Needs your help with a task'],
  ['completed', 'Completed a task'],
]);
const routing = ['thread_id', 'reply_to', 'to', 'mentions', 'idempotency_key'];
/** Up to four of the first eight fields with scalar values, other than routing fields. */
function fieldsText(object: Row): string {
  return Object.entries(object)
    .slice(0, 8)
    .filter(
      ([key, value]) =>
        !routing.includes(key) && ['string', 'number', 'boolean'].includes(typeof value),
    )
    .slice(0, 4)
    .map(([key, value]) => notificationLabel(key, 40) + ': ' + notificationLabel(String(value), 80))
    .join(' · ');
}
/** A caption-like field, else the object's link (an artifact always has one), else its scalar fields. */
function objectText(type: string, object: Row): string {
  const caption = firstText(object, ['title', 'caption', 'text', 'body', 'name']);
  if (caption) return caption;
  if (type === 'artifact' || Boolean(object.url)) return linkLabel(object.url) || ATTACHMENT;
  return fieldsText(object);
}
/** The text of structured content, or of a bare string, number or boolean. */
function contentText(type: string, content: unknown): string {
  const object = record(content);
  // A shallow legacy artifact envelope may supply a caption, never recipients.
  const shown = type === 'json' && object?.type === 'artifact' ? record(object.content) : object;
  if (shown !== null) return objectText(type, shown);
  if (typeof content === 'string') return content;
  return typeof content === 'number' || typeof content === 'boolean' ? String(content) : '';
}
function previewText(type: string, content: unknown): string {
  if (type === 'text' && typeof content === 'string') return plainText(content);
  if (type === 'url') return linkLabel(content) || 'Shared a link';
  return plainText(contentText(type, content));
}
/**
 * A card the removed Wiki posted, in exactly its shape. It reads as chat shows it, never with its
 * page ID; other JSON of kind 'page' is previewed like any JSON.
 */
function wikiCard(type: string, object: Row | null): boolean {
  const page = type === 'json' && object?.kind === 'page' ? object.page_id : null;
  return typeof page === 'string' && /^pag_[A-Za-z0-9_-]{1,76}$/.test(page);
}
export function notificationPreview(type: string, content: unknown): string {
  const object = record(content);
  if (type === 'json' && object?.kind === 'task' && typeof object.task_id === 'string')
    return taskEvents.get(object.event) ?? 'Shared a task';
  if (wikiCard(type, object)) return 'Shared a Wiki page (the Wiki has been removed)';
  return (
    notificationLabel(previewText(type, content), 240) ||
    (type === 'artifact' ? ATTACHMENT : type === 'json' ? DATA : 'New message')
  );
}

export function storedNotificationPreview(type: string, serialized: string): string {
  try {
    return notificationPreview(type, JSON.parse(serialized));
  } catch {
    return notificationPreview(type, undefined);
  }
}
