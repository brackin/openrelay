import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import { BlockList } from 'node:net';
import { Readable } from 'node:stream';
import { setImmediate as settle } from 'node:timers/promises';
import { wakeFixture } from '../../helpers/wake-deadlines.mjs';
import {
  createWebhookFetcher,
  isPublicWebhookAddress,
  validateWebhookUrl,
} from '../../../server/webhook-fetch.mjs';

const publicAddress = { address: '93.184.216.34', family: 4 };
function transport({
  answer = [publicAddress],
  status = 200,
  headers = {},
  chunks = ['{"ok":true}'],
  maxResponseBytes,
  timeoutMs = 1000,
  stalled = false,
} = {}) {
  const calls = [],
    lookups = [];
  const fetcher = createWebhookFetcher({
    lookup: async (hostname, options) => {
      lookups.push({ hostname, options });
      return typeof answer === 'function' ? answer() : answer;
    },
    request: (options, callback) => {
      const req = new EventEmitter();
      calls.push({ options, req });
      req.destroy = () => {
        req.destroyed = true;
        req.incoming?.destroy();
      };
      req.end = (body) => {
        calls.at(-1).body = body;
        queueMicrotask(() => {
          if (req.destroyed || stalled) return;
          const incoming = chunks === null ? new Readable({ read() {} }) : Readable.from(chunks);
          incoming.statusCode = status;
          incoming.headers = headers;
          req.incoming = incoming;
          callback(incoming);
        });
      };
      return req;
    },
    timeoutMs,
    ...(maxResponseBytes ? { maxResponseBytes } : {}),
  });
  return { fetcher, calls, lookups };
}

// Covers alternate spellings and ranges which are not RFC1918 but still must
// not be reachable through an authenticated webhook configuration.
test('webhook address validation permits public unicast only', () => {
  for (const address of [
    '8.8.8.8',
    '93.184.216.34',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
  ])
    assert.equal(isPublicWebhookAddress(address), true, address);
  for (const address of [
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'ff02::1',
    '2001::1',
    '2001:2::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '3fff::1',
    'not-an-ip',
  ])
    assert.equal(isPublicWebhookAddress(address), false, address);
});

test('callback URLs reject local aliases, unsafe ports, credentials and alternate IP spellings', () => {
  for (const url of [
    'http://callback.example.com/a',
    'https://name:password@callback.example.com/a',
    'https://callback.example.com:8443/a',
    'https://callback.example.com/a#fragment',
    'https://localhost/a',
    'https://metadata.google.internal/a',
    'https://callback.local/a',
    'https://callback.example.com./a',
    'https://127.1/a',
    'https://0x7f000001/a',
    'https://2130706433/a',
    'https://[::ffff:127.0.0.1]/a',
  ])
    assert.throws(() => validateWebhookUrl(url), { code: 'destination_blocked' }, url);
  assert.equal(
    validateWebhookUrl('https://callback.example.com/path?subscription=one').hostname,
    'callback.example.com',
  );
});

test('checked DNS address is pinned while hostname, certificate verification and exact signed bytes are preserved', async () => {
  const f = transport({ answer: [{ address: '2606:4700:4700::1111', family: 6 }, publicAddress] });
  const body = '{"eventId":"fixture","data":{}}';
  const response = await f.fetcher('https://callback.example.com/events?subscription=one', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json', 'webhook-signature': 'v1,fixture' },
    redirect: 'error',
  });
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(f.lookups.length, 1);
  const { options } = f.calls[0];
  assert.equal(options.hostname, 'callback.example.com');
  assert.equal(options.servername, 'callback.example.com');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false);
  assert.equal(options.path, '/events?subscription=one');
  assert.equal(f.calls[0].body.toString(), body);
  assert.equal(options.headers['content-length'], String(Buffer.byteLength(body)));
  assert.equal(options.headers['webhook-signature'], 'v1,fixture');
  const address = await new Promise((resolve, reject) =>
    options.lookup('callback.example.com', {}, (error, address, family) =>
      error ? reject(error) : resolve({ address, family }),
    ),
  );
  assert.deepEqual(address, publicAddress);
  const all = await new Promise((resolve, reject) =>
    options.lookup('callback.example.com', { all: true }, (error, values) =>
      error ? reject(error) : resolve(values),
    ),
  );
  assert.deepEqual(all, [publicAddress]);
  assert.equal(f.lookups.length, 1, 'connection lookup never consults DNS again');
});

