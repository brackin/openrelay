import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatusFor } from '../../helpers/http.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';
import { migrate, openDatabase } from '../../../server/sqlite.mjs';
import { worker } from '../../helpers/worker.mjs';
const { notifyPush } = await importSource(
  "export {notifyPush} from './src/delivery/push-delivery.ts';",
);
let db, owner, agent, cookie;
const privateKeys = new Map();
const origin = 'https://push.test';
async function api(path, { key = owner, body, method = body ? 'POST' : 'GET', headers = {} } = {}) {
  return worker.fetch(
    new Request(origin + '/api/v1' + path, {
      method,
      headers: {
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    {
      DB: db,
      ASSETS: { fetch: () => new Response('asset') },
      SETUP_SECRET: 'push-private-fixture-secret',
    },
  );
}
const expectApi = expectStatusFor(api);
const encode = (b) => Buffer.from(b).toString('base64url');
async function subscription(endpoint = 'https://fcm.googleapis.com/fcm/send/private-device') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  privateKeys.set(endpoint, pair.privateKey);
  return {
    endpoint,
    keys: {
      p256dh: encode(await crypto.subtle.exportKey('raw', pair.publicKey)),
      auth: encode(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}
async function decodePush(sub, call) {
  const bytes = new Uint8Array(call.options.body),
    serverPoint = bytes.slice(21, 21 + bytes[20]),
    clientPoint = Buffer.from(sub.keys.p256dh, 'base64url');
  const serverKey = await crypto.subtle.importKey(
    'raw',
    serverPoint,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverKey },
    privateKeys.get(sub.endpoint),
    256,
  );
  const hkdf = async (ikm, salt, info, bits) =>
    crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info },
      await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']),
      bits,
    );
  const ikm = await hkdf(
    shared,
    Buffer.from(sub.keys.auth, 'base64url'),
    Buffer.concat([Buffer.from('WebPush: info\0'), clientPoint, serverPoint]),
    256,
  );
  const cek = await hkdf(
      ikm,
      bytes.slice(0, 16),
      Buffer.from('Content-Encoding: aes128gcm\0'),
      128,
    ),
    iv = await hkdf(ikm, bytes.slice(0, 16), Buffer.from('Content-Encoding: nonce\0'), 96);
  const plaintext = Buffer.from(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']),
      bytes.slice(21 + bytes[20]),
    ),
  );
  let marker = plaintext.length - 1;
  while (plaintext[marker] === 0) marker--;
  assert.equal(plaintext[marker], 2);
  return JSON.parse(plaintext.subarray(0, marker).toString());
}
before(async () => {
  db = openDatabase(':memory:');
  migrate(db, 'migrations');
  owner = (
    await (
      await api('/setup', {
        key: null,
        body: { name: 'Owner', setup_secret: 'push-private-fixture-secret' },
      })
    ).json()
  ).access_key;
  agent = await (await api('/agents', { body: { name: 'Muse' } })).json();
  const r = await api('/session', {
    key: null,
    body: { access_key: owner },
    headers: { Origin: origin },
  });
  cookie = r.headers.get('set-cookie').split(';')[0];
});
after(() => db.close());
const browser = (body, method) => ({
  key: null,
  body,
  method,
  headers: { Cookie: cookie, Origin: origin },
});
test('only authenticated browsers can subscribe; invalid endpoints, redirects and keys cannot become outbound requests', async () => {
  await expectApi(401, '/push/key', { key: null });
  await expectApi(403, '/push/key');
  await expectApi(403, '/push/key', { key: agent.token.token });
  for (const endpoint of [
    'http://fcm.googleapis.com/send',
    'https://127.0.0.1/',
    'https://fcm.googleapis.com.attacker.test/',
    'https://fcm.googleapis.com:444/send',
    'https://user:password@fcm.googleapis.com/send',
  ])
    await expectApi(400, '/push/subscriptions', browser(await subscription(endpoint)));
  await expectApi(
    400,
    '/push/subscriptions',
    browser({
      endpoint: 'https://fcm.googleapis.com/fcm/send/a',
      keys: { p256dh: 'invalid', auth: 'invalid' },
    }),
  );
  const foreign = browser(await subscription());
  foreign.headers.Origin = 'https://foreign.test';
  await expectApi(403, '/push/subscriptions', foreign);
});
test('per-instance keys remain stable across simultaneous first use and never expose the private key', async () => {
  const values = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const r = await api('/push/key', browser());
      assert.equal(r.status, 200);
      return r.json();
    }),
  );
  assert.equal(new Set(values.map((v) => v.public_key)).size, 1);
  for (const value of values) {
    assert.deepEqual(Object.keys(value), ['public_key']);
    assert.equal(Buffer.from(value.public_key, 'base64url').length, 65);
  }
});
test('push payloads are encrypted, target valid recipient sessions, and expired subscriptions are removed', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const sub = await subscription();
  await expectApi(201, '/push/subscriptions', browser(sub));
  const identity = (await (await api('/me')).json()).principal;
  const calls = [];
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_private',
    origin,
    send: async (url, options) => {
      calls.push({ url, options });
      return new Response('', { status: 201 });
    },
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.options.redirect, 'error');
  const headers = new Headers(call.options.headers);
  assert.equal(headers.get('Content-Encoding'), 'aes128gcm');
  assert.match(headers.get('Authorization'), /^vapid /);
  assert.ok(!Buffer.from(call.options.body).includes(Buffer.from('thr_private')));
  assert.ok(!JSON.stringify([...headers]).includes(owner));

  // Independent RFC 8291 decode: proves interoperability rather than checking only ciphertext shape.
  assert.deepEqual(await decodePush(sub, call), {
    thread_id: 'thr_private',
    principal_id: identity.id,
  });
  const authorization = headers.get('Authorization'),
    jwt = /t=([^, ]+)/.exec(authorization)[1],
    publicKey = /k=([^, ]+)/.exec(authorization)[1];
  const verify = await crypto.subtle.importKey(
    'raw',
    Buffer.from(publicKey, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const parts = jwt.split('.');
  assert.equal(
    await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verify,
      Buffer.from(parts[2], 'base64url'),
      Buffer.from(parts.slice(0, 2).join('.')),
    ),
    true,
  );
  assert.equal(JSON.parse(Buffer.from(parts[1], 'base64url')).aud, 'https://fcm.googleapis.com');
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_private',
    origin,
    send: async () => new Response('', { status: 410 }),
  });
  assert.deepEqual(JSON.parse(warnings.mock.calls.at(-1).arguments[0]), {
    code: 'push_subscription_retired',
    principal_id: identity.id,
    status: 410,
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
  await expectApi(201, '/push/subscriptions', browser(sub));
  await api('/session', browser(undefined, 'DELETE'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
  await expectApi(401, '/push/key', browser());
});

async function renewBrowser() {
  const response = await api('/session', {
    key: null,
    body: { access_key: owner },
    headers: { Origin: origin },
  });
  cookie = response.headers.get('set-cookie').split(';')[0];
  return (await (await api('/me')).json()).principal;
}

test('subscription mutations reject an identity that changed across tabs without modifying the stored browser endpoint', async () => {
  const identity = await renewBrowser(),
    sub = await subscription('https://fcm.googleapis.com/fcm/send/identity-fence');
  await expectApi(409, '/push/key?expected_principal_id=different-human', browser());
  await expectApi(200, '/push/key?expected_principal_id=' + identity.id, browser());
  await expectApi(
    400,
    '/push/key?expected_principal_id=' + identity.id + '&expected_principal_id=' + identity.id,
    browser(),
  );
  await expectApi(
    409,
    '/push/subscriptions',
    browser({ ...sub, expected_principal_id: 'different-human' }),
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
  await expectApi(
    201,
    '/push/subscriptions',
    browser({ ...sub, expected_principal_id: identity.id }),
  );
  await expectApi(
    409,
    '/push/subscriptions',
    browser({ endpoint: sub.endpoint, expected_principal_id: 'different-human' }, 'DELETE'),
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 1);
  assert.equal(
    (await api('/push/key', { key: cookie.slice('ag_session='.length) })).status,
    403,
    'session bearer tokens are not browser sessions',
  );
  await expectApi(
    200,
    '/push/subscriptions',
    browser({ endpoint: sub.endpoint, expected_principal_id: identity.id }, 'DELETE'),
  );
});

test('push retries transient failures once, routes to the original topic, and skips messages read before delivery', async () => {
  const identity = await renewBrowser(),
    sub = await subscription('https://fcm.googleapis.com/fcm/send/retry');
  const root = (
    await (
      await api('/messages', {
        key: agent.token.token,
        body: { thread_id: 'thr_team', type: 'text', content: 'An original message' },
      })
    ).json()
  ).message;
  await expectApi(201, '/push/subscriptions', browser(sub));
  const message = { id: 'msg_reply', topic_root_id: root.id };
  let calls = [];
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async (url, options) => {
      calls.push({ url, options });
      return new Response('', { status: calls.length === 1 ? 503 : 201 });
    },
    message,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(await decodePush(sub, calls[1]), {
    thread_id: 'thr_team',
    principal_id: identity.id,
    message_id: 'msg_reply',
    topic_id: root.id,
  });
  calls = [];
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async (url, options) => {
      calls.push({ url, options });
      return new Response('', { status: 400 });
    },
    message,
  });
  assert.equal(calls.length, 1, 'permanent failures are not retried');
  db.prepare('INSERT INTO browser_message_reads(message_seq,principal_id) VALUES(?,?)').run(
    root.seq,
    identity.id,
  );
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async () => {
      assert.fail('read messages must not create a push');
    },
    message: root,
  });
  await api('/push/subscriptions', browser({ endpoint: sub.endpoint }, 'DELETE'));
});

