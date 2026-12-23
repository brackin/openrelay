import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../../../web/shared/api-client.js';

const settingsOptions = {
  networkError: 'Couldn’t reach the app. Check your connection and try again.',
  responseError: 'The app returned an unexpected response. Please try again.',
  useErrorDescription: false,
  includeErrorCode: true,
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
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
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
  for (const options of [{}, settingsOptions]) {
    await assert.rejects(createApiClient(options)('/me'), (error) => {
      assert.equal(error.message, 'Your session has ended. Sign in again.');
      assert.equal(error.status, 401);
      assert.equal(error.code, options.includeErrorCode ? 'unauthorized' : undefined);
      return true;
    });
  }
});

test('HTTP errors preserve page-specific descriptions and Settings conflict codes', async (t) => {
  let body = {
    error: { message: 'A newer policy exists.', code: 'coordination_conflict' },
    error_description: 'Secondary detail',
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(body, { status: 409 }));
  const team = createApiClient(),
    settings = createApiClient(settingsOptions);
  await assert.rejects(settings('/coordination'), {
    message: 'A newer policy exists.',
    status: 409,
    code: 'coordination_conflict',
  });
  await assert.rejects(team('/fixture'), { message: 'A newer policy exists.', status: 409 });
  body = { error_description: 'Secondary detail' };
  await assert.rejects(team('/fixture'), { message: 'Secondary detail', status: 409 });
  await assert.rejects(settings('/fixture'), {
    message: 'The request couldn’t be completed. Please try again.',
    status: 409,
  });
  body = {};
  await assert.rejects(team('/fixture'), {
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
  await assert.rejects(createApiClient(settingsOptions)('/me'), {
    message: settingsOptions.networkError,
  });
  assert.equal(timeout.mock.callCount(), 2);
  assert.equal(fetch.mock.callCount(), 2);
});
