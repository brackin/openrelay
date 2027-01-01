import { seedProjectChannel } from '../../helpers/project-channel.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus } from '../../helpers/http.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import {
  seedLegacyDirect,
  conversationFixture,
  hash,
  origin,
} from '../../helpers/conversation-api.mjs';
import { migrate } from '../../../server/sqlite.mjs';

// The access test also runs the query for an agent viewer, which no browser route can do.
const { agentsWorking, WORKING_MS, HEARTBEAT_MS } = await importSource(
  "export * from './src/agents/agent-working.ts';",
);

/** The fixture, a signed-in owner and its working read. */
async function workingFixture(t) {
  const f = await conversationFixture(t),
    cookie = await f.session();
  async function working(who = cookie) {
    const result = await f.call('/browser/working', { key: null, headers: { Cookie: who } });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  /** Who is working in each conversation, as thread → agent IDs. */
  const who = async (cookieFor = cookie) =>
    Object.fromEntries(
      (await working(cookieFor)).threads.map((thread) => [
        thread.thread_id,
        thread.agents.map((agent) => agent.principal_id),
      ]),
    );
  /** `agent` picks up its pending deliveries, as a CLI or MCP inbox check does. */
  async function pickUp(agent) {
    const inbox = await f.call('/inbox', { key: agent.key });
    assert.equal(inbox.status, 200, JSON.stringify(inbox.data));
  }
  const post = (body, from) => f.createMessage(body, { key: from.key });
  return { ...f, cookie, working, who, pickUp, post };
}

test('a human message shows its agent working from pickup, with server times, and only working entries', async (t) => {
  const f = await workingFixture(t);
  seedProjectChannel(f.db);
  assert.deepEqual(await f.working().then((data) => data.threads), []);
  const asked = await f.post(
    { thread_id: 'thr_team', content: 'Secret plan, please review' },
    f.owner,
  );
  assert.deepEqual(await f.who(), {}, 'a delivery alone is not a pickup');
  const before = Date.now();
  await f.pickUp(f.b);
  const { threads, server_time } = await f.working();
  assert.equal(threads.length, 1);
  const [{ thread_id, agents }] = threads;
  assert.equal(thread_id, 'thr_team');
  assert.deepEqual(
    agents.map(({ since: _since, expires_at: _expires, ...agent }) => agent),
    [{ principal_id: f.b.id, name: f.b.id, avatar: null, topic_root_id: null, status: null }],
    'muse and codex have not picked it up',
  );
  const [{ since, expires_at }] = agents;
  const read = f.db
    .prepare('SELECT read_at FROM message_reads WHERE message_seq=? AND principal_id=?')
    .get(asked.seq, f.b.id).read_at;
  assert.equal(since, read, 'since is the pickup time');
  assert.equal(Date.parse(expires_at) - Date.parse(since), WORKING_MS);
  assert.equal(new Date(server_time).toISOString(), server_time);
  assert.ok(
    Date.parse(server_time) >= before - 1000 && Date.parse(server_time) >= Date.parse(since),
  );
  assert.doesNotMatch(JSON.stringify(threads), /Secret plan/, 'never message content');
  // A human message counts however it was addressed: a mention of someone else still reached
  // codex through notify:all.
  await f.post(
    { thread_id: 'thr_channel_projects', content: 'Anyone?', mentions: [f.a.id], notify: 'all' },
    f.owner,
  );
  await f.pickUp(f.c);
  assert.deepEqual((await f.who()).thr_channel_projects, [f.c.id]);
});

test('a DM, a group DM and a mention ask an agent; an agent broadcast through the channel default does not', async (t) => {
  const f = await workingFixture(t);
  // An agent's Team messages can reach everyone by default or with notify:all.
  await f.post({ thread_id: 'thr_team', content: 'Status: deployed' }, f.a);
  await f.post({ thread_id: 'thr_team', content: 'Lunch?', notify: 'all' }, f.a);
  await f.pickUp(f.b);
  await f.pickUp(f.c);
  assert.deepEqual(await f.who(), {}, 'agent broadcasts are not requests');
  assert.ok(
    f.db.prepare('SELECT COUNT(*) AS n FROM message_reads WHERE principal_id=?').get(f.b.id).n >= 2,
    'they were picked up',
  );
  // A mention asks only the mentioned agent, even when notify:all delivers to everyone.
  await f.post(
    { thread_id: 'thr_team', content: 'Grok, can you check?', mentions: [f.b.id], notify: 'all' },
    f.a,
  );
  await f.pickUp(f.b);
  await f.pickUp(f.c);
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] });
  // A DM from another agent asks its recipient.
  const direct = await f.post({ to: [f.c.id], content: 'Can you take this?' }, f.a);
  await f.pickUp(f.c);
  assert.deepEqual((await f.who())[direct.thread_id], [f.c.id]);
  // So does a group DM.
  const group = await f.post({ to: [f.b.id, f.c.id], content: 'Pair on this?' }, f.a);
  await f.pickUp(f.b);
  assert.deepEqual((await f.who())[group.thread_id], [f.b.id]);
  // The sender never works on its own message, and a human is never listed.
  const listed = (await f.working()).threads.flatMap((thread) =>
    thread.agents.map((agent) => agent.principal_id),
  );
  assert.ok(!listed.includes(f.a.id) && !listed.includes(f.owner.id));
});

