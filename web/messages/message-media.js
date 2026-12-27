// @ts-check
// Message media previews: GIF and image URLs from allowed hosts, pause state, up to four per
// message.
/** @import { Message } from '../types.js' */
/** @typedef {string | HTMLElement | null} Part */
import { keepMessagePosition } from '../chat/chat-scroll.js';
import {
  appendMessageBlocks,
  literalTextRanges,
  messageLink,
  pastedLink,
  safeMessageURL,
} from './message-formatting.js';
import { isRecord } from '../shared/api-client.js';
import { el, icon } from '../shared/dom.js';

const GIF_HOSTS = new Set([
  'i.giphy.com',
  'media.giphy.com',
  'media0.giphy.com',
  'media1.giphy.com',
  'media2.giphy.com',
  'media3.giphy.com',
  'media4.giphy.com',
  'c.tenor.com',
  'media.tenor.com',
  'media1.tenor.com',
]);
const MAX_PREVIEWS = 4;
// The size a GIF is shown at until it has loaded once.
const DEFAULT_SIZE = { width: 240, height: 160 };
// The play/pause button for each playback state: its label and icon path.
const CONTROLS = {
  playing: { label: 'Pause GIF', path: 'M7 5v10M13 5v10' },
  paused: { label: 'Play GIF', path: 'M7 4.5 15 10l-8 5.5Z' },
  error: { label: 'Retry GIF', path: 'M15.5 7A6 6 0 1 0 16 12M15.5 3v4h-4' },
};
// Reconciliation can recreate nodes. A paused image stays paused independently
// of other images in the same message; the cache is presentation state only.
/** @type {Map<string, boolean>} */
const playback = new Map();
/** @type {Map<string, typeof DEFAULT_SIZE>} */
const dimensions = new Map();
/** @type {Map<string, boolean>} */
const unavailableShares = new Map();

/** @template T @param {Map<string,T>} cache @param {string} key @param {T} value */
function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 200) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

// GIPHY share pages end in the public GIF ID. Resolve only that known shape
// to the existing media allowlist; never fetch or embed the share-page HTML.
/** @param {URL} url */
function giphyShareURL(url) {
  if (!['giphy.com', 'www.giphy.com'].includes(url.hostname)) return null;
  const slug = url.pathname.match(/^\/gifs\/([a-z0-9-]+)\/?$/i)?.[1];
  const id = slug?.split('-').at(-1);
  return id && /^[a-z0-9]{6,64}$/i.test(id)
    ? new URL(`https://media.giphy.com/media/${id}/giphy.gif`)
    : null;
}
// Tenor redirects /view/<id>.gif to the current rendition. Keep the original
// share link for clicks, but send only the public ID in the image request.
/** @param {URL} url */
function tenorShareURL(url) {
  if (!['tenor.com', 'www.tenor.com'].includes(url.hostname)) return null;
  const id = url.pathname.match(/^\/view\/(?:[a-z0-9_-]+-)?([0-9]{5,20})(?:\.gif)?\/?$/i)?.[1];
  return id ? new URL(`https://tenor.com/view/${id}.gif`) : null;
}
// Keep the validated link for clicks even when a share page resolves to a different image.
/** @param {URL | null} sourceURL */
function gifPreview(sourceURL) {
  if (sourceURL?.protocol !== 'https:' || sourceURL.port) return null;
  const url =
    GIF_HOSTS.has(sourceURL.hostname) && /\.gif$/i.test(sourceURL.pathname)
      ? sourceURL
      : (giphyShareURL(sourceURL) ?? tenorShareURL(sourceURL));
  return url && { url, sourceURL };
}
/** @param {HTMLElement} media @param {()=>void} update */
function preserveMediaPosition(media, update) {
  keepMessagePosition(update, { within: media, pin: (distance) => distance < 60 });
}
/** @param {HTMLElement} media @param {typeof DEFAULT_SIZE} size */
function sizePreview(media, size) {
  preserveMediaPosition(media, () => {
    const scale = Math.min(1, 320 / size.width, 240 / size.height);
    media.style.setProperty('--media-width', `${size.width * scale}px`);
    media.style.setProperty('--media-ratio', `${size.width} / ${size.height}`);
    media.classList.toggle(
      'message-media-small',
      size.width * scale < 56 || size.height * scale < 56,
    );
  });
}
/**
 * A GIF card's elements: the figure, a link to the GIF's page around the preview and its
 * status, the play/pause toggle with its icon path, and a footer naming the provider.
 * @param {string} provider @param {string} caption @param {URL} sourceURL
 */
