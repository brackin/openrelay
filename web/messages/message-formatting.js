// @ts-check
// A small chat-formatting subset. Build DOM nodes, never interpret message HTML.
import { addCopyButtons } from '../shared/code-copy.js';
import { el, icon } from '../shared/dom.js';

/** @param {string} text @param {number} at */
const escaped = (text, at) => {
  let count = 0;
  while (at > 0 && text[--at] === '\\') count++;
  return count % 2 === 1;
};

/** @param {unknown} value */
export function safeMessageURL(value) {
  try {
    if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/.test(value)) return null;
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

// The next run of exactly marker's backticks from index on, or -1.
/** @param {string} text @param {string} marker @param {number} index */
function closingRun(text, marker, index) {
  let end = text.indexOf(marker, index);
  while (end >= 0 && (text[end - 1] === '`' || text[end + marker.length] === '`'))
    end = text.indexOf(marker, end + marker.length);
  return end;
}
// Media detection and formatting must agree on which text is literal. HTML-looking
// tags stay text. Only a code fence at the start of a line can run to the end.
/** @param {string} text @param {number} start */
function literalAt(text, start) {
  if (text[start] === '<') {
    const tag = /^<\/?[A-Za-z][^>\n]*>/.exec(text.slice(start));
    return tag ? { end: start + tag[0].length } : null;
  }
  if (text[start] !== '`' || escaped(text, start)) return null;
  const marker = /** @type {RegExpExecArray} */ (/^`+/.exec(text.slice(start)))[0];
  const from = start + marker.length;
  const close = closingRun(text, marker, from);
  if (marker.length >= 3 && (start === 0 || text[start - 1] === '\n'))
    return fencedCode(text, from, { close, length: marker.length });
  if (close < 0) return null;
  return { end: close + marker.length, block: false, content: text.slice(from, close) };
}

// Skip the language line and the final newline. The block supplies its own spacing.
/** @param {string} text @param {number} from @param {{close:number,length:number}} fence */
function fencedCode(text, from, { close, length }) {
  let to = close < 0 ? text.length : close;
  let end = close < 0 ? text.length : close + length;
  const newline = text.indexOf('\n', from);
  if (newline >= 0 && newline < to) from = newline + 1;
  if (text[to - 1] === '\n') to--;
  if (text[end] === '\n') end++;
  return { end, block: true, content: text.slice(from, to) };
}

/** @param {string} text */
export function literalTextRanges(text) {
  const ranges = [];
  const starts = /[<`]/g;
  for (let match; (match = starts.exec(text));) {
    const literal = literalAt(text, match.index);
    if (!literal) continue;
    ranges.push({ start: match.index, end: literal.end });
    starts.lastIndex = literal.end;
  }
  return ranges;
}

// A Markdown link's label and URL brackets, with how far each may run.
const LABEL = { open: '[', close: ']', limit: 2048 },
  TARGET = { open: '(', close: ')', limit: 8192 };
// The index of the bracket that closes one opened just before from, or -1 when it stays open.
// Escaped brackets do not count.
/** @param {string} text @param {number} from @param {{open:string,close:string,limit:number}} pair */
function closingBracket(text, from, { open, close, limit }) {
  let depth = 1;
  for (let index = from; index < Math.min(text.length, from + limit); index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === open) depth++;
    else if (text[index] === close && --depth === 0) return index;
  }
  return -1;
}
// A Markdown link at start, [label](url) or an image's ![label](url), with its URL if safe.
/** @param {string} text @param {number} start */
function linkAt(text, start) {
  const image = text[start] === '!' && text[start + 1] === '[';
  const labelStart = start + (image ? 2 : 1);
  if (text[start + (image ? 1 : 0)] !== '[') return null;
  const labelEnd = closingBracket(text, labelStart, LABEL);
  if (labelEnd < 0 || text[labelEnd + 1] !== '(') return null;
  const urlStart = labelEnd + 2,
    end = closingBracket(text, urlStart, TARGET);
  if (end < 0) return null;
  const raw = text.slice(urlStart, end),
    url = safeMessageURL(raw.replace(/\\([()])/g, '$1'));
  return { labelStart, labelEnd, end: end + 1, url };
}

