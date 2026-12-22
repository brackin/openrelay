import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
test('every app surface defines the design tokens its styles require', async () => {
  for (const page of ['index', 'agents', 'manage', 'mcp-connect', 'guide']) {
    const html = await readFile(new URL('../public/' + page + '.html', import.meta.url), 'utf8');
    const sources = [...html.matchAll(/data-source="\/([^"<>]+\.css)"/g)].map((match) => match[1]);
    assert.ok(sources.length, page + ' must declare its editable stylesheet sources');
    const css = (
      await Promise.all(
        sources.map((source) => readFile(new URL('../public/' + source, import.meta.url), 'utf8')),
      )
    ).join('\n');
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
    const required = new Set([...css.matchAll(/var\((--[\w-]+)\s*\)/g)].map((match) => match[1]));
    assert.deepEqual(
      [...required].filter((name) => !defined.has(name)),
      [],
      page + ' has unresolved design tokens',
    );
  }
});
test('app keeps consistent branding and one conversation interface with shared Settings styling', async () => {
  const [icon, html, management, app, access, receipts] = await Promise.all(
    [
      'public/icon.svg',
      'public/index.html',
      'public/manage.html',
      'public/app.js',
      'public/access.js',
      'public/read-receipts.js',
    ].map((p) => readFile(new URL('../' + p, import.meta.url), 'utf8')),
  );
  assert.match(icon, /viewBox="0 0 64 64"/);
  assert.doesNotMatch(html, /conversation-graph|identity-perspective|Synthetic example/);
  assert.match(html, /data-source="\/conversations\.js"/);
  assert.match(management, /data-source="\/design-system\.css"/);
  assert.match(management, /data-source="\/agents\.css"/);
  assert.doesNotMatch(management, /id="(?:conversations|message-list|compose-form|thread-list)"/);
  assert.doesNotMatch(
    app,
    /from ['"]\.\/(?:chat-sync|chat-composer|chat-notifications|chat-content)\.js['"]/,
  );
  assert.match(access, /location\.assign\('\/#thread='/);
  assert.match(receipts, /No read receipt yet/);
  assert.match(receipts, /receipt\.readers/);
  assert.doesNotMatch(
    receipts,
    /processed===|\.acked_at/,
    'an agent read icon must not be inferred from processing ACKs',
  );
  assert.match(html, /aria-busy="false"/);
  assert.match(management, /aria-labelledby="modal-title"/);
});