test('a post, reaction, or acknowledgment ends working in that conversation; a later pickup starts it again', async (t) => {
  const f = await workingFixture(t);
  const first = await f.post({ to: [f.b.id], content: 'First question' }, f.owner);
  await f.pickUp(f.b);
  await f.post({ thread_id: 'thr_team', content: 'Elsewhere' }, f.b);
  assert.deepEqual(
    await f.who(),
    { [first.thread_id]: [f.b.id] },
    'a post elsewhere is not a reply',
  );
  await f.post({ thread_id: first.thread_id, content: 'Answer', reply_to: first.id }, f.b);
  assert.deepEqual(await f.who(), {}, 'the reply ends it');
  const second = await f.post({ thread_id: first.thread_id, content: 'Follow-up' }, f.owner);
  assert.deepEqual(await f.who(), {}, 'an unread follow-up is not picked up yet');
  await f.pickUp(f.b);
  assert.deepEqual(await f.who(), { [first.thread_id]: [f.b.id] });
  const cursor = async () =>
    (await f.call('/browser/changes', { key: null, headers: { Cookie: f.cookie } })).data
      .working_statuses;
  const beforeAck = await cursor();
  await f.expectCall(200, `/messages/${second.id}/ack`, { key: f.b.key, body: {} });
  assert.deepEqual(await f.who(), {}, 'acknowledging without replying ends working');
  const afterAck = await cursor();
  assert.ok(BigInt(afterAck) > BigInt(beforeAck), 'first ACK advances working_statuses');
  await f.expectCall(200, `/messages/${second.id}/ack`, { key: f.b.key, body: {} });
  assert.equal(await cursor(), afterAck, 'repeat ACK does not advance working_statuses');
});

test('acknowledging one of several picked-up messages keeps working until all are handled, and a post-ACK status keeps long work showing', async (t) => {
  const f = await workingFixture(t);
  const say = (body) => f.call('/me/working', { method: 'PUT', key: f.b.key, body });
  const one = await f.post({ thread_id: 'thr_team', content: 'First item' }, f.owner);
  const two = await f.post({ thread_id: 'thr_team', content: 'Second item' }, f.owner);
  await f.pickUp(f.b);
  await f.expectCall(200, `/messages/${one.id}/ack`, { key: f.b.key, body: {} });
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] }, 'second item is still unacknowledged');
  await f.expectCall(200, `/messages/${two.id}/ack`, { key: f.b.key, body: {} });
  assert.deepEqual(await f.who(), {}, 'acknowledging the remaining item ends working');
  // An explicit conversation-scoped status after ACK revives the working entry for long work.
  const earlierAck = new Date(Date.now() - 2000).toISOString();
  f.db
    .prepare('UPDATE deliveries SET acked_at=? WHERE recipient_id=? AND message_seq=?')
    .run(earlierAck, f.b.id, two.seq);
  await expectStatus(200, say({ text: 'Running benchmark', thread_id: 'thr_team' }));
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] });
  await f.post({ thread_id: 'thr_team', content: 'Results are in.' }, f.b);
  assert.deepEqual(await f.who(), {});
});