/** @param {string} text @param {number} start */
function bareLinkAt(text, start) {
  if (start && /[\p{L}\p{N}_@]/u.test(text[start - 1])) return null;
  const match = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(start));
  if (!match) return null;
  let raw = match[0].replace(/[.,!?;:]+$/, '');
  for (const [open, close] of [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ]) {
    if (!raw.endsWith(close)) continue;
    // Keep balanced URL punctuation. Count once, even for a long run of closers.
    let extra = raw.split(close).length - raw.split(open).length;
    while (extra-- > 0 && raw.endsWith(close)) raw = raw.slice(0, -1);
  }
  return { raw, url: safeMessageURL(raw), end: start + raw.length };
}

/** @param {URL} url @param {string} [label] */
export function messageLink(url, label) {
  const link = el('a', 'message-link');
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.referrerPolicy = 'no-referrer';
  if (label !== undefined) link.textContent = label;
  return link;
}

// Read only the last descriptive path component. A shop may put a product number
// after it. Never take a label from a query, fragment or remote page.
/** @param {string} path */
function pathLabel(path) {
  // Work on a bounded tail. Never mistake part of a cut-off segment for a label.
  const tail = path.slice(-256).split('/').slice(1);
  const parts = tail.filter(Boolean);
  if (/^p?\d+$/i.test(parts.at(-1) || '')) parts.pop();
  const part = parts.at(-1);
  if (!part || part.length > 160) return '';
  try {
    const words = decodeURIComponent(part)
      .replace(/\.html?$/i, '')
      .replace(/[-_ ]+/g, ' ')
      .trim();
    // Avoid turning identifiers, encoded markup or embedded hosts into page names.
    if (
      !/^\p{L}[\p{L}\p{M}\p{N} ]{1,79}$/u.test(words) ||
      /[\p{L}\p{N}]{23}|\d{7}/u.test(words) ||
      /^[\da-f]{8}-[\da-f-]{27}$/i.test(part)
    )
      return '';
    return words.charAt(0).toUpperCase() + words.slice(1);
  } catch {
    return '';
  }
}

// Use the parsed host, including subdomains and port. The browser still opens
// and copies the whole address. Leave short, HTTP and local OpenRelay links literal.
/** @param {URL} url @param {string} raw */
export function pastedLink(url, raw) {
  if (raw.length <= 42 || url.protocol !== 'https:' || url.origin === location.origin)
    return messageLink(url, raw);
  const link = messageLink(url);
  const host = url.host.replace(/^www\.(?=[^.]+\.)/, '');
  const label = pathLabel(url.pathname);
  link.classList.add('message-source');
  link.dir = 'ltr';
  link.title = raw;
  link.append(icon('M5.5 18.5 18 6M7.5 6H18v10.5'), el('span', 'source-host', host));
  if (label) link.append(' ', el('span', { class: 'source-label', dir: 'auto' }, label));
  return link;
}

/** @param {string} text */
export function messageTextPreview(text) {
  const fragment = document.createDocumentFragment();
  // Keep the original address in plain-text previews without building a visual source.
  appendFormatted(fragment, text, { depth: 0, links: true, preview: true });
  return fragment.textContent;
}

/** @typedef {{ depth: number, links: boolean, preview?: boolean }} FormatContext */
const EMPHASIS = ['***', '___', '**', '__', '~~', '*', '_'];
/** @param {string} text @param {number} index */
const wordAt = (text, index) => /[\p{L}\p{N}]/u.test(text[index] || '');
// An emphasis marker opens before text, and an underscore marker never inside a word.
/** @param {string} text @param {number} index @param {string} marker */
function opensEmphasis(text, index, marker) {
  return (
    !/\s/.test(text[index + marker.length] || ' ') &&
    !(marker.includes('_') && wordAt(text, index - 1))
  );
}
// A closing marker is not escaped, follows text, and an underscore marker ends a word.
/** @param {string} text @param {number} close @param {string} marker */
function closesEmphasis(text, close, marker) {
  return (
    !escaped(text, close) &&
    !/\s/.test(text[close - 1]) &&
    !(marker.includes('_') && wordAt(text, close + marker.length))
  );
}
/**
 * Emphasis at index: bold, italic, both, or strikethrough, formatted inside too.
 * @param {string} text @param {number} index @param {FormatContext} context
 */
