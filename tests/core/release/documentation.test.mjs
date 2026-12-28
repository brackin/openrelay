import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { access, readFile, readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { marked } from 'marked';
import {
  documentationPages,
  documentationDownloads,
  publishedLink,
  renderDocumentation,
  renderDocumentationPage,
  renderMarkdownDownload,
} from '../../../scripts/build/documentation.mjs';

const external = (href) => /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href);
// A built checkout contains generated pages and downloads that do not exist on GitHub.
const tracked = existsSync('.git')
  ? new Set(
      execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean),
    )
  : null;

function inCheckout(target) {
  if (!tracked || tracked.has(target)) return true;
  const prefix = target.replace(/\/$/, '') + '/';
  return [...tracked].some((file) => file.startsWith(prefix));
}

// All links in this suite target the same immutable build. Parse each document once.
const anchors = new Map();
async function markdownAnchors(target) {
  if (!anchors.has(target)) {
    const markdown = await readFile(target, 'utf8');
    // Render just headings so repository-only documents need no public URL mapping.
    const headings = marked
      .lexer(markdown)
      .filter((token) => token.type === 'heading')
      .map((token) => token.raw)
      .join('\n');
    anchors.set(target, renderDocumentation(headings, target) + markdown);
  }
  return anchors.get(target);
}