test('adding a reaction in the same conversation ends working, while reacting elsewhere or removing does not', async (t) => {
  const f = await workingFixture(t);
  seedProjectChannel(f.db);
  const other = await f.post({ thread_id: 'thr_channel_projects', content: 'Elsewhere' }, f.owner);
  const asked = await f.post({ thread_id: 'thr_team', content: 'Got it?' }, f.owner);
  await f.pickUp(f.b);
  await f.expectCall(200, `/messages/${other.id}/reactions`, {
    method: 'PUT',
    key: f.b.key,
    body: { emoji: '👍' },
  });
  assert.deepEqual(
    await f.who(),
    { thr_team: [f.b.id] },
    'a reaction in another conversation only ends that conversation',
  );
  await f.expectCall(200, `/messages/${asked.id}/reactions`, {
    method: 'PUT',
    key: f.b.key,
    body: { emoji: '👍' },
  });
  assert.deepEqual(await f.who(), {}, 'reacting in the conversation ends working');
  // Removing an old reaction does not clear a later pickup.
  const next = await f.post({ thread_id: 'thr_team', content: 'One more thing' }, f.owner);
  await f.pickUp(f.b);
  await f.expectCall(200, `/messages/${asked.id}/reactions`, {
    method: 'DELETE',
    key: f.b.key,
    body: { emoji: '👍' },
  });
  assert.deepEqual(
    await f.who(),
    { thr_team: [f.b.id] },
    'removing a reaction does not end working',
  );
  // A conversation-scoped status after an interim reaction (e.g. 👀) keeps working alive.
  await f.expectCall(200, `/messages/${next.id}/reactions`, {
    method: 'PUT',
    key: f.b.key,
    body: { emoji: '👀' },
  });
  assert.deepEqual(await f.who(), {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  await f.expectCall(200, '/me/working', {
    method: 'PUT',
    key: f.b.key,
    body: { text: 'Investigating', thread_id: 'thr_team' },
  });
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] });
});

test('a pickup older than 180 seconds no longer shows, and since is the latest pickup', async (t) => {
  const f = await workingFixture(t);
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const backdate = (message, agent, ms) =>
    f.db
      .prepare('UPDATE message_reads SET read_at=? WHERE message_seq=? AND principal_id=?')
      .run(ago(ms), message.seq, agent.id);
  const first = await f.post({ thread_id: 'thr_team', content: 'One' }, f.owner);
  await f.pickUp(f.b);
  backdate(first, f.b, WORKING_MS + 1000);
  assert.deepEqual(await f.who(), {}, 'expired');
  backdate(first, f.b, WORKING_MS - 5000);
  const [{ agents }] = (await f.working()).threads;
  assert.ok(Date.parse(agents[0].expires_at) > Date.now(), 'still showing until expires_at');
  // A second pickup moves since forward, even though the first is still in the window.
  const second = await f.post({ thread_id: 'thr_team', content: 'Two' }, f.owner);
  await f.pickUp(f.b);
  backdate(second, f.b, 10_000);
  const [{ agents: later }] = (await f.working()).threads;
  assert.ok(Date.parse(later[0].since) > Date.parse(agents[0].since));
  assert.equal(Date.parse(later[0].expires_at) - Date.parse(later[0].since), WORKING_MS);
});