function emphasisAt(text, index, { depth, links, preview }) {
  const marker = EMPHASIS.find((value) => text.startsWith(value, index));
  if (!marker || !opensEmphasis(text, index, marker)) return null;
  let close = text.indexOf(marker, index + marker.length);
  while (close >= 0 && !closesEmphasis(text, close, marker))
    close = text.indexOf(marker, close + marker.length);
  if (close <= index + marker.length) return null;
  const node = el(marker === '~~' ? 's' : marker.length > 1 ? 'strong' : 'em');
  let content = node;
  if (marker.length === 3) {
    content = el('em');
    node.append(content);
  }
  appendFormatted(content, text.slice(index + marker.length, close), {
    depth: depth + 1,
    links,
    preview,
  });
  return { node, end: close + marker.length };
}
// A Markdown link, or a bare URL. A Markdown link to an unsafe URL stays literal.
/** @param {string} text @param {number} index @param {FormatContext} context */
function linkToken(text, index, context) {
  const link = linkAt(text, index);
  if (link)
    return link.url
      ? {
          node: labelledLink(link.url, text.slice(link.labelStart, link.labelEnd), context),
          end: link.end,
        }
      : { end: link.end };
  const bare = bareLinkAt(text, index);
  if (!bare?.url) return null;
  return { node: context.preview ? bare.raw : pastedLink(bare.url, bare.raw), end: bare.end };
}
/**
 * The formatting at index, if any, and where it ends. A token with a node shows that node; one
 * without (an HTML-looking tag, or a link to an unsafe URL) stays literal text. Links are not
 * looked for inside a link's label.
 * @param {string} text @param {number} index @param {FormatContext} context
 * @returns {{ node?: Node | string, end: number } | null}
 */