test('a pinned fallback selects a second public address of the same family before one POST', async (t) => {
  const posts = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push({ method: req.method, path: req.url, body });
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const second = { address: '93.184.216.35', family: 4 };
  const blockList = new BlockList();
  blockList.addAddress('127.0.0.2');
  const answers = [
    { address: '2606:4700:4700::1111', family: 6 },
    publicAddress,
    publicAddress,
    second,
    { address: '93.184.216.36', family: 4 },
  ];
  let dns = 0,
    requests = 0;
  const seen = [];
  const fetcher = createWebhookFetcher({
    lookup: async () => {
      dns++;
      return answers;
    },
    request(options, receive) {
      requests++;
      assert.equal(options.servername, 'callback.example.com');
      assert.equal(options.rejectUnauthorized, true);
      assert.equal(options.agent, false);
      // Exercise Node's TCP selection with local substitutes only. A blocked
      // first socket must never receive the body or cause a second HTTP call.
      return request(
        {
          hostname: options.hostname,
          path: options.path,
          method: options.method,
          agent: options.agent,
          headers: options.headers,
          autoSelectFamily: options.autoSelectFamily,
          autoSelectFamilyAttemptTimeout: options.autoSelectFamilyAttemptTimeout,
          protocol: 'http:',
          port: server.address().port,
          blockList,
          lookup(name, args, done) {
            options.lookup(name, args, (error, result, family) => {
              if (error) return done(error);
              const pinned = args.all ? result : [{ address: result, family }];
              seen.push(...pinned);
              const addresses = pinned.map(({ address }) => ({
                address: address === second.address ? '127.0.0.1' : '127.0.0.2',
                family: 4,
              }));
              if (args.all) done(null, addresses);
              else done(null, addresses[0].address, 4);
            });
          },
        },
        receive,
      );
    },
  });
  const result = await fetcher('https://callback.example.com/events', {
    method: 'POST',
    body: 'fixture',
    headersOnly: true,
  });
  assert.equal(result.status, 204);
  assert.deepEqual(seen, [publicAddress, second]);
  assert.equal(dns, 1);
  assert.equal(requests, 1);
  assert.deepEqual(posts, [{ method: 'POST', path: '/events', body: 'fixture' }]);
});

