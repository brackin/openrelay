import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const ask = (f, id, question, who = f.a) =>
  f.call('/topics/' + id + '/owner-question', { key: who.key, method: 'PUT', body: { question } });
const clear = (f, id, who = f.owner) =>
  f.call('/topics/' + id + '/owner-question', { key: who.key, method: 'DELETE' });
const listed = async (f, who = f.owner) =>
  (await f.call('/owner-questions', { key: who.key })).data;
// Every trace a write could leave for an agent: messages, deliveries and queued wakes.
const traces = (f) =>
  ['messages', 'deliveries', 'native_wake_queue', 'mcp_event_queue'].map(
    (table) => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
  );

test('a member asks the owner about a topic; asking again replaces it and the asker or owner resolves it', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id, f.c.id], content: 'Which hotel for the offsite?' }))
    .data.message;
  const reply = (await f.send({ reply_to: root.id, content: 'Both are free' }, { key: f.b.key }))
    .data.message;
  const before = traces(f);

  const asked = await ask(f, reply.id, '  Book the Hilton or the Marriott?  ');
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.topic_root_id, root.id, 'a reply resolves to its topic');
  assert.equal(asked.data.thread_id, root.thread_id);
  assert.deepEqual(
    { ...asked.data.owner_question, asked_at: undefined },
    {
      question: 'Book the Hilton or the Marriott?',
      asked_by: f.a.id,
      asked_by_name: f.a.id,
      asked_at: undefined,
    },
  );
  assert.deepEqual(traces(f), before, 'asking sends nothing and wakes no one');
  const again = await ask(f, root.id, 'Book the Hilton or the Marriott?');
  assert.equal(
    again.data.owner_question.asked_at,
    asked.data.owner_question.asked_at,
    'the same question again changes nothing',
  );

  const replaced = await ask(f, root.id, 'Hilton, Marriott or neither?', f.b);
  assert.equal(
    replaced.data.owner_question.asked_by,
    f.b.id,
    'asking again takes over the question',
  );
  assert.equal(replaced.data.owner_question.question, 'Hilton, Marriott or neither?');
  const waiting = await listed(f);
  assert.equal(waiting.total, 1, 'one open question per topic');
  assert.deepEqual(
    { ...waiting.items[0], asked_at: undefined },
    {
      topic_root_id: root.id,
      thread_id: root.thread_id,
      question: 'Hilton, Marriott or neither?',
      asked_by: f.b.id,
      asked_by_name: f.b.id,
      asked_at: undefined,
      excerpt: 'Which hotel for the offsite?',
      conversation: { title: 'New group', kind: 'group' },
    },
  );

  for (const who of [f.a, f.c]) {
    const refused = await clear(f, root.id, who);
    assert.equal(refused.status, 403, 'only the owner or whoever asked clears it');
    assert.equal(refused.data.error.code, 'forbidden');
  }
  const cleared = await clear(f, reply.id, f.b);
  assert.deepEqual(cleared.data, {
    topic_root_id: root.id,
    thread_id: root.thread_id,
    owner_question: null,
  });
  assert.equal((await clear(f, root.id, f.c)).status, 200, 'nothing open: clearing is a no-op');
  assert.equal((await listed(f)).total, 0);
  assert.deepEqual(traces(f), before, 'clearing sends nothing either');

  await ask(f, root.id, 'Still need a hotel call', f.c);
  await expectStatus(
    201,
    f.send({ reply_to: root.id, content: 'Let me think' }, { key: f.owner.key }),
  );
  assert.equal((await listed(f)).total, 1, 'the owner replying does not resolve it');
  assert.equal(
    (await clear(f, root.id, f.owner)).data.owner_question,
    null,
    'the owner resolves it',
  );
  assert.equal((await listed(f)).total, 0);
});

test('topic reads, lists and status carry an open question; open topics read as before', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ thread_id: 'thr_team', content: 'Budget for the trip?' })).data
    .message;
  const other = (await f.send({ thread_id: 'thr_team', content: 'Unrelated' })).data.message;
  const question = (await ask(f, root.id, 'Approve a $2k budget?')).data.owner_question;

  const topic = (await f.call('/topics/' + root.id, { key: f.c.key })).data;
  assert.deepEqual(topic.owner_question, question);
  const compactTopic = (await f.call('/topics/' + root.id + '?compact=1', { key: f.c.key })).data;
  assert.deepEqual(compactTopic.owner_question, question, 'compact reads keep it');
  const caughtUp = (await f.call('/topics/' + root.id + '/catch-up', { key: f.c.key })).data;
  assert.deepEqual(caughtUp.topic.owner_question, question);
  for (const path of ['/threads/thr_team/topics', '/threads/thr_team/topics?compact=1']) {
    const items = (await f.call(path, { key: f.b.key })).data.items;
    assert.deepEqual(items.find((item) => item.id === root.id).owner_question, question);
    assert.equal('owner_question' in items.find((item) => item.id === other.id), false);
  }
  const team = (await f.call('/team?compact=1', { key: f.b.key })).data.topics.items;
  assert.deepEqual(team.find((item) => item.id === root.id).owner_question, question);
  const status = (
    await f.call(`/threads/thr_team/topics/status?message_ids=${root.id},${other.id}`, {
      key: f.owner.key,
    })
  ).data.items;
  assert.deepEqual(status[0].owner_question, question);
  assert.equal('owner_question' in status[1], false);
  assert.equal(
    'owner_question' in (await f.call('/topics/' + other.id, { key: f.c.key })).data,
    false,
  );
});