test('unsubscribing or revoking a session during a transient failure prevents its retry', async () => {
  const identity = await renewBrowser(),
    sub = await subscription('https://fcm.googleapis.com/fcm/send/stop-retry');
  await api('/push/subscriptions', browser(sub));
  let count = 0;
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async () => {
      count++;
      await api('/push/subscriptions', browser({ endpoint: sub.endpoint }, 'DELETE'));
      return new Response('', { status: 503 });
    },
  });
  assert.equal(count, 1);
  await api('/push/subscriptions', browser(sub));
  count = 0;
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async () => {
      count++;
      await api('/session', browser(undefined, 'DELETE'));
      throw new Error('Temporary network failure');
    },
  });
  assert.equal(count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
});

test('message sends push only to selected human recipients, retain topic routing and never repush a replay', async () => {
  const identity = await renewBrowser();
  const peer = await (await api('/agents', { body: { name: 'Peer' } })).json();
  const sub = await subscription('https://fcm.googleapis.com/fcm/send/message-routing');
  await api('/push/subscriptions', browser(sub));
  const originalFetch = globalThis.fetch,
    calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response('', { status: 201 });
  };
  try {
    const root = (
      await (
        await api('/messages', {
          key: agent.token.token,
          body: { thread_id: 'thr_team', type: 'text', content: 'Everyone' },
          headers: { 'Idempotency-Key': 'push-root' },
        })
      ).json()
    ).message;
    assert.equal(calls.length, 1);
    await api('/messages', {
      key: agent.token.token,
      body: {
        thread_id: 'thr_team',
        mentions: [peer.principal.id],
        type: 'text',
        content: 'Only my peer',
      },
    });
    await api('/messages', {
      key: agent.token.token,
      body: { to: [peer.principal.id], type: 'text', content: 'Bot DM observed by owner' },
    });
    await api('/messages', {
      body: { thread_id: 'thr_team', type: 'text', content: 'My own post' },
    });
    assert.equal(
      calls.length,
      1,
      'observation, another recipient, and own posts must not push to owner',
    );
    const replyBody = {
      thread_id: 'thr_team',
      reply_to: root.id,
      mentions: [identity.id],
      type: 'text',
      content: 'A reply for owner',
    };
    const reply = (
      await (
        await api('/messages', {
          key: agent.token.token,
          body: replyBody,
          headers: { 'Idempotency-Key': 'push-reply' },
        })
      ).json()
    ).message;
    assert.equal(calls.length, 2);
    assert.deepEqual(await decodePush(sub, calls[1]), {
      thread_id: 'thr_team',
      principal_id: identity.id,
      message_id: reply.id,
      message_seq: reply.seq,
      topic_id: root.id,
      notification: {
        sender: 'Muse',
        conversation: 'Team',
        kind: 'group',
        preview: 'A reply for owner',
      },
    });
    const replay = await api('/messages', {
      key: agent.token.token,
      body: replyBody,
      headers: { 'Idempotency-Key': 'push-reply' },
    });
    assert.equal((await replay.json()).replayed, true);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await api('/push/subscriptions', browser({ endpoint: sub.endpoint }, 'DELETE'));
  }
});

