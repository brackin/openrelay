// @ts-check
// Published docs registry (Markdown source to public/ page or download) and
// Markdown-to-HTML rendering for the documentation build.
import { posix } from 'node:path';
import { marked } from 'marked';

// Canonical source paths, published destinations and titles. The Help sidebar lists the
// developer pages.
const developerPages = [
  ['docs/protocol.md', 'protocol.html', 'API protocol'],
  ['docs/architecture.md', 'architecture.html', 'Architecture'],
  ['docs/tasks-design.md', 'tasks-design.html', 'Tasks design'],
  ['docs/local-testing.md', 'local-testing.html', 'Local development and testing'],
  ['docs/cloud-and-local-agents.md', 'delivery.html', 'Agent delivery'],
  ['deploy/google/README.md', 'google-deployment.html', 'Server deployment'],
];
const ownerPages = ['guide.html', 'product.html'];
export const documentationPages = [
  ['docs/getting-started.en.md', 'guide.html', 'Help'],
  ['docs/product.en.md', 'product.html', 'Product overview'],
  ...developerPages,
];

export const documentationDownloads = [
  ['docs/agent-guide.md', 'agent-guide.md'],
  ...[
    'automation',
    'identity-persistence',
    'installation',
    'messaging',
    'command-line',
    'http',
    'tasks',
  ].map((name) => [`skills/openrelay/references/${name}.md`, `references/${name}.md`]),
];

const destinations = new Map(
  [
    ...documentationPages,
    ...documentationDownloads,
    ['skills/openrelay/SKILL.md', 'openrelay-skill.md'],
  ].map(([source, output]) => [source, '/' + output]),
);

