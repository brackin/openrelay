import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { instanceApi, requestJSON } from '../../../scripts/shared/transport.mjs';
import { startEventStream } from '../../../scripts/listener/event-stream.mjs';
import { route } from '../../../scripts/shared/routes.mjs';
import { openSession } from '../../../scripts/commands/session.mjs';
import { clientUpdateNotice } from '../../../scripts/update/update.mjs';
import { cliFixture } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const json = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), { status, headers });
const url = 'https://example.invalid/api/v1/messages';
function harness(replies) {
  let clock = 0;
  const requests = [],
    delays = [];
  return {
    requests,
    delays,
    options: {
      random: () => 0,
      now: () => clock,
      wait: async (delay) => {
        delays.push(delay);
        clock += delay;
      },
      fetchImpl: async (url, options) => {
        requests.push({ url, ...options });
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
}

test('uncertain sends retry identical serialized content and one generated key', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  t.after(() =>
    assert.deepEqual(
      warnings.mock.calls.map((c) => JSON.parse(c.arguments[0]).code),
      ['request_recovered'],
    ),
  );
  const h = harness([
    new Error('private-provider-details'),
    new Response('<html>unavailable</html>', { status: 502 }),
    json({ message: { id: 'msg_1' } }),
  ]);
  assert.deepEqual(
    await requestJSON(
      url,
      { method: 'POST', token: 'fixture', send: true, body: { content: { a: 1 } } },
      h.options,
    ),
    { message: { id: 'msg_1' } },
  );
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.delays, [250, 500]);
  assert.equal(new Set(h.requests.map((r) => r.headers['Idempotency-Key'])).size, 1);
  assert.equal(new Set(h.requests.map((r) => r.body)).size, 1);
  assert.ok(h.requests.every((r) => r.redirect === 'error'));
});
test('supplied occurrence key is retained and Retry-After is honored', async () => {
  const h = harness([json({}, 429, { 'Retry-After': '2' }), json({ ok: true })]);
  await requestJSON(
    url,
    { method: 'POST', send: true, idempotencyKey: 'scheduled-fixture', body: { content: 'hello' } },
    h.options,
  );
  assert.deepEqual(h.delays, [2000]);
  assert.ok(h.requests.every((r) => r.headers['Idempotency-Key'] === 'scheduled-fixture'));
});

test('a listener observes both server cooldowns and local backoff on reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(console, 'warn', () => {});
  const replies = [
    json({}, 429, { 'Retry-After': '45' }),
    json({}, 503, { 'Retry-After': new Date(55000).toUTCString() }),
    json({}, 503, { 'Retry-After': '1' }),
    json({}, 429, { 'Retry-After': '99999999999' }),
  ];
  const onWork = t.mock.fn(),
    fetchImpl = t.mock.fn(async () => replies.shift());
  const stream = startEventStream({
    identity: { url: 'https://relay.example.test', token: 'fixture' },
    signal: t.signal,
    env: {},
    onWork,
    fetchImpl,
  });
  t.after(() => stream.close());
  await settle();
  for (const delay of [45000, 10000, 4000]) {
    const remaining = replies.length;
    t.mock.timers.tick(delay - 1);
    await settle();
    assert.equal(replies.length, remaining);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(replies.length, remaining - 1);
  }
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(
    fetchImpl.mock.callCount(),
    4,
    'an oversized cooldown cannot wrap to an immediate retry',
  );
  assert.equal(onWork.mock.callCount(), 0);
});