test('busy devices cannot monopolize eight workers across 65 subscriptions', async () => {
  const seed = await subscription('https://fcm.googleapis.com/fcm/send/bulk-seed'),
    recipients = [];
  for (let person = 0; person < 5; person++) {
    const principal = 'bulk_human_' + person,
      token = 'bulk_session_' + person;
    recipients.push(principal);
    db.prepare("INSERT INTO principals(id,name,kind) VALUES (?,?,'human')").run(
      principal,
      'Bulk fixture ' + person,
    );
    db.prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'Fixture','session')",
    ).run(token, principal, 'bulk-fixture-hash-' + person);
    for (let device = 0; device < 13; device++)
      db.prepare(`INSERT INTO push_subscriptions(endpoint_hash,principal_id,token_id,endpoint,p256dh,auth,updated_at)
   VALUES(?,?,?,?,?,?,?)`).run(
        'bulk-endpoint-' + person + '-' + device,
        principal,
        token,
        'https://fcm.googleapis.com/fcm/send/bulk-' + person + '-' + device,
        seed.keys.p256dh,
        seed.keys.auth,
        // All of one person's devices are newer than the next person's.
        new Date(Date.UTC(2026, 0, 1, person, device)).toISOString(),
      );
  }
  let active = 0,
    maximum = 0;
  const endpoints = new Set();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  try {
    const sending = notifyPush({ DB: db }, recipients, {
      thread: 'thr_fixture',
      origin,
      send: async (endpoint) => {
        active++;
        maximum = Math.max(maximum, active);
        endpoints.add(endpoint);
        if (active === 8) started.resolve();
        await release.promise;
        active--;
        return new Response('', { status: 201 });
      },
    });
    try {
      await Promise.race([started.promise, sending]);
      assert.equal(endpoints.size, 8);
      // Encryption can finish in any order. The first eight slots should
      // include the newest device for every recipient, then their next devices.
      for (const [person] of recipients.entries())
        assert.ok(endpoints.has('https://fcm.googleapis.com/fcm/send/bulk-' + person + '-12'));
      for (const endpoint of endpoints) assert.match(endpoint, /-(11|12)$/);
    } finally {
      release.resolve();
      await sending;
    }
    assert.equal(endpoints.size, 65);
    assert.ok(maximum > 1 && maximum <= 8, 'provider concurrency stays bounded');
  } finally {
    for (const principal of recipients) {
      db.prepare('DELETE FROM push_subscriptions WHERE principal_id=?').run(principal);
      db.prepare('DELETE FROM tokens WHERE principal_id=?').run(principal);
      db.prepare('DELETE FROM principals WHERE id=?').run(principal);
    }
  }
});