function gifFrame(provider, caption, sourceURL) {
  const media = el('figure', 'message-media');
  const frame = el('div', 'message-media-frame');
  const link = messageLink(sourceURL, '');
  link.setAttribute(
    'aria-label',
    caption ? `${caption} · Open GIF on ${provider}` : `Open GIF on ${provider}`,
  );
  const preview = el('span', 'message-media-preview');
  const status = el('span', 'message-media-status', 'GIF paused');
  const footer = el('figcaption', 'message-media-footer');
  const source = el('span', 'message-media-source', provider);
  const toggle = el('button', 'message-media-toggle'),
    symbol = icon('', '0 0 20 20'),
    path = /** @type {SVGPathElement} */ (symbol.firstChild);
  toggle.append(symbol);
  toggle.type = 'button';
  preview.append(status);
  link.append(preview);
  if (caption) footer.append(el('span', 'message-media-caption', caption));
  footer.append(source);
  frame.append(link, toggle);
  media.append(frame, footer);
  return { media, preview, status, toggle, path };
}
// Whether a GIF starts playing: as the viewer last chose for it, else unless they prefer
// reduced motion.
/** @param {string | null} key */
function startsPlaying(key) {
  return (
    (key ? playback.get(key) : undefined) ??
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
/** @typedef {NonNullable<ReturnType<typeof gifPreview>>} GifPreview */

/** @param {URL} url @param {string} caption */
function gifImage(url, caption) {
  const image = el('img', 'message-media-loading');
  const { width, height } = dimensions.get(url.href) || DEFAULT_SIZE;
  return Object.assign(image, {
    alt: caption || 'Animated GIF',
    width,
    height,
    loading: 'lazy',
    decoding: 'async',
    referrerPolicy: 'no-referrer',
  });
}
/** @param {HTMLImageElement} image @param {URL} url @param {HTMLElement} media */
function gifLoaded(image, url, media) {
  const size = { width: image.naturalWidth, height: image.naturalHeight };
  if (size.width > 0 && size.height > 0) {
    remember(dimensions, url.href, size);
    sizePreview(media, size);
  }
  image.classList.remove('message-media-loading');
}

/** @param {Message} message @param {GifPreview} preview */
function gifCard(message, { url, sourceURL }, caption = '') {
  const provider = url.hostname.endsWith('.giphy.com') ? 'GIPHY' : 'Tenor';
  const key = message.id ? `${message.id}:${url.href}` : null;
  const share = sourceURL.href !== url.href;
  const fallback = () => messageLink(sourceURL, caption || sourceURL.href);
  if (share && unavailableShares.has(sourceURL.href)) return fallback();
  const { media, preview, status, toggle, path } = gifFrame(provider, caption, sourceURL);
  sizePreview(media, dimensions.get(url.href) || DEFAULT_SIZE);

  /** @type {HTMLImageElement | null} */
  let image = null;
  /** @param {keyof typeof CONTROLS} state */
  function control(state) {
    media.dataset.playback = state;
    const { label, path: shape } = CONTROLS[state];
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.setAttribute('aria-pressed', String(state === 'playing'));
    path.setAttribute('d', shape);
  }

  function pause(failed = false) {
    image?.remove();
    image = null;
    status.textContent = failed ? 'Preview unavailable' : 'GIF paused';
    status.hidden = false;
    control(failed ? 'error' : 'paused');
  }
  function play() {
    const current = gifImage(url, caption);
    image = current;
    status.textContent = 'Loading GIF…';
    status.hidden = false;
    current.onload = () => {
      if (image !== current) return;
      gifLoaded(current, url, media);
      status.hidden = true;
    };
    current.onerror = () => {
      if (image !== current) return;
      if (!share) return pause(true);
      // A missing share preview still has a useful original destination.
      image = null;
      remember(unavailableShares, sourceURL.href, true);
      preserveMediaPosition(media, () => media.replaceWith(fallback()));
    };
    preview.prepend(current);
    current.src = url.href;
    control('playing');
  }
  toggle.addEventListener('click', () => {
    const playing = !image;
    if (playing) play();
    else pause();
    if (key) remember(playback, key, playing);
  });
  control('paused');
  if (startsPlaying(key)) play();
  return media;
}
// The text either side of an expanded URL, without the brackets that wrapped it: (url) or <url>.
/** @param {string} before @param {string} after */
function unwrapGap(before, after) {
  if (
    (before.endsWith('(') && after.startsWith(')')) ||
    (before.endsWith('<') && after.startsWith('>'))
  )
    return [before.slice(0, -1), after.slice(1)];
  return [before, after];
}
// A space to join prose across a removed URL, unless a side has one or punctuation follows.
/** @param {string | undefined} last @param {string} after */
function joiningSpace(last, after) {
  return last &&
    after &&
    !/\s/.test(last) &&
    !/\s/.test(after[0]) &&
    !'.,!?:;)]}'.includes(after[0]) &&
    !'([{'.includes(last)
    ? ' '
    : '';
}
/** @param {string} before @param {string} after */
function closeTextGap(before, after, preceding = '') {
  // Remove only punctuation that wrapped the expanded URL, and whitespace at
  // that boundary. Keep the author's line breaks and all unrelated prose.
  [before, after] = unwrapGap(before, after);
  before = before.replace(/[ \t]+$/, '');
  after = after.replace(/^[ \t]+/, '');
  if (before.endsWith(':')) after = after.replace(/^[—–-][ \t]+/, '');
  return [before, joiningSpace(before.at(-1) || preceding.at(-1), after) + after];
}
// Trims text fragments in the order given until one keeps some text or a link is reached.
/** @param {Part[]} parts @param {number[]} indexes @param {(part:string)=>string} trim */
function trimEdge(parts, indexes, trim) {
  for (const index of indexes) {
    const part = parts[index];
    if (part === null) continue;
    if (typeof part !== 'string') break;
    parts[index] = trim(part);
    if (parts[index]) break;
  }
}
// The URL a match starts, without trailing punctuation. Inside parentheses it ends before the
// closing parenthesis that balances the one just before it.
/** @param {string} text @param {RegExpExecArray} match */
function matchedURL(text, match) {
  let candidate = match[0];
  if (text[match.index - 1] === '(') {
    let depth = 0;
    for (let index = 0; index < candidate.length; index++) {
      if (candidate[index] === '(') depth++;
      else if (candidate[index] === ')' && depth-- === 0) {
        candidate = candidate.slice(0, index);
        break;
      }
    }
  }
  return candidate.replace(/[.,!?;:)\]}]+$/, '');
}
// A URL right after a word character or a backtick belongs to that text; it is not expanded.
/** @param {string} text @param {number} index */
function attachedToText(text, index) {
  return /[\w]/.test(text[index - 1] || '') || text[index - 1] === '`';
}
/**
 * Records a GIF to preview. Keep the first share destination when a message includes both
 * forms: a later direct URL must not discard the useful share-page fallback.
 * @param {Map<string, GifPreview>} urls @param {GifPreview} preview
 */