test('invalid header keys fail before fetch or retry and valid Latin-1 keys are preserved', async () => {
  const h = harness([json({ ok: true })]);
  for (const idempotencyKey of ['key🙂', 'key\nvalue', 'key\u007f', ' ']) {
    await assert.rejects(
      requestJSON(url, { method: 'POST', send: true, idempotencyKey }, h.options),
      (error) => {
        assert.match(error.message, /--idempotency-key.*HTTP header/);
        assert.equal(error.deliveryUncertain, undefined);
        assert.equal(error.idempotencyKey, undefined);
        return true;
      },
    );
  }
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.delays, []);
  await requestJSON(url, { method: 'POST', send: true, idempotencyKey: 'café' }, h.options);
  assert.equal(h.requests[0].headers['Idempotency-Key'], 'café');
});
test(
  'caller cancellation interrupts a long Retry-After without making another request',
  { timeout: 3000 },
  async () => {
    const controller = new AbortController();
    let requests = 0;
    const pending = requestJSON(
      url,
      { signal: controller.signal },
      {
        fetchImpl: async () => {
          requests++;
          setImmediate(() => controller.abort());
          return json({}, 503, { 'Retry-After': '10' });
        },
      },
    );
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(requests, 1);
  },
);
test('reads and acknowledgments retry, but unrelated mutations never do', async () => {
  for (const [method, path, count] of [
    ['GET', '/inbox', 2],
    ['POST', '/messages/msg_1/ack', 2],
    ['POST', '/threads', 1],
    ['PATCH', '/me', 1],
  ]) {
    const h = harness([json({}, 503), json({ ok: true })]);
    const result = requestJSON('https://example.invalid/api/v1' + path, { method }, h.options);
    if (count === 1) await assert.rejects(result, /^Error: 503:/);
    else await result;
    assert.equal(h.requests.length, count);
  }
});
test('permanent errors and long server cooldowns are not retried', async () => {
  for (const status of [400, 401, 403, 404, 409, 422]) {
    const h = harness([json({ error: { message: 'Rejected' } }, status)]);
    await assert.rejects(
      requestJSON(url, { method: 'POST', send: true }, h.options),
      new RegExp(`${status}: Rejected`),
    );
    assert.equal(h.requests.length, 1);
  }
  const h = harness([
    new Response('provider private details', { status: 503, headers: { 'Retry-After': '60' } }),
  ]);
  await assert.rejects(requestJSON(url, {}, h.options), /503: Request failed/);
  assert.deepEqual(h.delays, []);
});
test('revision conflicts preserve bounded recovery metadata without retrying or retaining private response fields', async () => {
  const h = harness([
    json(
      {
        error: {
          code: 'task_conflict',
          message: 'Read the latest version.',
          current_revision: 12,
          private_details: 'not for output',
        },
        token: 'not for output',
      },
      409,
    ),
  ]);
  await assert.rejects(
    requestJSON(
      'https://example.invalid/api/v1/tasks/tsk_fixture',
      { method: 'PATCH', send: true, body: { expected_revision: 11 }, token: 'private-key' },
      h.options,
    ),
    (error) => {
      assert.equal(error.message, '409: Read the latest version.');
      assert.equal(error.status, 409);
      assert.equal(error.code, 'task_conflict');
      assert.equal(error.current_revision, 12);
      assert.deepEqual(Object.keys(error).sort(), ['code', 'current_revision', 'status']);
      assert.equal(error.deliveryUncertain, undefined);
      assert.doesNotMatch(JSON.stringify(error), /private|not for output/);
      return true;
    },
  );
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.delays, []);
});
test('malformed API error metadata cannot become a revision or arbitrary error properties', async () => {
  for (const revision of [-1, 0, '12', 1.5, Number.MAX_SAFE_INTEGER + 1, { private: 'details' }]) {
    const h = harness([
      json(
        {
          error: {
            code: 'not a safe code\nprivate',
            message: 'Rejected',
            current_revision: revision,
          },
        },
        409,
      ),
    ]);
    await assert.rejects(requestJSON(url, {}, h.options), (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, undefined);
      assert.equal(error.current_revision, undefined);
      assert.deepEqual(Object.keys(error), ['status']);
      return true;
    });
  }
});
test('HTTP-date Retry-After, invalid dates and malformed successful JSON are bounded', async () => {
  const dated = harness([
    json({}, 503, { 'Retry-After': new Date(3000).toUTCString() }),
    json({ ok: true }),
  ]);
  await requestJSON(url, {}, dated.options);
  assert.deepEqual(dated.delays, [3000]);
  const malformed = harness([
    new Response('not json'),
    json({}, 503, { 'Retry-After': 'invalid' }),
    json({ ok: true }),
  ]);
  await requestJSON(url, {}, malformed.options);
  assert.deepEqual(malformed.delays, [250, 500]);
  const failed = harness([new Error('secret'), new Error('secret'), new Error('secret')]);
  await assert.rejects(
    requestJSON(url, {}, failed.options),
    /^Error: No response was received from the instance before the request failed \(connection error or timeout\)\. This is usually a cold start or a network hiccup; run the same command again\.$/,
  );
  assert.equal(failed.requests.length, 3);
});

test('serialized envelopes are bounded before networking, including escaped text', async () => {
  const h = harness([]);
  await assert.rejects(
    requestJSON(
      url,
      { method: 'POST', send: true, body: { content: '\0'.repeat(16384) } },
      h.options,
    ),
    /64 KiB/,
  );
  assert.equal(h.requests.length, 0);
});