test('registration reclaims invalid sessions without evicting live devices or bypassing the browser limit', async () => {
  const identity = await renewBrowser(),
    seed = await subscription('https://fcm.googleapis.com/fcm/send/live-device');
  await expectApi(201, '/push/subscriptions', browser(seed));
  const live =
    db.prepare('SELECT token_id FROM push_subscriptions WHERE endpoint=?').get(seed.endpoint) ??
    null;
  const badParent = 'quota_revoked_parent';
  db.prepare(
    "INSERT INTO tokens(id,principal_id,hash,label,kind,revoked_at) VALUES (?,?,?,'Quota fixture','access','2000-01-01T00:00:00.000Z')",
  ).run(badParent, identity.id, badParent);
  try {
    for (let index = 0; index < 15; index++) {
      const token = 'quota_invalid_' + index;
      db.prepare(
        "INSERT INTO tokens(id,principal_id,hash,label,kind,revoked_at,expires_at,parent_id) VALUES (?,?,?,'Quota fixture','session',?,?,?)",
      ).run(
        token,
        identity.id,
        token,
        index % 3 === 0 ? '2000-01-01T00:00:00.000Z' : null,
        index % 3 === 1 ? '2000-01-01T00:00:00.000Z' : null,
        index % 3 === 2 ? badParent : null,
      );
      db.prepare(
        `INSERT INTO push_subscriptions(endpoint_hash,principal_id,token_id,endpoint,p256dh,auth,updated_at) VALUES (?,?,?,?,?,?,?)`,
      ).run(
        'quota_invalid_endpoint_' + index,
        identity.id,
        token,
        'https://fcm.googleapis.com/fcm/send/invalid-' + index,
        seed.keys.p256dh,
        seed.keys.auth,
        new Date().toISOString(),
      );
    }
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id=?')
        .get(identity.id).n,
      16,
    );
    const replacement = await subscription('https://fcm.googleapis.com/fcm/send/quota-replacement');
    assert.equal(
      (await api('/push/subscriptions', browser(replacement))).status,
      201,
      'dead sessions cannot exhaust browser slots',
    );
    assert.deepEqual(
      db
        .prepare('SELECT endpoint FROM push_subscriptions WHERE principal_id=? ORDER BY endpoint')
        .all(identity.id)
        .map((row) => ({ ...row })),
      [{ endpoint: seed.endpoint }, { endpoint: replacement.endpoint }],
    );
    for (let index = 0; index < 14; index++) {
      db.prepare(
        `INSERT INTO push_subscriptions(endpoint_hash,principal_id,token_id,endpoint,p256dh,auth,updated_at) VALUES (?,?,?,?,?,?,?)`,
      ).run(
        'quota_live_endpoint_' + index,
        identity.id,
        live.token_id,
        'https://fcm.googleapis.com/fcm/send/live-' + index,
        seed.keys.p256dh,
        seed.keys.auth,
        new Date().toISOString(),
      );
    }
    const extra = await subscription('https://fcm.googleapis.com/fcm/send/over-limit');
    const denied = await api('/push/subscriptions', browser(extra));
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).error.code, 'subscription_limit');
    assert.equal(
      (await api('/push/subscriptions', browser(seed))).status,
      201,
      'refreshing a live endpoint remains possible at capacity',
    );
    assert.equal(
      db
        .prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id=?')
        .get(identity.id).n,
      16,
    );
  } finally {
    db.prepare('DELETE FROM push_subscriptions WHERE principal_id=?').run(identity.id);
    db.prepare("DELETE FROM tokens WHERE id LIKE 'quota_invalid_%'").run();
    db.prepare('DELETE FROM tokens WHERE id=?').run(badParent);
  }
});

