// The notification badge and every page share the same recipient-scoped snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { capturePlans, planDetails } from '../../helpers/query-plans.mjs';

test('the latest eligible notification stays exact through later self, quiet and other-recipient deliveries', async (t) => {
  const { db, call, identity, owner, session } = await conversationFixture(t);
  const other = await identity('observer', 'human'),
    quiet = await identity('quiet', 'human');
  const reader =
    (cookie) =>
    async (params = 'limit=1') => {
      const response = await call('/browser/notifications?' + params, {
        key: null,
        headers: { Cookie: cookie },
      });
      assert.equal(response.status, 200);
      return response.data;
    };
  const otherCookie = await session(other);
  const own = reader(await session(owner)),
    theirs = reader(otherCookie),
    silent = reader(await session(quiet));
  assert.equal((await call('/team?metadata_only=1')).status, 200);
  db.exec(`
    INSERT INTO messages(seq,id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES
      (1,'old','thr_team','muse','text','"old"','one','x'),
      (9007199254740993,'latest','thr_team','grok','text','"latest"','two','x'),
      (9007199254740994,'quiet','thr_team','muse','text','"quiet"','three','x'),
      (9007199254740995,'own','thr_team','owner','text','"self"','four','x'),
      (9223372036854775807,'other','thr_team','muse','text','"other"','five','x');
    INSERT INTO deliveries(recipient_id,message_seq,wake_requested,acked_at) VALUES
      ('owner',1,1,'ack'), ('owner',9007199254740993,1,NULL), ('owner',9007199254740994,0,NULL),
      ('owner',9007199254740995,1,NULL), ('observer',9007199254740993,1,NULL),
      ('observer',9223372036854775807,1,NULL), ('quiet',9007199254740994,0,NULL);
    INSERT INTO browser_message_reads(principal_id,message_seq) VALUES ('owner',9007199254740993);
    UPDATE principals SET active=0 WHERE id='grok';
  `);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const page = await own();
  assert.equal(page.latest_seq, '9007199254740993');
  assert.equal(page.items[0].id, 'latest');
  assert.equal(page.unread_count, 1);
  const older = await own('unread_only=true&before=' + page.next_cursor);
  assert.equal(older.latest_seq, page.latest_seq);
  assert.equal(older.items[0].id, 'old');
  assert.equal(older.unread_count, 1);
  const second = await theirs();
  assert.equal(second.latest_seq, '9223372036854775807');
  assert.equal(second.unread_count, 2);
  assert.equal(second.next_cursor, second.latest_seq);
  assert.deepEqual(await theirs('limit=1&unread_only=true'), second);
  const previous = await theirs('before=' + second.next_cursor);
  assert.equal(previous.items[0].id, 'latest');
  assert.equal(previous.next_cursor, '9007199254740993');
  assert.deepEqual(await theirs('unread_only=true&before=' + second.next_cursor), previous);
  assert.deepEqual(await silent(), {
    items: [],
    unread_count: 0,
    latest_seq: '0',
    next_cursor: '0',
    has_more: false,
  });
  assert.equal(changes(), before);
  const marked = await call('/browser/notifications/read', {
    key: null,
    headers: { Cookie: otherCookie, Origin: origin },
    body: { through_seq: second.latest_seq },
  });
  assert.equal(marked.data.marked_read, 2);
  db.exec("INSERT INTO browser_message_reads(principal_id,message_seq) VALUES ('owner',1)");
  assert.deepEqual(await own('unread_only=true&before=101'), {
    items: [],
    unread_count: 0,
    latest_seq: page.latest_seq,
    next_cursor: '101',
    has_more: false,
  });
  assert.equal(
    (await own()).items[0].id,
    'latest',
    'history stays visible after the last unread item is marked',
  );
});

test('the badge bounds the recipient scan and checks seen rows before fetching message senders', async (t) => {
  const { db, call, session } = await conversationFixture(t);
  const browser = { key: null, headers: { Cookie: await session() } };
  const plans = capturePlans(db, (sql) => sql.includes('AS latest_seq'), planDetails);
  assert.equal((await call('/browser/notifications?limit=1', browser)).status, 200);
  assert.equal(plans.length, 1);
  const [plan] = plans;
  const count = plan.findIndex((step) =>
    /SEARCH d .*\(recipient_id=\? AND message_seq>\? AND message_seq<\?\)/.test(step),
  );
  assert.ok(count >= 0, plan.join('\n'));
  assert.match(plan[count + 1], /^SEARCH r USING COVERING INDEX/);
  assert.match(plan[count + 2], /^SEARCH m USING INTEGER PRIMARY KEY/);
  assert.doesNotMatch(plan.join('\n'), /TEMP B-TREE FOR ORDER BY/);
});