test('uncertain sends expose their retry key without bodies, credentials or unsafe rerun advice', async () => {
  for (const responses of [
    [new Error('private details'), new Error('private details'), new Error('private details')],
    [new Error('private details'), json({ error: { message: 'Rejected' } }, 403)],
    [json({}, 503, { 'Retry-After': '60' })],
    [new Response('invalid JSON'), new Response('invalid JSON'), new Response('invalid JSON')],
  ]) {
    const h = harness(responses);
    await assert.rejects(
      requestJSON(
        url,
        {
          method: 'POST',
          token: 'private-token',
          send: true,
          body: { content: 'private message content' },
        },
        h.options,
      ),
      (error) => {
        assert.equal(error.deliveryUncertain, true);
        assert.equal(error.idempotencyKey, h.requests[0].headers['Idempotency-Key']);
        assert.match(error.idempotencyKey, /^[0-9a-f-]{36}$/);
        assert.doesNotMatch(
          error.message,
          /run the same command again|private details|private-token|private message content/,
        );
        assert.deepEqual(Object.keys(error).sort(), ['deliveryUncertain', 'idempotencyKey']);
        return true;
      },
    );
  }
  const permanent = harness([json({ error: { message: 'Rejected' } }, 403)]);
  await assert.rejects(
    requestJSON(url, { method: 'POST', send: true }, permanent.options),
    (error) => {
      assert.equal(error.deliveryUncertain, undefined);
      assert.equal(error.idempotencyKey, undefined);
      return true;
    },
  );
});

test('route() encodes each path value as one segment and needs one value per parameter', () => {
  assert.deepEqual(route('read_thread', 'thr_team'), { method: 'GET', path: '/threads/thr_team' });
  assert.deepEqual(route('read_task_revision', 'tsk_1', 3), {
    method: 'GET',
    path: '/tasks/tsk_1/history/3',
  });
  assert.equal(route('read_thread', 'thr_a/b?c#d').path, '/threads/thr_a%2Fb%3Fc%23d');
  assert.equal(route('read_thread', 'thr_%2F ü').path, '/threads/thr_%252F%20%C3%BC');
  assert.deepEqual(route('check_inbox'), { method: 'GET', path: '/inbox' });
  assert.throws(() => route('read_thread'), /takes 1 path values, not 0/);
  assert.throws(() => route('read_thread', 'thr_a', 'thr_b'), /takes 1 path values, not 2/);
  assert.throws(() => route('check_inbox', 'x'), /takes 0 path values, not 1/);
});

test('instanceApi always sends the route method and the identity key', async () => {
  const calls = [];
  const api = instanceApi(
    { url: 'https://openrelay.example.test/', token: 'agt_fixture' },
    async (url, options) => {
      calls.push({ url, ...options });
      return {};
    },
  );
  // A stray method or token in the options must not replace the route's.
  await api(
    route('ack_message', 'msg_1'),
    /** @type {any} */ ({
      method: 'DELETE',
      token: 'other',
      query: '?x=1',
      headers: { 'X-Fence': '1' },
    }),
  );
  assert.deepEqual(calls, [
    {
      url: 'https://openrelay.example.test/api/v1/messages/msg_1/ack?x=1',
      method: 'POST',
      token: 'agt_fixture',
      headers: { 'X-Fence': '1' },
    },
  ]);
});

test('session requests keep identity and lease fences, and scope keys to the intended write', async (t) => {
  const profile = join(await tempDirectory(t, 'relay-header-'), 'config.json');
  await writeFile(
    profile,
    JSON.stringify({
      url: 'https://fixture.example.test',
      token: 'fixture-key',
      principal_id: 'agt_fixture',
    }),
    { mode: 0o600 },
  );
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    OPENRELAY_CONFIG: profile,
    OPENRELAY_TURN: 'turn',
    OPENRELAY_RECEIVER: 'lease',
    OPENRELAY_EXPECTED_VERSION: '0',
    OPENRELAY_OPERATION_ID: 'job',
    OPENRELAY_IDEMPOTENCY_KEY: 'user-key',
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(new Headers(init.headers));
    return json({});
  });
  const { request } = await openSession('me', [], 'client.mjs');
  await request(route('read_me'));
  await request(route('update_me'), { body: { name: 'Fixture' } });
  await request(route('send_message'), { send: true, key: 'explicit', body: { content: 'hi' } });
  for (const headers of requests) {
    assert.equal(headers.get('X-OpenRelay-Expected-Principal'), 'agt_fixture');
    assert.equal(headers.get('X-OpenRelay-Receiver'), 'lease');
    assert.equal(headers.get('X-OpenRelay-Turn'), 'turn');
  }
  assert.equal(requests[0].get('If-Match'), null);
  assert.equal(requests[0].get('Idempotency-Key'), null);
  assert.equal(requests[1].get('If-Match'), '0');
  assert.equal(requests[1].get('Idempotency-Key'), 'user-key');
  assert.equal(requests[2].get('Idempotency-Key'), 'explicit');
  delete process.env.OPENRELAY_IDEMPOTENCY_KEY;
  const keyFor = async (name) => {
    await request(route('update_me'), { body: { name } });
    return requests.at(-1).get('Idempotency-Key');
  };
  const jobKey = await keyFor('first');
  assert.match(jobKey, /^[0-9a-f]{64}$/);
  assert.equal(
    await keyFor('second'),
    jobKey,
    'a reused job with changed content must conflict on the server',
  );
  delete process.env.OPENRELAY_OPERATION_ID;
  assert.notEqual(
    await keyFor('first'),
    await keyFor('second'),
    'one turn can make distinct writes',
  );
  process.env.OPENRELAY_TOKEN = 'another-key';
  const override = await openSession('me', [], 'client.mjs');
  await override.request(route('read_me'));
  assert.equal(requests.at(-1).get('X-OpenRelay-Expected-Principal'), null);
  assert.equal(requests.at(-1).get('Authorization'), 'Bearer another-key');
});