test('push attempts release provider response streams on success, retries and permanent failures', async () => {
  const identity = await renewBrowser(),
    sub = await subscription('https://fcm.googleapis.com/fcm/send/response-lifecycle');
  for (const statuses of [[503, 201], [400], [410]]) {
    await expectApi(201, '/push/subscriptions', browser(sub));
    let calls = 0,
      released = 0;
    await notifyPush({ DB: db }, [identity.id], {
      thread: 'thr_team',
      origin,
      send: async () => {
        const status = statuses[calls++];
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              released++;
            },
          }),
          { status },
        );
      },
    });
    assert.equal(calls, statuses.length);
    assert.equal(released, calls, 'no provider stream is left to garbage collection');
  }
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint=?').get(sub.endpoint).n,
    0,
  );
});

test('encrypted previews include bounded committed content and correct channel/DM identity without persisting preview data', async () => {
  const identity = await renewBrowser(),
    sub = await subscription('https://web.push.apple.com/fixture/previews');
  const cases = [
    {
      type: 'text',
      content: '**Useful**\nmessage with [context](https://example.test)',
      expected: 'Useful message with context',
    },
    {
      type: 'artifact',
      content: { url: 'https://media.giphy.com/media/fixture/giphy.gif', name: 'Cat energy' },
      expected: 'Cat energy',
    },
    {
      type: 'json',
      content: { title: 'Research complete', status: 'ready' },
      expected: 'Research complete',
    },
    { type: 'text', content: '👨‍👩‍👧‍👦'.repeat(60), long: true },
  ];
  const messages = [];
  for (const item of cases) {
    const response = await api('/messages', {
      key: agent.token.token,
      body: { to: [identity.id], type: item.type, content: item.content },
    });
    assert.equal(response.status, 201);
    messages.push((await response.json()).message);
  }
  await expectApi(201, '/push/subscriptions', browser(sub));
  try {
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index],
        calls = [];
      await notifyPush({ DB: db }, [identity.id], {
        thread: message.thread_id,
        origin,
        send: async (url, options) => {
          calls.push({ url, options });
          return new Response('', { status: calls.length === 1 ? 503 : 201 });
        },
        message,
      });
      assert.equal(calls.length, 2);
      const first = await decodePush(sub, calls[0]),
        retry = await decodePush(sub, calls[1]);
      assert.deepEqual(retry, first, 'retries preserve the committed preview and route');
      assert.equal(first.notification.sender, 'Muse');
      assert.equal(first.notification.conversation, 'Muse');
      assert.equal(first.notification.kind, 'direct');
      assert.equal(first.message_id, message.id);
      assert.equal(first.thread_id, message.thread_id);
      if (cases[index].expected) assert.equal(first.notification.preview, cases[index].expected);
      else {
        assert.ok(Array.from(first.notification.preview).length <= 240);
        assert.ok(first.notification.preview.endsWith('…'));
        assert.equal(first.notification.preview.isWellFormed(), true);
      }
      assert.ok(
        Buffer.byteLength(JSON.stringify(first)) < 3000,
        'bounded content fits a single encrypted push',
      );
      assert.equal(
        Buffer.from(calls[0].options.body).includes(Buffer.from(first.notification.preview)),
        false,
        'provider receives encrypted content',
      );
    }
    const stored =
      db.prepare('SELECT * FROM push_subscriptions WHERE endpoint=?').get(sub.endpoint) ?? null;
    assert.equal(Object.hasOwn(stored, 'notification'), false);
    assert.doesNotMatch(JSON.stringify(stored), /Research complete|Cat energy|Useful message/);
    const other = await (await api('/agents', { body: { name: 'Another bot' } })).json();
    const privateMessage = (
      await (
        await api('/messages', {
          key: agent.token.token,
          body: { to: [other.principal.id], type: 'text', content: 'Private to bots' },
        })
      ).json()
    ).message;
    await notifyPush({ DB: db }, [identity.id], {
      thread: privateMessage.thread_id,
      origin,
      send: async () => {
        assert.fail('an observer cannot receive a private preview');
      },
      message: privateMessage,
    });
  } finally {
    await api('/push/subscriptions', browser({ endpoint: sub.endpoint }, 'DELETE'));
  }
});

