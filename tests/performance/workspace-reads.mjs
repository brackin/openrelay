// Authenticated search and receiving reads in a synthetic workspace, without network callbacks.
import assert from 'node:assert/strict';
import { conversationFixture } from '../helpers/conversation-api.mjs';
import { NativeWakeDispatcher } from '../../server/wake-dispatcher.mjs';
import { McpEventsService } from '../../server/mcp-events.mjs';
import { apiReporter } from './timing.mjs';

const f = await conversationFixture({ after() {} });
const { db, env, owner } = f;
env.NATIVE_WAKE = new NativeWakeDispatcher(db);
env.MCP_EVENTS = new McpEventsService(db);

try {
  const report = apiReporter(f);
  const receiving = (count) =>
    report(
      'Receiving for ' + count + ' agents',
      '/agents/receiving',
      ({ items }) => {
        assert.equal(items.length, count);
        assert.ok(
          items.every(
            (a) => a.native_wake.pending_wake_count === 0 && a.event_wake.pending_count === 0,
          ),
        );
      },
      owner,
    );

  await receiving(3);
  await f.expectCall(200, '/channels');
  const peers = [];
  for (let i = 0; i < 196; i++) peers.push((await f.identity('peer' + i)).id);
  await receiving(199);
  for (const id of peers.slice(0, 50)) {
    await f.createMessage({ to: [id], content: 'Orchard' });
    await f.createMessage({ to: [f.b.id], content: 'Harbor' });
  }
  for (const avatar of [null, 'x'.repeat(60000)]) {
    db.prepare('UPDATE principals SET avatar=?').run(avatar);
    const suffix = avatar ? ' with large avatars' : '';
    for (const [word, unique] of [
      ['Harbor', 1],
      ['Orchard', 50],
    ]) {
      await report(
        (unique === 1 ? '50 hits in one DM' : '50 hits in 50 DMs') + suffix,
        '/search?q=' + word + '&limit=50',
        ({ items }) => {
          assert.equal(items.length, 50);
          assert.equal(new Set(items.map((item) => item.thread_id)).size, unique);
          assert.deepEqual(
            items.map((item) => item.thread_title),
            unique === 1 ? Array(50).fill(f.b.id) : peers.slice(0, 50).reverse(),
          );
        },
      );
    }
  }
} finally {
  await Promise.all([env.NATIVE_WAKE.close(), env.MCP_EVENTS.close()]);
  db.close();
}