test('mixed and rebound DNS answers never open an unsafe connection', async () => {
  for (const address of ['127.0.0.1', '169.254.169.254', '::ffff:7f00:1', 'fd00::1']) {
    const f = transport({
      answer: [
        publicAddress,
        { address: '93.184.216.35', family: 4 },
        { address, family: address.includes(':') ? 6 : 4 },
      ],
    });
    await assert.rejects(f.fetcher('https://callback.example.com/events'), {
      code: 'destination_blocked',
    });
    assert.equal(f.calls.length, 0);
  }
  let count = 0;
  const f = transport({
    answer: () => (++count === 1 ? [publicAddress] : [{ address: '10.0.0.1', family: 4 }]),
  });
  await f.fetcher('https://callback.example.com/events');
  await assert.rejects(f.fetcher('https://callback.example.com/events'), {
    code: 'destination_blocked',
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.lookups.length, 2, 'each new request revalidates DNS');
});

test('redirects never forward authorization and response bodies have a strict size cap', async () => {
  const redirect = transport({
    status: 302,
    headers: { location: 'https://127.0.0.1/secret' },
    chunks: ['redirect'],
  });
  const result = await redirect.fetcher('https://callback.example.com/events', {
    method: 'POST',
    body: '{}',
    headers: { Authorization: 'Bearer fixture' },
    redirect: 'follow',
  });
  assert.equal(result.status, 302);
  assert.equal(redirect.calls.length, 1);
  for (const options of [{ headers: { 'content-length': '50' } }, { chunks: ['12345', '67890'] }]) {
    const f = transport({ ...options, maxResponseBytes: 8 });
    await assert.rejects(f.fetcher('https://callback.example.com/events'), {
      code: 'response_too_large',
    });
    assert.equal(f.calls[0].req.destroyed, true);
  }
});

test('native and MCP outboxes settle on status even if the body never ends', async (t) => {
  const { f, wake, events } = await wakeFixture(t);
  t.after(() => Promise.all([wake.close(), events.close()]));
  const native = transport({ chunks: null });
  const mcp = transport({ status: 202, chunks: null });
  wake.fetcher = native.fetcher;
  events.fetcher = mcp.fetcher;
  const message = await f.createMessage({ thread_id: 'thr_team' }, f.owner);
  const stamp = Date.now() + 1000;
  wake.clock = events.clock = () => stamp;
  wake.tick();
  events.tick();
  await settle();
  for (const [table, callback] of [
    ['native_wake_queue', native],
    ['mcp_event_queue', mcp],
  ]) {
    const row = f.db
      .prepare(`SELECT accepted_seq FROM ${table} WHERE target_seq=? AND state='accepted'`)
      .get(message.seq);
    assert.equal(row?.accepted_seq, message.seq, table);
    assert.equal(callback.calls.length, 1);
    assert.equal(callback.calls[0].req.incoming.destroyed, true);
  }
});

test('headers-only callbacks retain retry instructions and reject oversized declarations', async () => {
  const url = 'https://callback.example.com/events';
  const init = { method: 'POST', body: '{}', headersOnly: true };
  const retry = transport({ status: 429, headers: { 'retry-after': '90' }, chunks: null });
  const response = await retry.fetcher(url, init);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '90');
  assert.equal(response.body, null);
  const oversized = transport({ headers: { 'content-length': '50' }, maxResponseBytes: 8 });
  await assert.rejects(oversized.fetcher(url, init), { code: 'response_too_large' });
  assert.equal(oversized.calls[0].req.destroyed, true);
});

test('aborts and deadlines stop pending DNS or requests without disclosing target values', async () => {
  const control = new AbortController();
  control.abort();
  const f = transport();
  await assert.rejects(
    f.fetcher('https://callback.example.com/events', { signal: control.signal }),
    { code: 'aborted' },
  );
  assert.equal(f.lookups.length, 0);
  assert.equal(f.calls.length, 0);
  const slow = transport({ stalled: true, timeoutMs: 10 });
  await assert.rejects(
    slow.fetcher('https://callback.example.com/events'),
    (error) => error.code === 'timeout' && !error.message.includes('callback.example.com'),
  );
  assert.equal(slow.calls[0].req.destroyed, true);
  const ongoing = transport({ stalled: true });
  const abort = new AbortController();
  const pending = ongoing.fetcher('https://callback.example.com/events', { signal: abort.signal });
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort();
  await assert.rejects(pending, { code: 'aborted' });
  assert.equal(ongoing.calls[0].req.destroyed, true);
  let finishDNS;
  let connected = false;
  const late = createWebhookFetcher({
    lookup: () =>
      new Promise((resolve) => {
        finishDNS = resolve;
      }),
    request: () => {
      connected = true;
    },
    timeoutMs: 10,
  });
  const wait = late('https://callback.example.com/events');
  await assert.rejects(wait, { code: 'timeout' });
  finishDNS([publicAddress]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connected, false);
});

test('caller headers cannot override destination routing or body framing', async () => {
  for (const headers of [
    { Host: 'metadata.google.internal' },
    { Connection: 'upgrade' },
    { 'Transfer-Encoding': 'chunked' },
  ]) {
    const f = transport();
    await assert.rejects(
      f.fetcher('https://callback.example.com/events', { method: 'POST', body: '{}', headers }),
      { code: 'invalid_request' },
    );
    assert.equal(f.calls.length, 0);
  }
  const f = transport();
  await f.fetcher('https://callback.example.com/events', {
    method: 'POST',
    body: '{}',
    headers: { 'Content-Length': '999' },
  });
  assert.equal(f.calls[0].options.headers['content-length'], '2');
});