test('a stale provider rejection cannot remove a refreshed subscription for the same session', async () => {
  const identity = await renewBrowser();
  const sub = await subscription('https://fcm.googleapis.com/fcm/send/stale-response');
  await expectApi(201, '/push/subscriptions', browser(sub));
  let attempts = 0;
  await notifyPush({ DB: db }, [identity.id], {
    thread: 'thr_team',
    origin,
    send: async (url) => {
      if (String(url) !== sub.endpoint) return new Response('', { status: 201 });
      attempts++;
      await expectApi(201, '/push/subscriptions', browser(sub));
      return new Response('', { status: 410 });
    },
  });
  assert.equal(attempts, 1);
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE endpoint=?').get(sub.endpoint).n,
    1,
  );
});

test('an old unsubscribe cannot retire a refreshed browser generation', async () => {
  await renewBrowser();
  const sub = await subscription('https://fcm.googleapis.com/fcm/send/rebind');
  const save = () => api('/push/subscriptions', browser(sub));
  const first = await save();
  const next = await save();
  assert.equal(first.status, 201);
  assert.equal(next.status, 201);
  const old = await first.json(),
    current = await next.json();
  assert.notEqual(old.generation, current.generation);
  const request = browser({ endpoint: sub.endpoint });
  request.method = 'DELETE';
  request.headers['If-Match'] = old.generation;
  await expectApi(409, '/push/subscriptions', request);
  assert.equal(
    db.prepare('SELECT generation FROM push_subscriptions WHERE endpoint=?').get(sub.endpoint)
      .generation,
    current.generation,
  );
});
