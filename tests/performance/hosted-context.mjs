// Body size at the hosted MCP boundary, with one short DM and a current policy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationFixture, mcpCall } from '../helpers/conversation-api.mjs';

for (const [people, length] of [
  [4, 0],
  [12, 120],
  [200, 500],
]) {
  test('hosted DM context with ' + people + ' principals', async (t) => {
    const f = await conversationFixture(t);
    const { db, a, owner } = f;
    const { sqlite } = db.prepare('SELECT sqlite_version() AS sqlite').get();
    const add = db.prepare("INSERT INTO principals(id,name,kind) VALUES (?,?,'agent')");
    for (let i = db.prepare('SELECT COUNT(*) AS n FROM principals').get().n; i < people; ++i)
      add.run('agt_fixture_' + i, 'Reader ' + i);
    db.prepare("UPDATE principals SET description=? WHERE kind='agent' AND id<>?").run(
      'a'.repeat(length),
      a.id,
    );
    const message = await f.createMessage({ to: [a.id], content: 'Ready?' }, owner);
    const args = { attention_only: true, managed: true, known_version: 1 };
    const full = await mcpCall(f, a.key, 'start', args);
    const lean = await mcpCall(f, a.key, 'start', { ...args, include_peers: false });
    const { peers, ...context } = full.structuredContent;
    assert.equal(peers.length, people - 2);
    assert.deepEqual(lean.structuredContent, context);
    assert.equal(context.inbox.items[0].id, message.id);
    const bytes = (r) => Buffer.byteLength(r.content[0].text);
    assert.ok(bytes(lean) < bytes(full));
    t.diagnostic(
      JSON.stringify({
        node: process.version,
        sqlite,
        people,
        description_bytes: length,
        full_bytes: bytes(full),
        without_peers_bytes: bytes(lean),
      }),
    );
  });
}