function tokenAt(text, index, context) {
  if (text[index] === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/.test(text[index + 1] || ''))
    return { node: text[index + 1], end: index + 2 };
  const literal = literalAt(text, index);
  if (literal) {
    if (literal.block === undefined) return literal;
    const style = literal.block ? 'message-code-block' : 'message-inline-code';
    return { node: el('code', style, literal.content), end: literal.end };
  }
  return (context.links && linkToken(text, index, context)) || emphasisAt(text, index, context);
}
// A link whose label keeps its formatting, without nested links.
/** @param {URL} url @param {string} label @param {FormatContext} context */
function labelledLink(url, label, { depth }) {
  const node = messageLink(url);
  appendFormatted(node, label, {
    depth: depth + 1,
    links: false,
  });
  return node;
}
/** @param {ParentNode} parent @param {string} text @param {FormatContext} context */
function appendFormatted(parent, text, context) {
  /** @param {number} start @param {number} end */
  function plain(start, end) {
    if (end > start) parent.append(text.slice(start, end));
  }
  if (context.depth >= 8) {
    plain(0, text.length);
    return;
  }
  // Jump over ordinary prose. Each recursive span owns its own scan position.
  const starts = /https?:\/\/|[\\`<!*_~[]/gi;
  let pending = 0;
  for (let match; (match = starts.exec(text));) {
    const index = match.index;
    const token = tokenAt(text, index, context);
    if (!token) continue;
    if (token.node === undefined) plain(pending, token.end);
    else {
      plain(pending, index);
      parent.append(token.node);
    }
    starts.lastIndex = pending = token.end;
  }
  plain(pending, text.length);
}
/** @param {ParentNode} parent @param {string} text */
export function appendMessageText(parent, text) {
  appendFormatted(parent, text, { depth: 0, links: true });
}

// Blocks: a Markdown list item ("- ", "* ", "+ ", "• ", "1. " or "1) ") or heading ("# " to
// "###### ") on its own line, outside a code block. A block of code opens with three or more
// backticks at a line's start, as literalAt reads it.
const LIST_ITEM = /^( *)(?:[-*+•]|(\d{1,3})[.)])[ \t]+(?=\S)/;
const HEADING = /^#{1,6}[ \t]+(?=\S)/;
const QUOTE = /^ {0,3}> ?/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^`{3,}/;
/**
 * The list starting at lines[start], with nested lists for items indented two or more spaces
 * deeper and continuation lines indented under an item. It ends at a blank line, a line at a
 * shallower depth, or an item of the other kind.
 * @param {string[]} lines @param {number} start @param {RegExpExecArray} first
 * @returns {{ node: HTMLElement, end: number }}
 */
function listAt(lines, start, first) {
  const indent = first[1].length,
    ordered = first[2] !== undefined,
    list = el(ordered ? 'ol' : 'ul', 'message-list');
  const number = Number(first[2] ?? 1);
  if (number !== 1) list.setAttribute('start', String(number));
  /** @param {string} line @param {RegExpExecArray} match */
  function addItem(line, match) {
    const item = el('li');
    appendMessageText(item, line.slice(match[0].length));
    list.append(item);
    return item;
  }
  let item = addItem(lines[start], first);
  let index = start + 1;
  for (; index < lines.length; index++) {
    const line = lines[index],
      match = LIST_ITEM.exec(line),
      depth = line.length - line.trimStart().length;
    if (depth < indent + 2) {
      if (!match || depth < indent || (match[2] !== undefined) !== ordered) break;
      item = addItem(line, match);
    } else if (match) {
      const nested = listAt(lines, index, match);
      item.append(nested.node);
      index = nested.end - 1;
    } else appendMessageText(item, '\n' + line.trim());
  }
  return { node: list, end: index };
}
// Quotes nested deeper than this keep their > marks as text.
const MAX_QUOTE_DEPTH = 8;
/** @param {string[]} lines @param {number} index @param {number} depth */
function blockAt(lines, index, depth) {
  const line = lines[index];
  const heading = HEADING.exec(line);
  if (heading) {
    const node = el('span', 'message-heading');
    appendMessageText(node, line.slice(heading[0].length).replace(/[ \t]+#+[ \t]*$/, ''));
    return { node, end: index + 1 };
  }
  if (RULE.test(line)) return { node: el('hr', 'message-rule'), end: index + 1 };
  if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
    const node = el('blockquote', 'message-quote');
    const quoted = [];
    let end = index;
    while (end < lines.length && QUOTE.test(lines[end]))
      quoted.push(lines[end++].replace(QUOTE, ''));
    appendMessageBlocks(node, quoted.join('\n'), depth + 1);
    return { node, end };
  }
  const item = LIST_ITEM.exec(line);
  return item && item[1].length <= 3 ? listAt(lines, index, item) : null;
}

/** @param {string[]} run @param {string[]} lines @param {{index:number, fence:string}} span */
function appendFence(run, lines, { index, fence }) {
  let offset = fence.length;
  while (index < lines.length) {
    const next = lines[index++];
    run.push(next);
    if (closingRun(next, fence, offset) >= 0) break;
    offset = 0;
  }
  return index;
}
const BLOCK = '.message-list,.message-heading,.message-quote,.message-rule,.message-code-frame';
// A block at the very start or end of the text has no blank line to stand for, so it sits flush.
// (CSS :first-child cannot tell: it skips the text before a list.)
/** @param {ParentNode} parent */
function markEdges(parent) {
  const edges = /** @type {const} */ ([
    [parent.firstChild, 'is-first-block'],
    [parent.lastChild, 'is-last-block'],
  ]);
  for (const [node, edge] of edges)
    if (node instanceof Element && node.matches(BLOCK)) node.classList.add(edge);
}
/**
 * Message text with its blocks: lists and headings become elements, and everything else is
 * formatted as appendMessageText formats it, keeping its line breaks. Blank lines next to a
 * block or a block of code are dropped, since the block's margin spaces it.
 * @param {ParentNode} parent @param {string} text @param {number} [depth] How many quotes hold it.
 */
export function appendMessageBlocks(parent, text, depth = 0) {
  const lines = text.split('\n');
  /** @type {string[]} */
  const run = [];
  function trimBlank() {
    while (run.length && !run[run.length - 1].trim()) run.pop();
  }
  function flush() {
    trimBlank();
    if (run.length) appendMessageText(parent, run.join('\n'));
    run.length = 0;
  }
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    const fence = FENCE.exec(line)?.[0];
    const block = !fence && blockAt(lines, index, depth);
    if (block) {
      flush();
      parent.append(block.node);
      index = block.end;
    } else if (fence) {
      // Keep code in the plain run so literalAt sees exactly the same line breaks.
      trimBlank();
      index = appendFence(run, lines, { index, fence });
    } else {
      run.push(line);
      index++;
      continue;
    }
    while (index < lines.length && !lines[index].trim()) index++;
  }
  flush();
  addCopyButtons(parent);
  markEdges(parent);
}
