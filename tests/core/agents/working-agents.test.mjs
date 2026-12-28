import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshWorking } from '../../../web/chat/chat-working.js';
import {
  stillWorking,
  workingEntries,
  workingFor,
  workingLabel,
  workingNames,
  workingSentence,
} from '../../../web/chat/working-agents.js';

const response = {
  threads: [
    {
      thread_id: 'thr_team',
      agents: [
        {
          principal_id: 'agt_muse',
          name: 'Muse',
          avatar: 'preset:muse',
          since: '2026-12-10T15:04:05.000Z',
          expires_at: '2026-12-10T15:07:05.000Z',
        },
        {
          principal_id: 'agt_grok',
          name: 'Grok Bot',
          avatar: null,
          since: '2026-12-10T15:04:40.000Z',
          expires_at: '2026-12-10T15:07:40.000Z',
          topic_root_id: 'msg_plan',
        },
      ],
    },
  ],
  server_time: '2026-12-10T15:04:47.000Z',
};

test('entries move to the page clock, so a browser clock far from the server changes nothing', () => {
  // This browser's clock is a day and a bit behind the server's.
  const receivedAt = Date.parse('2026-12-09T09:00:00.000Z');
  const threads = workingEntries(response, receivedAt),
    [muse, grok] = threads.get('thr_team');
  assert.deepEqual([...threads.keys()], ['thr_team']);
  assert.equal(muse.id, 'agt_muse');
  assert.equal(muse.avatar, 'preset:muse');
  assert.equal(grok.avatar, null);
  // The reply thread of the pickup, if any; a server without the field means none.
  assert.equal(muse.topic, null);
  assert.equal(grok.topic, 'msg_plan');
  // Picked up 42s before the response; it ends 138s after it arrived.
  assert.equal(receivedAt - muse.pickedAt, 42000);
  assert.equal(muse.expiresAt - receivedAt, 138000);
  assert.equal(receivedAt - grok.pickedAt, 7000);
  // since stays on the server clock, to compare with message times.
  assert.equal(muse.since, Date.parse('2026-12-10T15:04:05.000Z'));
  assert.deepEqual(
    stillWorking([muse, grok], receivedAt + 138000).map((agent) => agent.id),
    ['agt_grok'],
  );
  assert.deepEqual(stillWorking([muse, grok], receivedAt + 173000), []);
});

test('a loaded post ends only its author’s pickup, even across overlapping history pages', () => {
  const agents = workingEntries(response, 0).get('thr_team');
  const [muse, grok] = agents;
  const sent = (agent, ms) => ({
    sender_id: agent.id,
    created_at: new Date(agent.since + ms).toISOString(),
  });
  const messages = [sent(muse, 0), sent(grok, -1), sent(muse, -1), sent(grok, -1)];
  assert.deepEqual(stillWorking(agents, 0, messages), [grok]);
  assert.deepEqual(stillWorking(agents, 0, messages.reverse()), [grok]);
  assert.deepEqual(stillWorking(agents, grok.expiresAt, messages), []);
});

test('malformed responses and entries show nobody rather than failing', () => {
  assert.equal(workingEntries(null, 0).size, 0);
  assert.equal(workingEntries({ threads: [] }, 0).size, 0);
  assert.equal(workingEntries({ ...response, server_time: 'soon' }, 0).size, 0);
  const threads = workingEntries(
    {
      server_time: response.server_time,
      threads: [
        { thread_id: 'thr_a', agents: [{ principal_id: 'agt_x', since: 'later' }] },
        { thread_id: 7, agents: response.threads[0].agents },
        response.threads[0],
      ],
    },
    0,
  );
  assert.deepEqual([...threads.keys()], ['thr_team']);
});

test('names read as a sentence, with others counted from four agents', () => {
  assert.equal(workingSentence(['Muse']), 'Muse is working');
  assert.equal(workingSentence(['Muse', 'Grok Bot']), 'Muse and Grok Bot are working');
  assert.equal(workingNames(['Muse', 'Grok Bot', 'Codex']), 'Muse, Grok Bot and Codex');
  assert.equal(
    workingSentence(['Muse', 'Grok Bot', 'Codex', 'Hermes']),
    'Muse, Grok Bot and 2 others are working',
  );
});

test('time at work reads in whole seconds, then minutes and seconds', () => {
  assert.deepEqual(
    [0, 999, 1000, 42_500, 59_999, 60_000, 65_000, 179_000, Number.NaN].map(workingFor),
    ['', '', '1s', '42s', '59s', '1m 00s', '1m 05s', '2m 59s', ''],
  );
  assert.equal(workingSentence(['Muse'], 'replying'), 'Muse is replying');
  assert.equal(workingSentence(['Muse', 'Grok Bot'], 'replying'), 'Muse and Grok Bot are replying');
});

test('each agent’s own status replaces only its “Working” label', () => {
  const threads = workingEntries(
    {
      ...response,
      threads: [
        {
          thread_id: 'thr_team',
          agents: [{ ...response.threads[0].agents[0], status: '  Comparing flight options ' }],
        },
        { thread_id: 'thr_dm', agents: [{ ...response.threads[0].agents[1], status: '' }] },
      ],
    },
    0,
  );
  const [muse] = threads.get('thr_team'),
    [grok] = threads.get('thr_dm');
  assert.equal(muse.status, 'Comparing flight options');
  assert.equal(grok.status, null, 'an empty status is none');
  assert.equal(workingLabel(muse), 'Comparing flight options…');
  assert.equal(
    workingLabel({ ...muse, status: 'Checking the calendar...' }),
    'Checking the calendar…',
  );
  assert.equal(workingLabel({ ...muse, status: 'Almost there!' }), 'Almost there!');
  assert.equal(workingLabel(grok), 'Working');
  const reply = { ...grok, topic: 'root' };
  assert.equal(workingLabel(reply, 'main'), 'Replying in a thread…');
  assert.equal(workingLabel(reply, 'topic'), 'Working');
  assert.equal(workingLabel({ ...reply, status: 'Checking' }, 'main'), 'Checking…');
  // A server without the field means no status.
  assert.equal(workingEntries(response, 0).get('thr_team')[0].status, null);
});

test('a late missing-endpoint error cannot disable a newer working lookup', async () => {
  const working = { supported: true, requests: 0, threads: new Map([['team', []]]) };
  const state = { working, me: { id: 'human', kind: 'human' } };
  const lookup = Promise.withResolvers();
  const earlier = refreshWorking({ state, api: () => lookup.promise });
  working.requests++;
  lookup.reject({ status: 404 });
  assert.equal(await earlier, false);
  assert.equal(working.supported, true);
  assert.ok(working.threads.has('team'));
});