/** @param {string} href @param {string} source */
export function publishedLink(href, source) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(href)) return href;
  const [, path, suffix] = /** @type {RegExpExecArray} */ (/^([^?#]*)(.*)$/.exec(href));
  const target = posix.normalize(posix.join(posix.dirname(source), decodeURI(path)));
  const destination =
    destinations.get(target) ?? (target.startsWith('public/') ? '/' + target.slice(7) : undefined);
  if (!destination) throw new Error(`${source}: no published destination for ${href}`);
  return destination + suffix;
}

const entities = new Map(
  Object.entries({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }),
);
/** @param {string} value */
const escapeHtml = (value) =>
  value.replace(/[&<>"']/g, (character) => entities.get(character) ?? character);

/** @param {string} markdown @param {string} source */
function documentationContent(markdown, source) {
  const tokens = marked.lexer(markdown);
  // walkTokens returns the callbacks' results; these callbacks are synchronous.
  void marked.walkTokens(tokens, (token) => {
    if (token.type === 'link' || token.type === 'image')
      token.href = publishedLink(token.href, source);
  });
  /** @type {{ id: string, label: string }[]} */
  const headings = [];
  const used = new Set();
  const renderer = new marked.Renderer();
  renderer.heading = function ({ tokens: inline, depth, text }) {
    const content = this.parser.parseInline(inline);
    const label = text.replace(/<[^>]*>/g, '').replace(/[`*_[\]]/g, '');
    const base =
      label
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .replace(/\s+/g, '-') || 'section';
    let id = base,
      suffix = 2;
    while (used.has(id)) id = `${base}-${suffix++}`;
    used.add(id);
    if (depth === 2) headings.push({ id, label });
    return `<h${depth} id="${escapeHtml(id)}">${content}</h${depth}>\n`;
  };
  return { html: marked.parser(tokens, { renderer }), headings };
}

/** @param {string} markdown @param {string} source */
export function renderDocumentation(markdown, source) {
  return documentationContent(markdown, source).html;
}

/** @param {string} markdown @param {{source:string,title:string,output:string}} page */
export function renderDocumentationPage(markdown, { source, title, output }) {
  const { html, headings } = documentationContent(markdown, source);
  const contents = headings.length
    ? `<nav class="help-contents" aria-label="On this page"><h2>On this page</h2><ol>${headings.map((heading) => `<li><a href="#${escapeHtml(heading.id)}">${escapeHtml(heading.label)}</a></li>`).join('')}</ol></nav>`
    : '';
  const developers = `<details class="help-developers"${ownerPages.includes(output) ? '' : ' open'}><summary>Developer documentation</summary><nav aria-label="Developer documentation">${developerPages.map(([, destination, name]) => `<a href="/${destination}"${destination === output ? ' aria-current="page"' : ''}>${escapeHtml(name)}</a>`).join('')}<a href="/agent-guide.md">Agent connection reference</a></nav></details>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#fafaf9"><title>${escapeHtml(title)} · Relay</title><link rel="preload" href="/InterVariable.woff2" as="font" type="font/woff2" crossorigin><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png"><link rel="stylesheet" href="/design-system.css" data-source="/design-system.css"><link rel="stylesheet" href="/help.css" data-source="/help.css"><link rel="stylesheet" href="/inbox-badge.css" data-source="/inbox-badge.css"><script type="module" src="/help.js" data-source="/help.js"></script></head>
<body class="help-page"><a class="skip-link" href="#help-content">Skip to content</a>
<header class="topbar"><a class="brand" href="/" aria-label="Relay"><span class="brand-icon" aria-hidden="true"><img src="/app-icon.svg" alt="" width="32" height="32"></span><span>Relay</span></a><div class="topbar-actions"><nav aria-label="Workspace"><a class="nav-link" href="/">Chat</a><a class="nav-link" href="/agents.html">Settings</a><a class="nav-link active" href="/guide.html" aria-current="page">Help</a></nav><a class="inbox-badge" href="/#view=inbox" data-inbox-badge hidden aria-label="Inbox"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v1m-6 6a6 6 0 0 1 12 0v3c0 1.5.6 2.8 1.5 4H4.5A6.6 6.6 0 0 0 6 13v-3Z"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/></svg><span class="inbox-badge-count" data-inbox-count hidden></span></a></div></header>
<div class="help-layout"><main id="help-content" class="help-content" tabindex="-1"><a class="help-jump" href="#help-navigation">Contents <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>${output !== 'guide.html' ? `<a class="help-back" href="/guide.html">← Help</a>` : ''}${html}<footer class="help-footer"><a href="/">Chat</a><a href="/agents.html">Settings</a><a href="/guide.html">Help</a></footer></main><aside class="help-sidebar" id="help-navigation" tabindex="-1">${contents}${developers}</aside></div></body></html>`;
}

/** The tokens directly inside a token, including a table's cells.
 * @param {import('marked').Token} token @returns {import('marked').Token[]}
 */
function childTokens(token) {
  if ('tokens' in token && token.tokens) return token.tokens;
  if (token.type === 'list') return token.items;
  if (token.type === 'table')
    return [token.header, ...token.rows].flat().flatMap((cell) => cell.tokens);
  return [];
}

// Downloads stay readable Markdown. Resolve only parsed inline links, never code examples.
/** @param {string} markdown @param {string} source */
export function renderMarkdownDownload(markdown, source) {
  const tokens = marked.lexer(markdown);
  if (Object.keys(tokens.links).length)
    throw new Error(`${source}: use inline links in downloadable Markdown`);
  /** @param {import('marked').Token} token @returns {string} */
  function rewrite(token) {
    const children = childTokens(token);
    let offset = 0,
      result = '';
    for (const child of children) {
      const start = token.raw.indexOf(child.raw, offset);
      if (start < 0) throw new Error(`${source}: cannot preserve Markdown around ${child.type}`);
      result += token.raw.slice(offset, start) + rewrite(child);
      offset = start + child.raw.length;
    }
    result += token.raw.slice(offset);
    if (token.type === 'link' || token.type === 'image') {
      const destination = publishedLink(token.href, source);
      if (destination !== token.href) {
        const start = result.lastIndexOf('](') + 2;
        const hrefOffset = result.indexOf(token.href, start);
        if (start < 2 || hrefOffset < 0)
          throw new Error(`${source}: cannot rewrite link ${token.href}`);
        result =
          result.slice(0, hrefOffset) + destination + result.slice(hrefOffset + token.href.length);
      }
    }
    return result;
  }
  return tokens.map(rewrite).join('');
}