test('only quick idempotent exchanges reserve time for a stalled first attempt', async (t) => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const targets = [
    ['POST', '/messages', true, 1500],
    ['POST', '/messages/msg_1/ack', false, 1500],
    ['POST', '/inbox/ack', false, 1500],
    ['GET', '/probe', false, 1500],
    ['GET', '/me', false, 1500],
    ['GET', '/messages/msg_1', false, 1500],
    ['GET', '/messages/msg_1/receipts', false, 30000],
    ['PATCH', '/messages/msg_1', false, 30000],
    ['GET', '/principals', false, 1500, { 'X-OpenRelay-Omit-Avatar': '1' }],
    ['GET', '/principals', false, 30000],
    ['GET', '/inbox', false, 30000],
    ['POST', '/receiver/next', false, 30000],
    ['POST', '/threads', false, 30000],
  ];
  for (const [method, path, send, deadline, headers] of targets) {
    const h = harness([json({ ok: true })]);
    await requestJSON(
      'https://example.invalid/api/v1' + path,
      { method, send, headers },
      h.options,
    );
    assert.equal(deadlines.pop(), deadline, path);
  }
  const h = harness([new Error('lost'), json({ ok: true })]);
  await requestJSON(url, { method: 'POST', send: true }, h.options);
  assert.deepEqual(deadlines, [1500, 29750]);
});

test('named replies reuse the connection for both lookups and the send', async (t) => {
  const calls = [];
  const f = await cliFixture(t, async (req, res) => {
    calls.push({
      path: req.url,
      method: req.method,
      socket: req.socket,
      omit: req.headers['x-openrelay-omit-avatar'],
    });
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const message = { thread_id: 'thr_team', id: 'msg_1' };
    const reply = req.url.endsWith('/principals')
      ? { items: [{ id: 'agt_other', name: 'Other', active: 1 }] }
      : { message: body.length ? JSON.parse(Buffer.concat(body)) : message };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(reply));
  });
  const result = await f.run(
    ['reply', 'msg_1', 'Hello', '--mention', '@Other', '--idempotency-key', 'fixture'],
    'cli/openrelay.mjs',
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).message.mentions, ['agt_other']);
  assert.deepEqual(
    calls.map(({ method, path, omit }) => [method, path, omit]),
    [
      ['GET', '/api/v1/principals', '1'],
      ['GET', '/api/v1/messages/msg_1', undefined],
      ['POST', '/api/v1/messages', undefined],
    ],
  );
  assert.equal(new Set(calls.map(({ socket }) => socket)).size, 1);
  assert.equal((await f.run(['principals'], 'cli/openrelay.mjs')).code, 0);
  assert.equal(calls.at(-1).omit, undefined);
});

test('a stalled update notice stops after its own deadline without inferring permission', async (t) => {
  const latest = '9.9.9';
  await requestJSON(
    url,
    {},
    harness([json({}, 200, { 'X-OpenRelay-CLI-Version': latest })]).options,
  );
  const timeout = new AbortController();
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return timeout.signal;
  });
  let observed;
  const request = async (_target, options) => {
    observed = options?.signal;
    timeout.abort();
    observed?.throwIfAborted();
  };
  const notice = await clientUpdateNotice({ request, current: '1.0.0' });
  assert.deepEqual(deadlines, [1000]);
  assert.equal(observed, timeout.signal);
  assert.equal(notice.latest_version, latest);
  assert.equal(notice.allowed, null);
  assert.equal(notice.required, null);
});

test('a refused waiting pickup exposes its retry delay to the watch without replaying the POST', async () => {
  const h = harness([json({}, 429, { 'Retry-After': '12' })]);
  await assert.rejects(
    requestJSON('https://example.invalid/api/v1/receiver/next', { method: 'POST' }, h.options),
    { status: 429, retryAfter: '12' },
  );
  assert.equal(h.requests.length, 1);
});
