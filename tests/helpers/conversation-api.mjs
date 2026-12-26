// Isolated API fixture with a migrated in-memory database and owner and agent identities.
import assert from 'node:assert/strict';
import { tempDirectory } from './temp-directory.mjs';
import { expectStatusFor, jsonRequest } from './http.mjs';
import { worker, hash } from './worker.mjs';
import { readdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { migrate, openDatabase } from '../../server/sqlite.mjs';

export { worker, hash };
export const origin = 'https://conversations.example.test';

export async function conversationFixture(t, { beforeMigration, onlyOwner = false } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  if (beforeMigration) {
    const directory = await tempDirectory(t, 'openrelay-conversation-schema-');
    for (const file of await readdir('migrations'))
      if (file.endsWith('.sql') && file < beforeMigration)
        await copyFile(join('migrations', file), join(directory, file));
    migrate(db, directory);
  } else migrate(db, 'migrations');
  const env = {
    DB: db,
    ASSETS: { fetch: () => new Response('Not found', { status: 404 }) },
    SETUP_SECRET: 'conversation-fixture-secret-only-32',
  };
  async function identity(id, kind = 'agent') {
    const key = 'fixture-conversations-' + id;
    db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').run(id, id, kind);
    db.prepare(
      "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'Fixture','access')",
    ).run('tok_' + id, id, await hash(key));
    return { id, key };
  }
  const owner = await identity('owner', 'owner'),
    a = onlyOwner ? owner : await identity('muse'),
    b = onlyOwner ? owner : await identity('grok'),
    c = onlyOwner ? owner : await identity('codex');
  function call(
    path,
    { key = a.key, body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {},
  ) {
    return jsonRequest(worker, env, origin + '/api/v1' + path, { method, key, body, headers });
  }
  // Applies a concurrent change while the server is still reading the request body.
  async function callDuringBody(path, { key = a.key, method = 'POST', body }, change) {
    let sent = false;
    const stream = new ReadableStream(
      {
        async pull(controller) {
          if (sent) {
            controller.close();
            return;
          }
          await change();
          sent = true;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        },
      },
      { highWaterMark: 0 },
    );
    const response = await worker.fetch(
      new Request(origin + '/api/v1' + path, {
        method,
        body: stream,
        duplex: 'half',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      }),
      env,
    );
    return { status: response.status, data: await response.json() };
  }
  let nextKey = 0;
  async function send(body, { key = a.key, idempotencyKey = 'conversation-' + ++nextKey } = {}) {
    return call('/messages', {
      key,
      body: { type: 'text', content: 'Context', ...body },
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }
  // Use send() directly when testing failures, retries or the response envelope.
  async function createMessage(body, options) {
    const { status, data } = await send(body, options);
    assert.equal(status, 201, status === 201 ? undefined : JSON.stringify(data));
    return data.message;
  }
  async function session(who = owner) {
    const result = await call('/session', {
      key: null,
      body: { access_key: who.key },
      headers: { Origin: origin },
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.headers.get('set-cookie').split(';')[0];
  }
  const expectCall = expectStatusFor(call);
  return {
    db,
    env,
    owner,
    a,
    b,
    c,
    identity,
    call,
    expectCall,
    callDuringBody,
    send,
    createMessage,
    session,
  };
}

export function seedLegacyDirect({ db, a, b }, sender = a, recipient = b) {
  // Seed legacy rows without running a newer send implementation on an older schema.
  db.prepare(
    "INSERT INTO threads(id,title,created_by,kind) VALUES ('thr_legacy','Legacy',?,'direct')",
  ).run(sender.id);
  for (const id of [sender.id, recipient.id])
    db.prepare("INSERT INTO thread_members(thread_id,principal_id) VALUES ('thr_legacy',?)").run(
      id,
    );
  db.prepare(
    "INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash) VALUES ('msg_legacy','thr_legacy',?,'text','\"Context\"','legacy-reaction-key','legacy-reaction-hash')",
  ).run(sender.id);
  const message =
    db.prepare("SELECT id,thread_id,seq FROM messages WHERE id='msg_legacy'").get() ?? null;
  db.prepare('INSERT INTO deliveries(message_seq,recipient_id,wake_requested) VALUES (?,?,1)').run(
    message.seq,
    recipient.id,
  );
  return message;
}

/** Calls one MCP tool as the agent that holds `key`. */
export async function mcpCall(f, key, name, args = {}) {
  const response = await worker.fetch(
    new Request(origin + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
    f.env,
  );
  assert.equal(response.status, 200);
  const envelope = await response.json();
  return envelope.result;
}
