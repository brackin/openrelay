// @ts-check
// A small chat-formatting subset. Build DOM nodes, never interpret message HTML.
import { addCopyButtons } from '../shared/code-copy.js';
import { el, icon } from '../shared/dom.js';
const escaped = (text, at) => {
  let count = 0;
  while (at > 0 && text[--at] === '\\') count++;
  return count % 2 === 1;
};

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
function closingRun(text, marker, index) {
  let end = text.indexOf(marker, index);
  while (end >= 0 && (text[end - 1] === '`' || text[end + marker.length] === '`'))
    end = text.indexOf(marker, end + marker.length);
  return end;
}
// A code block's content skips the rest of its opening line and its final newline.
function blockContent(text, start, end) {
  const lineEnd = text.indexOf('\n', start);
  return {
    contentStart: lineEnd >= 0 && lineEnd < end ? lineEnd + 1 : start,
    contentEnd: text[end - 1] === '\n' ? end - 1 : end,
  };
}
// Where code ends: after its closing backticks and, for a block, after the line break that follows
// them, since the block already ends a line.
const codeEnd = (
  /** @type {string} */ text,
  /** @type {number} */ after,
  /** @type {boolean} */ block,
) => after + (block && text[after] === '\n' ? 1 : 0);
// Code at start: inline between matching backtick runs, or a block of three or more backticks
// that starts a line and may run to the end of the text.
function codeAt(text, start) {
  if (text[start] !== '`' || escaped(text, start)) return null;
  // text[start] is a backtick, so this matches.
  const marker = /** @type {RegExpExecArray} */ (/^`+/.exec(text.slice(start)))[0];
  const block = marker.length >= 3 && (start === 0 || text[start - 1] === '\n');
  const found = closingRun(text, marker, start + marker.length);
  if (found < 0 && !block) return null;
  const end = found >= 0 ? found : text.length;
  const content = block
    ? blockContent(text, start + marker.length, end)
    : { contentStart: start + marker.length, contentEnd: end };
  return {
    start,
    end: codeEnd(text, end + (found >= 0 ? marker.length : 0), block),
    ...content,
    block,
  };
}

// An HTML-looking tag at start, which stays literal text.
const htmlAt = (text, start) =>
  text[start] === '<' && /^<\/?[A-Za-z][^>\n]*>/.exec(text.slice(start));

export function literalTextRanges(text) {
  const ranges = [];
  for (let index = 0; index < text.length; index++) {
    const code = codeAt(text, index);
    const html = !code && htmlAt(text, index),
      end = code ? code.end : html ? index + html[0].length : 0;
    if (end) {
      ranges.push({ start: index, end });
      index = end - 1;
    }
  }
  return ranges;
}

// A Markdown link's label and URL brackets, with how far each may run.
const LABEL = { open: '[', close: ']', limit: 2048 },
  TARGET = { open: '(', close: ')', limit: 8192 };
// The index of the bracket that closes one opened just before from, or -1 when it stays open.
// Escaped brackets do not count.
function closingBracket(text, from, { open, close, limit }) {
  let depth = 1;
  for (let index = from; index < Math.min(text.length, from + limit); index++) {
    if (escaped(text, index)) continue;
    if (text[index] === open) depth++;
    else if (text[index] === close && --depth === 0) return index;
  }
  return -1;
}
// A Markdown link at start, [label](url) or an image's ![label](url), with its URL if safe.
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
    while (raw.endsWith(close) && raw.split(close).length > raw.split(open).length)
      raw = raw.slice(0, -1);
  }
  return { raw, url: safeMessageURL(raw), end: start + raw.length };
}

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
  if (label) link.append(' ', el('span', 'source-label', label, { dir: 'auto' }));
  return link;
}

export function messageTextPreview(text) {
  const fragment = document.createDocumentFragment();
  // Keep the original address in plain-text previews without building a visual source.
  appendFormatted(fragment, text, { depth: 0, links: true, preview: true });
  return fragment.textContent;
}

/** @typedef {{ depth: number, links: boolean, preview?: boolean }} FormatContext */
const EMPHASIS = ['***', '___', '**', '__', '~~', '*', '_'];
const wordAt = (text, index) => /[\p{L}\p{N}]/u.test(text[index] || '');
// An emphasis marker opens before text, and an underscore marker never inside a word.
function opensEmphasis(text, index, marker) {
  return (
    !/\s/.test(text[index + marker.length] || ' ') &&
    !(marker.includes('_') && wordAt(text, index - 1))
  );
}
// A closing marker is not escaped, follows text, and an underscore marker ends a word.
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
// A backslash keeps the punctuation after it literal.
function escapeAt(text, index) {
  return text[index] === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/.test(text[index + 1] || '')
    ? { node: text[index + 1], end: index + 2 }
    : null;
}
function codeToken(text, index) {
  const code = codeAt(text, index);
  return (
    code && {
      node: el(
        'code',
        code.block ? 'message-code-block' : 'message-inline-code',
        text.slice(code.contentStart, code.contentEnd),
      ),
      end: code.end,
    }
  );
}
function htmlToken(text, index) {
  const html = htmlAt(text, index);
  return html ? { end: index + html[0].length } : null;
}
// A Markdown link, or a bare URL. A Markdown link to an unsafe URL stays literal.
function linkToken(text, index, context) {
  const link = linkAt(text, index);
  if (link)
    return link.url
      ? { node: labelledLink(text, link, context), end: link.end }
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
  return (
    escapeAt(text, index) ??
    codeToken(text, index) ??
    htmlToken(text, index) ??
    (context.links ? linkToken(text, index, context) : null) ??
    emphasisAt(text, index, context)
  );
}
// A link whose label keeps its formatting, without nested links.
function labelledLink(text, link, { depth }) {
  const node = messageLink(link.url);
  appendFormatted(node, text.slice(link.labelStart, link.labelEnd), {
    depth: depth + 1,
    links: false,
  });
  return node;
}
/** @param {ParentNode} parent @param {string} text @param {FormatContext} context */
function appendFormatted(parent, text, context) {
  function plain(start, end) {
    if (end > start) parent.append(text.slice(start, end));
  }
  if (context.depth >= 8) {
    plain(0, text.length);
    return;
  }
  let pending = 0,
    index = 0;
  while (index < text.length) {
    const token = tokenAt(text, index, context);
    if (!token) {
      index++;
      continue;
    }
    if (token.node === undefined) plain(pending, token.end);
    else {
      plain(pending, index);
      parent.append(token.node);
    }
    index = pending = token.end;
  }
  plain(pending, text.length);
}
/** @param {ParentNode} parent @param {string} text */
export function appendMessageText(parent, text) {
  appendFormatted(parent, text, { depth: 0, links: true });
}

// Blocks: a Markdown list item ("- ", "* ", "+ ", "• ", "1. " or "1) ") or heading ("# " to
// "###### ") on its own line, outside a code block. A block of code opens with three or more
// backticks at a line's start, as codeAt reads it.
const LIST_ITEM = /^( *)(?:[-*+•]|(\d{1,3})[.)])[ \t]+(?=\S)/;
const HEADING = /^#{1,6}[ \t]+(?=\S)/;
const QUOTE = /^ {0,3}> ?/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE = /^`{3,}/;
/** @param {string} line */
const blank = (line) => !line.trim();
/** Whether line closes a code block opened with marker: the same run of backticks, alone. */
function closesFence(line, marker) {
  return new RegExp('(^|[^`])' + marker + '([^`]|$)').test(line);
}
/** A list item's text, formatted like message text. @param {string} text */
function listItem(text) {
  const item = el('li');
  appendFormatted(item, text, { depth: 0, links: true });
  return item;
}
/**
 * A line indented under item: a nested list, or a continuation of the item's text. Returns the
 * index after it.
 * @param {HTMLElement} item @param {string[]} lines @param {number} index
 */
function deeperLine(item, lines, index) {
  if (!LIST_ITEM.test(lines[index])) {
    appendFormatted(item, '\n' + lines[index].trim(), { depth: 0, links: true });
    return index + 1;
  }
  const nested = listAt(lines, index);
  item.append(nested.node);
  return nested.end;
}
/**
 * The list starting at lines[start], with nested lists for items indented two or more spaces
 * deeper and continuation lines indented under an item. It ends at a blank line, a line at a
 * shallower depth, or an item of the other kind.
 * @param {string[]} lines @param {number} start
 * @returns {{ node: HTMLElement, end: number }}
 */
function listAt(lines, start) {
  const first = /** @type {RegExpExecArray} */ (LIST_ITEM.exec(lines[start])),
    indent = first[1].length,
    ordered = first[2] !== undefined,
    list = el(ordered ? 'ol' : 'ul', 'message-list');
  if (ordered && Number(first[2]) !== 1) list.setAttribute('start', String(Number(first[2])));
  /** @type {HTMLElement | null} */
  let item = null,
    index = start;
  for (; index < lines.length; index++) {
    const line = lines[index],
      match = LIST_ITEM.exec(line),
      depth = line.length - line.trimStart().length;
    if (item && depth >= indent + 2) {
      index = deeperLine(item, lines, index) - 1;
      continue;
    }
    if (!match || depth < indent || (match[2] !== undefined) !== ordered) break;
    item = listItem(line.slice(match[0].length));
    list.append(item);
  }
  return { node: list, end: index };
}
/** A heading line's text without its marks. @param {string} line @param {string} marks */
function headingNode(line, marks) {
  const node = el('span', 'message-heading');
  appendMessageText(node, line.slice(marks.length).replace(/[ \t]+#+[ \t]*$/, ''));
  return node;
}
/** Whether a block starts on line: a heading, quote, rule, or a list item indented at most three spaces. */
const startsBlock = (/** @type {string} */ line) =>
  HEADING.test(line) ||
  QUOTE.test(line) ||
  RULE.test(line) ||
  (LIST_ITEM.exec(line)?.[1].length ?? 4) <= 3;
/**
 * The quote starting at lines[index]: its run of "> " lines, formatted with their own blocks.
 * @param {string[]} lines @param {number} index
 */
function quoteAt(lines, index) {
  const quoted = [];
  let end = index;
  for (; end < lines.length && QUOTE.test(lines[end]); end++)
    quoted.push(lines[end].replace(QUOTE, ''));
  const node = el('blockquote', 'message-quote');
  appendMessageBlocks(node, quoted.join('\n'));
  return { node, end };
}
/**
 * Appends the block starting at lines[index] and returns the index after it.
 * @param {ParentNode} parent @param {string[]} lines @param {number} index
 */
function blockAt(parent, lines, index) {
  const line = lines[index],
    heading = HEADING.exec(line);
  if (heading) {
    parent.append(headingNode(line, heading[0]));
    return index + 1;
  }
  if (RULE.test(line)) {
    parent.append(el('hr', 'message-rule'));
    return index + 1;
  }
  const list = QUOTE.test(line) ? quoteAt(lines, index) : listAt(lines, index);
  parent.append(list.node);
  return list.end;
}
/** The last of the blank lines right after lines[index], or index when none follows. */
const lastBlank = (/** @type {string[]} */ lines, /** @type {number} */ index) => {
  while (index + 1 < lines.length && blank(lines[index + 1])) index++;
  return index;
};
/** Drops the blank lines at the end of run. @param {string[]} run */
const trimBlank = (run) => {
  while (run.length && blank(run[run.length - 1])) run.pop();
};
/**
 * A line inside a code block or opening one: the fence left open after it, and whether a block
 * closed on it. A block is spaced by its margin, so the blank lines before it leave run.
 * @param {string} line @param {string} fence @param {string[]} run
 */
function codeLine(line, fence, run) {
  if (fence)
    return closesFence(line, fence) ? { fence: '', closed: true } : { fence, closed: false };
  const opening = /** @type {RegExpExecArray} */ (FENCE.exec(line))[0];
  trimBlank(run);
  return closesFence(line.slice(opening.length), opening)
    ? { fence: '', closed: true }
    : { fence: opening, closed: false };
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
 * @param {ParentNode} parent @param {string} text
 */
export function appendMessageBlocks(parent, text) {
  const lines = text.split('\n');
  /** @type {string[]} */
  let run = [],
    fence = '';
  const flush = () => {
    trimBlank(run);
    if (run.length) appendMessageText(parent, run.join('\n'));
    run = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index],
      code = fence || FENCE.test(line);
    if (!code && startsBlock(line)) {
      flush();
      // The block, then any blank lines after it; the loop's step moves past the last of them.
      index = lastBlank(lines, blockAt(parent, lines, index) - 1);
      continue;
    }
    let closed = false;
    if (code) ({ fence, closed } = codeLine(line, fence, run));
    run.push(line);
    if (closed) index = lastBlank(lines, index);
  }
  flush();
  addCopyButtons(parent);
  markEdges(parent);
}