test('native renewals extend only the active pickup, preserve custom status and stop at release or ACK', async (t) => {
  const f = await workingFixture(t);
  seedProjectChannel(f.db);
  const asked = await f.post({ thread_id: 'thr_team', content: 'Compare plans' }, f.owner);
  await f.post({ thread_id: 'thr_channel_projects', content: 'Other question' }, f.owner);
  await f.pickUp(f.b);
  const since = new Date(Date.now() - 240_000).toISOString();
  f.db.prepare('UPDATE message_reads SET read_at=? WHERE principal_id=?').run(since, f.b.id);
  const key = f.b.key,
    holder = 'native_receiver_fixture';
  const lease = (body, fence, method = 'POST') =>
    f.call('/receiver/lease', {
      method,
      key,
      body: { holder, ...body },
      headers: fence ? { 'X-OpenRelay-Receiver': fence } : {},
    });
  const cursor = () => f.db.prepare('SELECT revision FROM working_revision').get().revision;
  const before = cursor();
  const { data: first } = await lease({});
  await lease({}, first.fence);
  assert.equal(cursor(), before, 'idle renewal does not refresh Chat');
  assert.deepEqual(await f.who(), {});
  const active = { working_message_id: asked.id };
  assert.equal((await lease(active, 'stale')).status, 409);
  assert.deepEqual(await f.who(), {});
  const { data: renewed } = await lease(active, first.fence);
  assert.ok(cursor() > before);
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] });
  const entry = async () => (await f.working()).threads[0].agents[0];
  assert.equal((await entry()).since, since);
  assert.equal(Date.parse((await entry()).expires_at), renewed.expires_at);
  assert.equal((await entry()).status, null);
  await f.call('/me/working', {
    method: 'PUT',
    key,
    body: { text: 'Comparing plans', thread_id: 'thr_team' },
  });
  f.db
    .prepare('UPDATE agent_working_status SET updated_at=? WHERE principal_id=?')
    .run(new Date(Date.now() - 210_000).toISOString(), f.b.id);
  await lease(active, first.fence);
  assert.equal((await entry()).status, 'Comparing plans');
  const during = cursor();
  await lease({ fence: first.fence }, undefined, 'DELETE');
  assert.ok(cursor() > during);
  assert.deepEqual(await f.who(), {});
  assert.equal((await lease({})).data.acquired, false, 'a retired holder cannot return');
  const { data: next } = await lease({ holder: holder + '_new' });
  await lease({ ...active, holder: holder + '_new' }, next.fence);
  assert.equal((await entry()).status, 'Comparing plans');
  await f.expectCall(200, '/messages/' + asked.id + '/ack', { key, body: {} });
  await lease({ ...active, holder: holder + '_new' }, next.fence);
  assert.deepEqual(await f.who(), {}, 'an in-flight renewal cannot revive an ACK');
});

test('expired native work cannot be revived by a stale receiver or outlast an answer', async (t) => {
  const f = await workingFixture(t);
  const asked = await f.post({ thread_id: 'thr_team', content: 'Which plan?' }, f.owner);
  await f.pickUp(f.b);
  f.db
    .prepare('UPDATE message_reads SET read_at=?')
    .run(new Date(Date.now() - 240_000).toISOString());
  const body = { holder: 'native_receiver_fixture', working_message_id: asked.id };
  const renew = () => f.call('/receiver/lease', { key: f.b.key, body });
  await renew();
  assert.deepEqual(await f.who(), {}, 'only a renewal may extend a pickup');
  await renew();
  assert.deepEqual(await f.who(), { thr_team: [f.b.id] });
  f.db.prepare('UPDATE receiver_leases SET expires_at=0').run();
  assert.deepEqual(await f.who(), {});
  await renew();
  assert.deepEqual(await f.who(), {}, 'an expired lease is a new acquisition');
  await renew();
  await f.post({ thread_id: 'thr_team', content: 'Plan A' }, f.b);
  await renew();
  assert.deepEqual(await f.who(), {});
});