test('closing a thread resolves its question, and a closed thread takes no new one', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ to: [f.b.id], content: 'Ship it?' })).data.message;
  await ask(f, root.id, 'OK to ship on Friday?');
  const closed = await f.call('/topics/' + root.id + '/closed', {
    key: f.owner.key,
    method: 'PUT',
    body: { closed: true },
  });
  assert.equal(closed.status, 200);
  assert.equal((await listed(f)).total, 0, 'closing resolves the question');
  assert.equal('owner_question' in (await f.call('/topics/' + root.id)).data, false);
  const refused = await ask(f, root.id, 'And Monday?');
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, 'thread_closed');
  await f.call('/topics/' + root.id + '/closed', {
    key: f.owner.key,
    method: 'PUT',
    body: { closed: false },
  });
  assert.equal((await ask(f, root.id, 'And Monday?')).status, 200, 'reopened, it can be asked');
  assert.equal((await listed(f)).total, 1);
});

test('questions follow topic visibility, and only members ask', async (t) => {
  const f = await conversationFixture(t),
    outsider = await f.identity('outsider'),
    viewer = await f.identity('viewer', 'human');
  const root = (await f.send({ to: [f.b.id], content: 'Private plan' })).data.message;
  await ask(f, root.id, 'Can we spend this?');
  for (const response of [
    await ask(f, root.id, 'Me too', outsider),
    await clear(f, root.id, outsider),
    await ask(f, 'msg_missing', 'Anything'),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.data.error.message, 'Topic not found.');
  }
  const observer = await ask(f, root.id, 'Can I weigh in?', viewer);
  assert.equal(observer.status, 403, 'a person who only observes cannot ask');
  assert.equal(observer.data.error.code, 'thread_membership_required');
  for (const agent of [f.a, outsider])
    await expectStatus(403, f.call('/owner-questions', { key: agent.key }));
  assert.equal((await listed(f, viewer)).total, 1, 'people can read every conversation');
  assert.equal((await listed(f, viewer)).items[0].conversation.kind, 'direct');
  assert.equal(
    (await listed(f)).items[0].conversation.title,
    f.b.id,
    'a DM is named after the other person, for its members, else its stored title',
  );
});

test('a question is one short line of plain text', async (t) => {
  const f = await conversationFixture(t);
  const root = (await f.send({ thread_id: 'thr_team' })).data.message;
  for (const question of [
    '',
    '   ',
    'x'.repeat(201),
    'Two\nlines',
    'Line\u2028break',
    'New\u2029paragraph',
    'Tab\there',
    '\u202eflip',
    7,
  ])
    assert.equal((await ask(f, root.id, question)).status, 400, JSON.stringify(question));
  await expectStatus(
    400,
    f.call('/topics/' + root.id + '/owner-question', {
      key: f.a.key,
      method: 'PUT',
      body: {},
    }),
  );
  await expectStatus(200, ask(f, root.id, 'y'.repeat(200)));
  assert.equal((await ask(f, root.id, 'Ship 🚀 or 👩‍💻 more?')).status, 200, 'emoji are fine');
  await expectStatus(
    404,
    f.call('/topics/' + root.id + '/owner-question', { key: f.a.key, method: 'POST' }),
  );
});

test('the browser change cursor moves when a question is asked, replaced or resolved', async (t) => {
  const f = await conversationFixture(t),
    cookie = await f.session();
  const cursor = async () =>
    (await f.call('/browser/changes', { key: null, headers: { Cookie: cookie } })).data
      .owner_questions;
  const root = (await f.send({ thread_id: 'thr_team' })).data.message;
  const seen = [await cursor()];
  await ask(f, root.id, 'First?');
  seen.push(await cursor());
  await ask(f, root.id, 'First?');
  assert.equal(await cursor(), seen.at(-1), 'an unchanged question leaves it');
  await ask(f, root.id, 'Second?', f.b);
  seen.push(await cursor());
  await clear(f, root.id);
  seen.push(await cursor());
  await clear(f, root.id);
  assert.equal(await cursor(), seen.at(-1), 'nothing to clear leaves it');
  assert.deepEqual(
    seen.map(Number),
    seen.map(Number).toSorted((a, b) => a - b),
  );
  assert.equal(new Set(seen).size, 4);
});