function addPreview(urls, preview) {
  const { url, sourceURL } = preview;
  const previous = urls.get(url.href);
  if (!previous || (previous.sourceURL.href === url.href && sourceURL.href !== url.href))
    urls.set(url.href, preview);
}
/**
 * Splits a message's text around the GIF URLs it expands, up to MAX_PREVIEWS distinct GIFs.
 * Prose fragments alternate with null for a bare URL, or with a link for a Markdown label
 * written around the URL, and the text after the last URL ends the list.
 * @param {string} text
 */
function splitGifURLs(text) {
  /** @type {Map<string, GifPreview>} */
  const urls = new Map();
  /** @type {Part[]} */
  const parts = [];
  const literal = literalTextRanges(text);
  let end = 0;
  for (const match of text.matchAll(/https:\/\/[^\s<>"'\x60]+/g)) {
    if (literal.some((range) => match.index >= range.start && match.index < range.end)) continue;
    if (attachedToText(text, match.index)) continue;
    const raw = matchedURL(text, match),
      preview = gifPreview(safeMessageURL(raw));
    if (!preview || (urls.size >= MAX_PREVIEWS && !urls.has(preview.url.href))) continue;
    addPreview(urls, preview);
    const before = text.slice(end, match.index),
      rawEnd = match.index + raw.length;
    const markdown = text[rawEnd] === ')' ? before.match(/!?\[([^\]\n]{1,160})\]\($/) : null;
    if (markdown) {
      parts.push(before.slice(0, -markdown[0].length), messageLink(preview.sourceURL, markdown[1]));
      end = rawEnd + 1;
    } else {
      parts.push(before, null);
      end = rawEnd;
    }
  }
  if (!urls.size) return null;
  parts.push(text.slice(end));
  return { urls, parts };
}
// Joins the prose either side of each bare URL removed from the text.
/** @param {Part[]} parts */
function closeGaps(parts) {
  let preceding = '';
  for (let index = 1; index < parts.length; index += 2) {
    const link = parts[index],
      before = parts[index - 1],
      after = parts[index + 1];
    if (typeof before !== 'string' || typeof after !== 'string' || typeof link === 'string')
      continue;
    let left = before;
    if (link === null) {
      [left, parts[index + 1]] = closeTextGap(before, after, preceding);
      parts[index - 1] = left;
    }
    // Only the last nonempty piece can supply the character before the next gap.
    preceding = link?.textContent || left || preceding;
  }
}
// The message's prose with its Markdown-labelled GIF links, formatted as message text.
/** @param {Part[]} parts */
function proseParagraph(parts) {
  const prose = el('div', 'message-text');
  for (const part of parts) {
    if (part === null) continue;
    if (typeof part !== 'string') {
      prose.append(part);
      continue;
    }
    // URL expansion trims only fragment boundaries; leading whitespace stays literal.
    const value = part.trimStart();
    if (!value) {
      prose.append(part);
      continue;
    }
    prose.append(part.slice(0, part.length - value.length));
    appendMessageBlocks(prose, value);
  }
  return prose;
}
/** @param {Message} message @param {string} label */
function textMedia(message, label) {
  const text = typeof message.content === 'string' ? message.content : label;
  const split = text.includes('https://') && splitGifURLs(text);
  if (!split) {
    const prose = el('div', 'message-text');
    appendMessageBlocks(prose, text);
    return prose;
  }
  const { urls, parts } = split;
  closeGaps(parts);
  // Expanded bare URLs leave empty/null pieces between text fragments. Trim
  // the actual prose edges across those gaps, retaining internal paragraphs.
  const indexes = [...parts.keys()];
  trimEdge(parts, indexes, (part) => part.trimStart());
  trimEdge(parts, indexes.reverse(), (part) => part.trimEnd());
  const content = el('div', 'message-media-content');
  if (parts.some((part) => (typeof part === 'string' ? part.trim() : part)))
    content.append(proseParagraph(parts));
  for (const preview of urls.values()) content.append(gifCard(message, preview));
  return content;
}

const LEGACY_KEYS = ['type', 'content', 'reply_to', 'idempotency_key', 'thread_id', 'mentions'];
// Whether an envelope has only the legacy keys, and its artifact only a URL and optional name.
/** @param {object} envelope @param {Record<string,unknown>} artifact @returns {artifact is {name?:string}} */
function legacyShape(envelope, artifact) {
  return (
    Object.keys(envelope).every((key) => LEGACY_KEYS.includes(key)) &&
    Object.keys(artifact).every((key) => ['url', 'name'].includes(key)) &&
    (artifact.name === undefined || typeof artifact.name === 'string')
  );
}
// Earlier clients sometimes sent an artifact envelope as JSON content. Only recognize this
// shallow display shape; its embedded routing is never used.
/** @param {Message} message @param {string} label */
function jsonMedia(message, label) {
  const envelope = message.content;
  if (isRecord(envelope) && envelope.type === 'artifact' && isRecord(envelope.content)) {
    const artifact = envelope.content;
    const preview = gifPreview(safeMessageURL(artifact.url));
    if (preview && legacyShape(envelope, artifact))
      return gifCard(message, preview, artifact.name || '');
  }
  return el('pre', 'message-code', label);
}
// A URL or artifact message: a GIF card for a GIF, else a link; text when it is not a safe URL.
/** @param {Message} message @param {string} label */
function linkMedia(message, label) {
  const artifact =
    message.type === 'artifact' && isRecord(message.content) ? message.content : null;
  const raw = message.type === 'url' ? message.content : artifact?.url;
  const url = safeMessageURL(raw);
  if (!url) return el('p', 'message-text', label);
  const preview = gifPreview(url);
  if (!preview) return label === raw ? pastedLink(url, raw) : messageLink(url, label);
  const caption = typeof artifact?.name === 'string' ? artifact.name : '';
  return gifCard(message, preview, caption);
}
/** @param {Message} message @param {string} label */
export function renderMessageMedia(message, label) {
  if (message.type === 'text') return textMedia(message, label);
  if (message.type === 'json') return jsonMedia(message, label);
  return linkMedia(message, label);
}