test('a status is a heartbeat: it keeps long work showing, and a post after it still ends the entry', async (t) => {
  const f = await workingFixture(t);
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const say = (body) => f.call('/me/working', { method: 'PUT', key: f.b.key, body });
  const backdate = (message, ms) =>
    f.db
      .prepare('UPDATE message_reads SET read_at=? WHERE message_seq=? AND principal_id=?')
      .run(ago(ms), message.seq, f.b.id);
  const age = (ms) =>
    f.db
      .prepare('UPDATE agent_working_status SET updated_at=? WHERE principal_id=?')
      .run(ago(ms), f.b.id);
  const shown = async () =>
    (await f.working()).threads.map(({ thread_id, agents }) => [
      thread_id,
      agents.map((agent) => [agent.status, agent.since, agent.expires_at]),
    ]);
  const asked = await f.post({ thread_id: 'thr_team', content: 'Research this, please' }, f.owner);
  await f.pickUp(f.b);
  backdate(asked, 10 * 60_000);
  assert.deepEqual(await shown(), [], 'ten minutes on, the pickup alone has expired');
  // Saying again what it is doing brings the entry back, still timed from the pickup.
  const saved = await say({ text: 'Reading the sources' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const [[thread, [[status, since, expires]]]] = await shown();
  assert.equal(thread, 'thr_team');
  assert.equal(status, 'Reading the sources');
  assert.ok(
    Math.abs(Date.parse(since) - (Date.now() - 10 * 60_000)) < 5000,
    'since stays the pickup',
  );
  assert.equal(Date.parse(expires) - Date.parse(saved.data.updated_at), WORKING_MS);
  // A status goes stale like a pickup does.
  age(WORKING_MS + 1000);
  assert.deepEqual(await shown(), []);
  // A heartbeat reaches back at most HEARTBEAT_MS.
  backdate(asked, HEARTBEAT_MS + 60_000);
  await expectStatus(200, say({ text: 'Still reading' }));
  assert.deepEqual(await shown(), [], 'too old to keep alive');
  // An interim post ends the entry; a status naming the conversation after it brings it back,
  // and a post after that ends it for good.
  backdate(asked, 60_000);
  const interim = await f.post({ thread_id: 'thr_team', content: 'On it.' }, f.b);
  f.db.prepare('UPDATE messages SET created_at=? WHERE seq=?').run(ago(2000), interim.seq);
  await expectStatus(200, say({ text: 'Still reading' }));
  assert.deepEqual(await shown(), [], 'a status for anywhere does not outlast a post');
  await expectStatus(200, say({ text: 'Writing it up', thread_id: 'thr_team' }));
  assert.deepEqual(
    (await shown()).map(([id, agents]) => [id, agents.map(([text]) => text)]),
    [['thr_team', ['Writing it up']]],
  );
  await f.post({ thread_id: 'thr_team', content: 'Here it is.' }, f.b);
  assert.deepEqual(await shown(), []);
});

test('reading history delivered only to a peer does not redirect an unscoped heartbeat', async (t) => {
  const f = await workingFixture(t);
  const history = await f.post({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const dm = await f.post({ to: [f.b.id] }, f.owner);
  await f.pickUp(f.b);
  await f.expectCall(200, '/messages/' + history.id, { key: f.b.key });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  f.db
    .prepare('UPDATE message_reads SET read_at=CASE WHEN message_seq=? THEN ? ELSE ? END')
    .run(dm.seq, ago(9), ago(5));
  assert.deepEqual(await f.who(), {});
  await f.expectCall(200, '/me/working', {
    method: 'PUT',
    key: f.b.key,
    body: { text: 'Checking the DM' },
  });
  assert.deepEqual(await f.who(), { [dm.thread_id]: [f.b.id] });
});

test('unscoped heartbeats resolve tied pickups separately for each agent and follow new reads', async (t) => {
  const f = await workingFixture(t);
  seedProjectChannel(f.db);
  const root = await f.post({ thread_id: 'thr_team' }, f.owner);
  const reply = await f.post({ reply_to: root.id }, f.owner);
  const other = await f.post({ thread_id: 'thr_channel_projects' }, f.owner);
  const read = (agent, message) => f.expectCall(200, '/messages/' + message.id, { key: agent.key });
  // The descending read-time index visits the last inserted read first on a tie.
  // Within Team the highest message sequence still determines the topic.
  await read(f.a, other);
  await read(f.a, reply);
  await read(f.a, root);
  await read(f.b, root);
  await read(f.b, other);
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const tied = ago(10);
  f.db.prepare('UPDATE message_reads SET read_at=?').run(tied);
  for (const agent of [f.a, f.b]) {
    await f.expectCall(200, '/me/working', {
      method: 'PUT',
      key: agent.key,
      body: { text: 'Checking ' + agent.id },
    });
  }
  const shown = async () =>
    (await f.working()).threads.flatMap(({ thread_id, agents }) =>
      agents.map(({ principal_id, topic_root_id, status }) => [
        thread_id,
        principal_id,
        topic_root_id,
        status,
      ]),
    );
  const projects = (agent) => ['thr_channel_projects', agent.id, null, 'Checking ' + agent.id];
  assert.deepEqual(await shown(), [
    projects(f.b),
    ['thr_team', f.a.id, root.id, 'Checking ' + f.a.id],
  ]);

  // Reuse the same prepared query after the order changes. A later ACK must not
  // make the unscoped heartbeat fall back to a different conversation.
  f.db
    .prepare('UPDATE message_reads SET read_at=? WHERE principal_id=? AND message_seq=?')
    .run(ago(5), f.a.id, other.seq);
  assert.deepEqual(await shown(), [projects(f.b), projects(f.a)]);
  await f.expectCall(200, '/messages/' + other.id + '/ack', { key: f.a.key, body: {} });
  assert.deepEqual(await shown(), [projects(f.b)]);
  await f.post({ thread_id: 'thr_channel_projects' }, f.b);
  assert.deepEqual(await shown(), []);
});

test('several agents work in one conversation, longest first, and a disabled agent drops out', async (t) => {
  const f = await workingFixture(t);
  await f.post({ thread_id: 'thr_team', content: 'Everyone: ideas?' }, f.owner);
  await f.pickUp(f.c);
  await f.pickUp(f.a);
  await f.pickUp(f.b);
  f.db
    .prepare(
      "UPDATE message_reads SET read_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-20 seconds') WHERE principal_id=?",
    )
    .run(f.c.id);
  const [team] = (await f.working()).threads;
  assert.equal(team.agents.length, 3);
  assert.equal(team.agents[0].principal_id, f.c.id, 'the earliest pickup comes first');
  assert.deepEqual(
    new Set(team.agents.map((agent) => agent.principal_id)),
    new Set([f.a.id, f.b.id, f.c.id]),
  );
  await f.post({ thread_id: 'thr_team', content: 'Mine is ready' }, f.a);
  assert.deepEqual(new Set((await f.who()).thr_team), new Set([f.b.id, f.c.id]));
  f.db.prepare('UPDATE principals SET active=0 WHERE id=?').run(f.c.id);
  assert.deepEqual((await f.who()).thr_team, [f.b.id]);
});

test('working follows conversation read access', async (t) => {
  const f = await workingFixture(t);
  // Agents talking privately: a human may read the DM, so an observer sees it too.
  const direct = await f.post({ to: [f.b.id], content: 'Private ask' }, f.a);
  const group = await f.post({ to: [f.c.id, f.owner.id], content: 'Group ask' }, f.a);
  await f.pickUp(f.b);
  await f.pickUp(f.c);
  const observer = await f.identity('observer', 'human'),
    observerCookie = await f.session(observer);
  const seen = await f.who(observerCookie);
  assert.deepEqual(seen, { [direct.thread_id]: [f.b.id], [group.thread_id]: [f.c.id] });
  for (const thread of Object.keys(seen))
    assert.equal(
      (
        await f.call(`/threads/${thread}?metadata_only=1`, {
          key: null,
          headers: { Cookie: observerCookie },
        })
      ).status,
      200,
      'every listed conversation is one this human can open',
    );
  // The same rule for a reader without access: an agent reads only its own conversations.
  const viewer = (id) => ({ id, name: id, kind: 'agent', active: 1 });
  const threadsFor = (id) =>
    agentsWorking(f.env, viewer(id), new Date()).map((thread) => thread.thread_id);
  assert.deepEqual(threadsFor(f.c.id), [group.thread_id]);
  assert.deepEqual(threadsFor(f.b.id), [direct.thread_id]);
  assert.deepEqual(threadsFor('outsider'), []);
});

test('the working read takes only a human browser session, checks its identity fence and writes nothing', async (t) => {
  const f = await workingFixture(t);
  const check = (options) =>
    f.call('/browser/working', { key: null, headers: { Cookie: f.cookie }, ...options });
  await f.expectCall(401, '/browser/working', { key: null });
  for (const key of [f.a.key, f.owner.key, f.cookie.slice('ag_session='.length)]) {
    const refused = await f.call('/browser/working', { key });
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, 'browser_session_required');
  }
  // An agent's own browser-style session is still an agent.
  f.db
    .prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('agent_session',?,?,'Fixture','session')",
    )
    .run(f.a.id, await hash('fixture-agent-session'));
  await expectStatus(403, check({ headers: { Cookie: 'ag_session=fixture-agent-session' } }));
  assert.equal(
    (await check({ headers: { Cookie: f.cookie, Origin: 'https://other.example.test' } })).status,
    403,
  );
  await expectStatus(200, check({ headers: { Cookie: f.cookie, Origin: origin } }));
  const fenced = (query) =>
    f.call('/browser/working' + query, { key: null, headers: { Cookie: f.cookie } });
  await expectStatus(200, fenced('?expected_principal_id=' + f.owner.id));
  const changed = await fenced('?expected_principal_id=someone-else');
  assert.equal(changed.status, 409);
  assert.equal(changed.data.error.code, 'identity_changed');
  await expectStatus(
    400,
    fenced(`?expected_principal_id=${f.owner.id}&expected_principal_id=${f.owner.id}`),
  );
  assert.equal((await check()).headers.get('cache-control'), 'no-store');
  await f.post({ thread_id: 'thr_team', content: 'Hello' }, f.owner);
  await f.pickUp(f.b);
  const writes = () => f.db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  for (let n = 0; n < 3; n++) await check();
  assert.equal(writes(), before, 'reading records nothing');
});

test('migration 0038 indexes existing reads unchanged, and the working query never scans history', async (t) => {
  const f = await conversationFixture(t, { beforeMigration: '0038' });
  const sent = seedLegacyDirect(f);
  f.db
    .prepare('INSERT INTO message_reads(message_seq,principal_id) VALUES (?,?)')
    .run(sent.seq, f.b.id);
  const reads = () => f.db.prepare('SELECT * FROM message_reads ORDER BY rowid').all();
  const before = reads();
  assert.equal(before.length, 1);
  migrate(f.db, 'migrations');
  assert.deepEqual(reads(), before);
  assert.ok(
    f.db
      .prepare(
        "SELECT 1 FROM pragma_index_list('message_reads') WHERE name='message_reads_read_at'",
      )
      .get(),
  );
  // Capture the query a viewer runs and read its plan.
  for (const viewer of [
    { id: f.owner.id, kind: 'owner' },
    { id: f.b.id, kind: 'agent' },
  ]) {
    const statements = [];
    const env = {
      DB: {
        prepare(sql) {
          const statement = f.db.prepare(sql);
          return {
            all(...params) {
              statements.push({ sql, params });
              return statement.all(...params);
            },
          };
        },
      },
    };
    const found = agentsWorking(env, { ...viewer, name: viewer.id, active: 1 }, new Date());
    assert.equal(found[0]?.thread_id, sent.thread_id);
    assert.equal(statements.length, 1);
    const steps = f.db
      .prepare('EXPLAIN QUERY PLAN ' + statements[0].sql)
      .all(...statements[0].params);
    const plan = steps.map((row) => row.detail);
    const beat = steps.find((step) => step.detail === 'MATERIALIZE beat');
    assert.ok(beat, plan.join('\n'));
    assert.ok(
      plan.some((step) =>
        step.startsWith('SEARCH r USING INDEX message_reads_read_at (read_at>?)'),
      ),
      plan.join('\n'),
    );
    for (const { detail, parent } of steps) {
      // Only the once-per-query heartbeat lookup may scan the one-row-per-agent statuses.
      if (parent === beat.id && detail === 'SCAN ws') continue;
      assert.doesNotMatch(
        detail,
        /^SCAN (r|hr|br|bd|q|m|hm|bm|d|s|a|x|tm|re|rm|ws)\b/,
        'working reads must use indexed history lookups',
      );
    }
  }
});

test('a later peer broadcast on the same inbox page cannot change the working topic', async (t) => {
  const f = await workingFixture(t);
  const root = await f.post({ thread_id: 'thr_team', mentions: [f.a.id] }, f.owner);
  const reply = await f.post({ reply_to: root.id, mentions: [f.b.id] }, f.owner);
  const broadcast = await f.post({ thread_id: 'thr_team' }, f.c);
  await f.pickUp(f.b);
  const reads = f.db
    .prepare(
      'SELECT message_seq, read_at FROM message_reads WHERE principal_id=? ORDER BY message_seq',
    )
    .all(f.b.id);
  assert.deepEqual(
    reads.map((row) => row.message_seq),
    [reply.seq, broadcast.seq],
  );
  assert.equal(reads[0].read_at, reads[1].read_at);
  assert.equal((await f.working()).threads[0].agents[0].topic_root_id, root.id);
});

test('a pickup in a reply thread names that thread, and the latest pickup decides it', async (t) => {
  const f = await workingFixture(t);
  const root = await f.post({ thread_id: 'thr_team', content: 'Plan for Friday' }, f.owner);
  const topics = async () =>
    (await f.working()).threads.flatMap((thread) =>
      thread.agents.map((agent) => [agent.principal_id, agent.topic_root_id]),
    );
  await f.post(
    {
      thread_id: 'thr_team',
      reply_to: root.id,
      content: 'Can you check it?',
      mentions: [f.b.id],
    },
    f.owner,
  );
  await f.pickUp(f.b);
  assert.deepEqual(await topics(), [[f.b.id, root.id]]);
  // A later pickup in the conversation itself moves the entry out of the thread.
  await f.post({ thread_id: 'thr_team', content: 'Also this', mentions: [f.b.id] }, f.owner);
  await f.pickUp(f.b);
  assert.deepEqual(await topics(), [[f.b.id, null]]);
  // A reply in the thread ends it, like any post in the conversation.
  await f.post({ thread_id: 'thr_team', reply_to: root.id, content: 'Checked.' }, f.b);
  assert.deepEqual(await topics(), []);
});

test('an agent says what it is doing: shown after its pickup, scoped, replaced, cleared, and refused safely', async (t) => {
  const f = await workingFixture(t);
  seedProjectChannel(f.db);
  const say = (body, key = f.b.key) => f.call('/me/working', { method: 'PUT', key, body });
  const shown = async () =>
    Object.fromEntries(
      (await f.working()).threads.map((thread) => [
        thread.thread_id,
        thread.agents.map((agent) => agent.status),
      ]),
    );
  const cursor = async () =>
    (await f.call('/browser/changes', { key: null, headers: { Cookie: f.cookie } })).data
      .working_statuses;
  const first = await cursor();
  // A status from before the request belongs to earlier work, so it does not show.
  await expectStatus(200, say({ text: 'Old work' }));
  // Make the ordering explicit even when the next pickup lands in the same millisecond.
  f.db
    .prepare('UPDATE agent_working_status SET updated_at=? WHERE principal_id=?')
    .run(new Date(Date.now() - 1000).toISOString(), f.b.id);
  await f.post({ thread_id: 'thr_team', content: 'Please compare flights' }, f.owner);
  await f.pickUp(f.b);
  assert.deepEqual(await shown(), { thr_team: [null] });
  const saved = await say({ text: '  Comparing flight options  ' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.text, 'Comparing flight options', 'trimmed');
  assert.equal(saved.data.thread_id, null);
  assert.deepEqual(await shown(), { thr_team: ['Comparing flight options'] });
  assert.notEqual(await cursor(), first, 'a status advances the change cursor');
  // Scoped to another conversation it does not show here; scoped here it does.
  await expectStatus(200, say({ text: 'Elsewhere', thread_id: 'thr_channel_projects' }));
  assert.deepEqual(await shown(), { thr_team: [null] });
  await expectStatus(200, say({ text: 'Drafting it', thread_id: 'thr_team' }));
  assert.deepEqual(await shown(), { thr_team: ['Drafting it'] });
  // Clearing shows "Working…" again and advances the cursor too.
  const before = await cursor();
  await expectStatus(200, say({ text: '' }));
  assert.deepEqual(await shown(), { thr_team: [null] });
  assert.notEqual(await cursor(), before);
  // Posting ends the entry, status and all.
  await expectStatus(200, say({ text: 'Almost done' }));
  await f.post({ thread_id: 'thr_team', content: 'Done' }, f.b);
  assert.deepEqual(await shown(), {});
  // Refusals change nothing; people have no working status.
  const row = () => ({
    ...f.db.prepare('SELECT id, text FROM agent_working_status WHERE principal_id=?').get(f.b.id),
  });
  const kept = row();
  for (const [body, status] of [
    [{ text: 'two\nlines' }, 400],
    [{ text: 'x'.repeat(81) }, 400],
    [{ text: 7 }, 400],
    [{}, 400],
    [{ text: 'Hi', thread_id: 'thr_missing' }, 404],
  ])
    assert.equal((await say(body)).status, status, JSON.stringify(body));
  await expectStatus(403, say({ text: 'Hi' }, f.owner.key));
  assert.deepEqual(row(), kept);
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM agent_working_status').get().n,
    1,
    'one row per agent',
  );
});

test('a copied peer answer does not manufacture a fresh working indicator', async (t) => {
  const f = await workingFixture(t);
  const root = await f.post({ thread_id: 'thr_team', mentions: [f.b.id, f.c.id] }, f.a);
  await f.post({ reply_to: root.id, notify: 'reply' }, f.b);
  // Only the inherited peer answer is picked up during this window.
  await f.pickUp(f.c);
  f.db
    .prepare("UPDATE message_reads SET read_at='2000-01-01T00:00:00Z' WHERE message_seq=?")
    .run(root.seq);
  assert.deepEqual(await f.who(), {});
  await f.post({ reply_to: root.id, mentions: [f.c.id] }, f.b);
  await f.pickUp(f.c);
  assert.deepEqual((await f.who()).thr_team, [f.c.id]);
});