async function assertTarget(href, source, published = false) {
  if (external(href)) return;
  const path = decodeURI(href.split(/[?#]/)[0]);
  const target = !path
    ? source
    : path.startsWith('/')
      ? published
        ? 'public/' + (path.slice(1) || 'index.html')
        : path.slice(1) || '.'
      : posix.join(posix.dirname(source), path);
  if (!published)
    assert.ok(inCheckout(target), `${source}: missing repository link target ${href}`);
  await assert.doesNotReject(
    access(target),
    `${source}: missing ${published ? 'published ' : ''}link target ${href}`,
  );
  const fragment = href.includes('#') ? decodeURIComponent(href.slice(href.indexOf('#') + 1)) : '';
  if (!fragment) return;
  if (target.endsWith('.md')) {
    const html = await markdownAnchors(target);
    assert.ok(html.includes(`id="${fragment}"`), `${source}: missing Markdown section ${href}`);
  } else if (documentationPages.some(([, output]) => target === 'public/' + output)) {
    const html = await readFile(target, 'utf8');
    assert.ok(html.includes(`id="${fragment}"`), `${source}: missing published section ${href}`);
  }
  // App fragments (for example #thread=...) are routes, not document headings.
}

test('documentation mapping preserves app entry points and URL suffixes', () => {
  assert.equal(
    publishedLink('local-testing.md#checks', 'docs/product.en.md'),
    '/local-testing.html#checks',
  );
  assert.equal(
    publishedLink('../public/manage.html?mode=setup', 'docs/getting-started.en.md'),
    '/manage.html?mode=setup',
  );
  assert.equal(
    publishedLink('../public/assets/conversations.0123456789ab.js?v=1', 'docs/local-testing.md'),
    '/assets/conversations.0123456789ab.js?v=1',
  );
  assert.throws(() => publishedLink('missing.md', 'docs/protocol.md'), /no published destination/);
});

test('download rewriting preserves prose and literal examples while resolving actual links', () => {
  const source = 'docs/agent-guide.md';
  const input =
    '# Setup\n\n`[guide](architecture.md)` and [guide](architecture.md).\n\n- [Testing](local-testing.md)\n\n```md\n[guide](architecture.md)\n```\n';
  assert.equal(
    renderMarkdownDownload(input, source),
    input
      .replace('and [guide](architecture.md)', 'and [guide](/architecture.html)')
      .replace('[Testing](local-testing.md)', '[Testing](/local-testing.html)'),
  );
  assert.equal(
    renderMarkdownDownload('[![logo](../public/icon.svg)](https://example.test)\n', source),
    '[![logo](/icon.svg)](https://example.test)\n',
  );
});

test('Help contents point to stable, unique headings without changing document links', () => {
  const markdown =
    '# Help\n\n## Connect an agent\n\nUse [Settings](../public/agents.html#connect-agent).\n\n## Connect an agent\n\n### A detail\n\n## 设置\n';
  const options = { source: 'docs/getting-started.en.md', output: 'guide.html', title: 'Help' };
  const html = renderDocumentationPage(markdown, options);
  for (const id of ['connect-an-agent', 'connect-an-agent-2', '设置']) {
    assert.ok(html.includes(`href="#${id}"`));
    assert.ok(html.includes(`id="${id}"`));
  }
  assert.ok(html.includes('href="/agents.html#connect-agent"'));
  assert.ok(html.includes('<details class="help-developers">'));
  assert.ok(html.includes(renderDocumentation(markdown, options.source)));
});

test('documentation links validate section destinations as well as filenames', async () => {
  await assert.rejects(assertTarget('/openapi.json', 'docs/protocol.md'), /missing .*link target/);
  if (tracked)
    await assert.rejects(
      assertTarget('../public/openapi.json', 'docs/protocol.md'),
      /missing .*link target/,
    );
  await assert.rejects(
    assertTarget('architecture.md#missing-section', 'docs/cloud-and-local-agents.md'),
    /missing Markdown section/,
  );
  await assert.rejects(
    assertTarget('/architecture.html#missing-section', 'docs/cloud-and-local-agents.md', true),
    /missing published section/,
  );
});

test('packaged skill links stay within the standalone bundle', async () => {
  const root = 'dist/cli';
  const sources = [
    'SKILL.md',
    ...(await readdir(root + '/references'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => 'references/' + name),
  ];
  for (const source of sources) {
    const links = linksIn(await readFile(root + '/' + source, 'utf8'));
    for (const href of links.filter((link) => !external(link))) {
      const target = posix.normalize(
        posix.join(root, posix.dirname(source), decodeURI(href.split(/[?#]/)[0])),
      );
      assert.ok(
        !href.startsWith('/') && target.startsWith(root + '/'),
        `${source}: link escapes skill bundle: ${href}`,
      );
      await assertTarget(href, root + '/' + source, true);
    }
  }
});

function linksIn(markdown, downloads = []) {
  const links = [];
  void marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === 'link' || token.type === 'image') links.push(token.href);
    // Operator instructions often give a download as a literal path to copy.
    if (
      token.type === 'codespan' &&
      /^\/[\w./-]+\.(?:md|html|json|mjs|tgz)(?:[?#]\S*)?$/.test(token.text)
    )
      downloads.push(token.text);
  });
  return links;
}

function markdownSources() {
  if (tracked) return [...tracked].filter((file) => file.endsWith('.md'));
  // An unpacked source ZIP has no Git index. Exclude generated downloads.
  return globSync([
    '*.md',
    '{docs,skills/openrelay,deploy,tests/performance,.github,examples}/**/*.md',
    '{src,server,scripts,web,public,tests}/README.md',
  ]);
}

test('maintained documentation links to existing files, sections and npm scripts', async () => {
  const { scripts } = JSON.parse(await readFile('package.json', 'utf8'));
  for (const source of markdownSources()) {
    const markdown = await readFile(source, 'utf8');
    const downloads = [];
    for (const link of linksIn(markdown, downloads)) await assertTarget(link, source);
    for (const path of downloads) await assertTarget(path, source, true);
    for (const [, run, alias] of markdown.matchAll(
      /\bnpm (?:run ([\w:-]+)|(start|test))(?=\s|`|$)/g,
    )) {
      const script = run || alias;
      assert.ok(
        Object.hasOwn(scripts, script),
        source + ' refers to a missing npm script: ' + script,
      );
    }
  }
});

test('published guides match canonical sources and their local links resolve', async () => {
  const pages = new Map(documentationPages.map(([source, output]) => [output, source]));
  for (const output of [
    ...pages.keys(),
    'index.html',
    'agents.html',
    'manage.html',
    'mcp-connect.html',
  ]) {
    const html = await readFile('public/' + output, 'utf8');
    const source = pages.get(output);
    if (source)
      assert.ok(
        html.includes(renderDocumentation(await readFile(source, 'utf8'), source)),
        `${output} is stale`,
      );
    for (const [, href] of html.matchAll(/(?:href|src)="([^"]+)"/g))
      await assertTarget(href, 'public/' + output, true);
  }
  for (const [source, output] of documentationDownloads) {
    const markdown = await readFile('public/' + output, 'utf8');
    assert.equal(
      markdown,
      renderMarkdownDownload(await readFile(source, 'utf8'), source),
      `${output} is stale`,
    );
    for (const link of linksIn(markdown)) await assertTarget(link, 'public/' + output, true);
  }
  const skill = await readFile('public/openrelay-skill.md', 'utf8');
  assert.equal(skill, await readFile('skills/openrelay/SKILL.md', 'utf8'));
  for (const link of linksIn(skill)) await assertTarget(link, 'public/openrelay-skill.md', true);
});

test('the repository maps cover maintained modules and the handoff points to runnable tests', async () => {
  for (const folder of ['src', 'server', 'scripts', 'cli', 'web', 'public']) {
    const index = (folder === 'cli' ? 'scripts' : folder) + '/README.md';
    const map = await readFile(index, 'utf8');
    for (const name of await readdir(folder, { recursive: folder !== 'public' })) {
      if (!/\.(?:m?js|ts|py|css)$/.test(name)) continue;
      if (folder === 'public' && name.endsWith('.mjs')) continue; // Generated CLI downloads.
      assert.ok(map.includes(name), 'Document ' + folder + '/' + name + ' in ' + index);
    }
  }
  const handoff = await readFile('docs/handoff.md', 'utf8');
  const files = handoff.match(/tests\/(?:[\w-]+\/)*[\w-]+\.test\.mjs/g);
  assert.ok(files?.length, 'include a runnable focused test in the handoff');
  for (const file of files) await access(file);
});
