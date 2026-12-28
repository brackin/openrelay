import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../../../web/shared/api-client.js';

const settingsOptions = {
  networkError: 'Couldn’t reach the app. Check your connection and try again.',
  responseError: 'The app returned an unexpected response. Please try again.',
};

test('browser API reads use same-origin cookies, reject redirects and bypass caches without mutation headers', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ principal: { id: 'owner' } }),
  );
  const result = await createApiClient()('/me');
  assert.deepEqual(result, { principal: { id: 'owner' } });
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, '/api/v1/me');
  assert.equal(options.method, 'GET');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.cache, 'no-store');
  assert.deepEqual(options.headers, {});
  assert.equal(options.body, undefined);
  assert.ok(options.signal instanceof AbortSignal);
});

test('the account from a private link can guard the first read without overriding a signed-in identity', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const options = { expectedPrincipal: 'hum_link' };
  await createApiClient()('/me', options);
  await createApiClient({ principal: () => 'hum_current' })('/me', options);
  assert.deepEqual(
    fetch.mock.calls.map((call) => call.arguments[1].headers['X-OpenRelay-Expected-Principal']),
    ['hum_link', 'hum_current'],
  );
});

test('browser API serializes JSON values and retains the caller’s retry key without automatic retries', async (t) => {
  let fail = true;
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (fail) throw new TypeError('Connection closed before acknowledgement');
    return Response.json({ message: { id: 'one-message' } });
  });
  const api = createApiClient(),
    request = { method: 'POST', data: { content: 'A useful update' }, key: 'same-attempt' };
  await assert.rejects(api('/messages', request), /Couldn’t confirm the request/);
  assert.equal(fetch.mock.callCount(), 1);
  fail = false;
  assert.deepEqual(await api('/messages', request), { message: { id: 'one-message' } });
  for (const call of fetch.mock.calls) {
    const options = call.arguments[1];
    assert.equal(options.method, 'POST');
    assert.deepEqual(options.headers, {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'same-attempt',
    });
    assert.equal(options.body, JSON.stringify(request.data));
  }
  for (const data of [null, false, 0, '']) {
    await api('/fixture', { method: 'PUT', data });
    const options = fetch.mock.calls.at(-1).arguments[1];
    assert.match(options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    assert.deepEqual(options.headers, {
      'Content-Type': 'application/json',
      'Idempotency-Key': options.headers['Idempotency-Key'],
    });
    assert.equal(options.body, JSON.stringify(data));
  }
});

test('expired sessions retain the status used by each screen to preserve drafts and return to sign-in', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { error: { message: 'Internal auth detail', code: 'unauthorized' } },
      { status: 401 },
    ),
  );
  for (const options of [{}, settingsOptions])
    await assert.rejects(createApiClient(options)('/me'), {
      message: 'Your session has ended. Sign in again.',
      status: 401,
      code: 'unauthorized',
    });
});

test('HTTP errors carry the server’s message, status and code', async (t) => {
  let body = { error: { message: 'A newer policy exists.', code: 'coordination_conflict' } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(body, { status: 409 }));
  const api = createApiClient();
  await assert.rejects(api('/coordination'), {
    message: 'A newer policy exists.',
    status: 409,
    code: 'coordination_conflict',
  });
  body = {};
  await assert.rejects(api('/fixture'), {
    message: 'The request couldn’t be completed. Please try again.',
    status: 409,
  });
});

test('malformed responses use each page’s response error without falsely reporting session expiry', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('<html>Proxy error</html>', { status: 401 }),
  );
  for (const options of [{}, settingsOptions]) {
    await assert.rejects(createApiClient(options)('/me'), (error) => {
      assert.equal(
        error.message,
        options.responseError || 'The server returned an unexpected response. Please try again.',
      );
      assert.equal(error.status, undefined);
      return true;
    });
  }
});

test('network and timeout failures retain each page’s wording and do not retry', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    assert.equal(milliseconds, 15000);
    return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    throw options.signal.reason;
  });
  await assert.rejects(createApiClient()('/me'), /Couldn’t confirm the request/);
  const controller = new AbortController();
  await assert.rejects(
    createApiClient()('/browser/changes', { signal: controller.signal }),
    /Couldn’t confirm the request/,
  );
  assert.equal(controller.signal.aborted, false);
  await assert.rejects(createApiClient(settingsOptions)('/me'), {
    message: settingsOptions.networkError,
  });
  assert.equal(timeout.mock.callCount(), 3);
  assert.equal(fetch.mock.callCount(), 3);
  for (const call of fetch.mock.calls)
    assert.equal(call.arguments[1].signal.reason.name, 'TimeoutError');
});

test('browsers without AbortSignal.any still cancel superseded reads and enforce timeouts', async (t) => {
  const timeout = new AbortController();
  t.mock.property(globalThis, 'AbortSignal', { timeout: () => timeout.signal });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const api = createApiClient();
  const request = new AbortController();
  const read = api('/search', { signal: request.signal });
  request.abort();
  assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted);
  await read;
  const next = new AbortController();
  const pending = api('/browser/changes', { signal: next.signal });
  timeout.abort();
  assert.ok(fetch.mock.calls[1].arguments[1].signal.aborted);
  assert.equal(next.signal.aborted, false);
  await pending;
});

test('browser writes send the current identity, retry key and zero revision', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  let id = 'human_a';
  const api = createApiClient({ principal: () => id });
  const request = { method: 'POST', data: { idempotency_key: 'from-body' }, expected: 0 };
  await api('/messages', request);
  id = 'human_b';
  await api('/browser/read', { ...request, key: 'explicit' });
  const [send, seen] = fetch.mock.calls.map((call) => call.arguments[1].headers);
  assert.equal(send['X-OpenRelay-Expected-Principal'], 'human_a');
  assert.equal(seen['X-OpenRelay-Expected-Principal'], 'human_b');
  assert.equal(send['Idempotency-Key'], 'from-body');
  assert.equal(seen['Idempotency-Key'], 'explicit');
  assert.equal(send['If-Match'], '0');
  assert.equal(seen['If-Match'], '0');
});

test('non-object JSON cannot confirm a write or run a success callback', async (t) => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const api = createApiClient(settingsOptions);
  for (const [status, value] of [
    [200, null],
    [201, []],
    [200, false],
    [401, 'ok'],
    [503, 0],
  ]) {
    response = Response.json(value, { status });
    await assert.rejects(
      api('/messages', { method: 'POST', onResponse: () => assert.fail('Unexpected success') }),
      { message: settingsOptions.responseError },
    );
  }
});
