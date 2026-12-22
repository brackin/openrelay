import assert from 'node:assert/strict';

export async function expectStatus(expected, request) {
  const { status } = await request;
  assert.equal(status, expected);
}

export async function jsonRequest(worker, env, url, { method, key, body, headers }) {
  const response = await worker.fetch(
    new Request(url, {
      method,
      headers: {
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  return {
    status: response.status,
    headers: response.headers,
    data: response.status === 304 ? null : await response.json(),
  };
}
