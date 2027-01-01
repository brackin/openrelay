import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture, mcpCall } from '../../helpers/conversation-api.mjs';

async function group(f) {
  const result = await f.call('/threads', { body: { title: 'Research', members: [f.b.id] } });
  assert.equal(result.status, 201);
  return result.data.thread.id;
}

test('HTTP and MCP recover a committed group after a member is disabled, without admitting new writes', async (t) => {
  const f = await conversationFixture(t);
  const key = crypto.randomUUID();
  const args = { title: 'Plans', members: [f.b.id] };
  const create = (requestKey, title = args.title) =>
    f.call('/threads', {
      body: { ...args, kind: 'group', title },
      headers: { 'Idempotency-Key': requestKey },
    });
  const created = await create(key);
  assert.equal(created.status, 201);
  const id = created.data.thread.id;
  await f.expectCall(200, '/principals/' + f.b.id, {
    key: f.owner.key,
    method: 'PATCH',
    body: { active: false },
  });
  assert.equal((await create(key)).data.thread.id, id);
  const replay = await mcpCall(f, f.a.key, 'create_thread', { ...args, idempotency_key: key });
  assert.equal(replay.structuredContent.thread.id, id);
  assert.equal((await create(key, 'Other')).status, 409);
  assert.equal((await create(crypto.randomUUID())).data.error.code, 'invalid_recipient');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM threads WHERE title='Plans'").get().n, 1);
});

test('human observation does not permit adding members or renaming a conversation', async (t) => {
  const f = await conversationFixture(t),
    thread = await group(f),
    viewer = await f.identity('observer', 'human');
  for (const who of [f.owner, viewer]) {
    await f.expectCall(200, '/threads/' + thread, { key: who.key });
    for (const [path, method, body] of [
      ['/threads/' + thread, 'PATCH', { title: 'Changed by observer' }],
      ['/threads/' + thread + '/members', 'POST', { members: [f.c.id] }],
    ]) {
      const result = await f.call(path, { key: who.key, method, body });
      assert.equal(result.status, 403);
      assert.equal(result.data.error.code, 'thread_membership_required');
    }
  }
  assert.equal(f.db.prepare('SELECT title FROM threads WHERE id=?').get(thread).title, 'Research');
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
      .get(thread, f.c.id) ?? null,
    null,
  );
  await f.expectCall(404, '/threads/' + thread, {
    key: f.c.key,
    method: 'PATCH',
    body: { title: 'Hidden' },
  });
});

test('active participants can rename and add members; an owner can deliberately join a group first', async (t) => {
  const f = await conversationFixture(t),
    thread = await group(f);
  const rename = (title, actor = f.b) =>
    f.call('/threads/' + thread, { key: actor.key, method: 'PATCH', body: { title } });
  await expectStatus(400, rename(''));
  const renamed = await rename('Shared research');
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.thread.title, 'Shared research');
  const added = await f.call('/threads/' + thread + '/members', {
    key: f.b.key,
    body: { members: [f.c.id] },
  });
  assert.equal(added.status, 200);
  assert.ok(added.data.members.some((member) => member.id === f.c.id));
  await expectStatus(
    201,
    f.send({ thread_id: thread, content: 'Joining this conversation.' }, { key: f.owner.key }),
  );
  await expectStatus(200, rename('Joined research', f.owner));
});

for (const operation of ['rename', 'add'])
  for (const revoke of ['membership', 'active']) {
    test(`${operation} rechecks ${revoke} at the mutation boundary`, async (t) => {
      const f = await conversationFixture(t),
        thread = await group(f);
      const revokeActor = async () => {
        if (revoke === 'membership')
          f.db
            .prepare('DELETE FROM thread_members WHERE thread_id=? AND principal_id=?')
            .run(thread, f.b.id);
        else f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.b.id);
      };
      const result =
        operation === 'rename'
          ? await f.callDuringBody(
              '/threads/' + thread,
              { key: f.b.key, method: 'PATCH', body: { title: 'Unauthorized' } },
              revokeActor,
            )
          : await f.callDuringBody(
              '/threads/' + thread + '/members',
              { key: f.b.key, body: { members: [f.c.id] } },
              revokeActor,
            );
      assert.equal(result.status, 403, JSON.stringify(result.data));
      assert.equal(
        f.db.prepare('SELECT title FROM threads WHERE id=?').get(thread).title,
        'Research',
      );
      assert.equal(
        f.db
          .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
          .get(thread, f.c.id) ?? null,
        null,
      );
    });
  }

for (const mixed of [false, true]) {
  test(`member additions reject a deactivated candidate without ${mixed ? 'partially accepting a mixed batch' : 'adding them'}`, async (t) => {
    const f = await conversationFixture(t),
      thread = await group(f);
    const before = f.db
      .prepare('SELECT * FROM thread_members WHERE thread_id=? ORDER BY principal_id')
      .all(thread);
    const result = await f.callDuringBody(
      '/threads/' + thread + '/members',
      { body: { members: mixed ? [f.c.id, f.owner.id] : [f.c.id] } },
      async () => f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.c.id),
    );
    assert.equal(result.status, 400, JSON.stringify(result.data));
    assert.equal(result.data.error.code, 'invalid_recipient');
    assert.deepEqual(
      f.db
        .prepare('SELECT * FROM thread_members WHERE thread_id=? ORDER BY principal_id')
        .all(thread),
      before,
    );
  });
}

test('adding existing active members remains idempotent, including duplicates in a mixed request', async (t) => {
  const f = await conversationFixture(t),
    thread = await group(f);
  const first = await f.call('/threads/' + thread + '/members', {
    body: { members: [f.b.id, f.c.id, f.c.id] },
  });
  assert.equal(first.status, 200);
  const repeated = await f.call('/threads/' + thread + '/members', {
    body: { members: [f.c.id, f.b.id, f.c.id] },
  });
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.data.members, first.data.members);
  assert.deepEqual(
    repeated.data.members.map((member) => member.id).sort(),
    [f.a.id, f.b.id, f.c.id].sort(),
  );
});

test('a concurrent addition taking the last slot still returns the member limit without a partial insert', async (t) => {
  const f = await conversationFixture(t),
    thread = await group(f);
  for (let n = 0; n < 29; n++) {
    const member = await f.identity('member_' + n);
    f.db
      .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)')
      .run(thread, member.id);
  }
  const result = await f.callDuringBody(
    '/threads/' + thread + '/members',
    { body: { members: [f.c.id] } },
    async () =>
      f.db
        .prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)')
        .run(thread, f.owner.id),
  );
  assert.equal(result.status, 409, JSON.stringify(result.data));
  assert.equal(result.data.error.code, 'member_limit');
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS count FROM thread_members WHERE thread_id=?').get(thread)
      ?.count ?? null,
    32,
  );
  assert.equal(
    f.db
      .prepare('SELECT 1 FROM thread_members WHERE thread_id=? AND principal_id=?')
      .get(thread, f.c.id) ?? null,
    null,
  );
});
