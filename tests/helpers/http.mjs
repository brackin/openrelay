import assert from 'node:assert/strict';

export async function expectStatus(expected, request) {
  const { status } = await request;
  assert.equal(status, expected);
}

export function expectStatusFor(call) {
  return (expected, ...args) => expectStatus(expected, call(...args));
}

export function jsonInit({
  key,
  body,
  method = body === undefined ? 'GET' : 'POST',
  headers,
} = {}) {
  return {
    method,
    headers: {
      ...(key ? { Authorization: 'Bearer ' + key } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

// For successful fixture reads and writes. Tests of retries or failures supply their own keys.
export function fixtureApi(origin, send = fetch) {
  return async (path, key, body) => {
    const headers = body === undefined ? {} : { 'Idempotency-Key': crypto.randomUUID() };
    const request = new Request(origin + '/api/v1' + path, jsonInit({ key, body, headers }));
    const response = await send(request);
    assert.ok(response.ok, path + ': ' + response.status);
    return response.json();
  };
}

export async function jsonRequest(worker, env, url, options) {
  const response = await worker.fetch(new Request(url, jsonInit(options)), env);
  return {
    status: response.status,
    headers: response.headers,
    data: response.status === 304 ? null : await response.json(),
  };
}

// Compare complete messages across HTTP, CLI and MCP. Any new field must survive
// compact reads unless the contract explicitly omits it.
export function expectCompactMessages(compact, full, senderName, label) {
  const project = ({ idempotency_key, request_hash, reply_participant_ids, ...body }) => ({
    ...body,
    sender_name: senderName(body.sender_id),
  });
  if (Array.isArray(full)) return assert.deepEqual(compact, full.map(project), label);
  const { followers, thread, items, topics, root, ...envelope } = full;
  assert.deepEqual(
    compact,
    {
      ...envelope,
      ...(thread && { thread: { id: thread.id, title: thread.title, kind: thread.kind } }),
      ...(items && { items: items.map(project) }),
      ...(root && { root: project(root) }),
      ...(topics && { topics: { ...topics, items: topics.items.map(project) } }),
    },
    label,
  );
}
