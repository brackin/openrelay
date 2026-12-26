// Time app.close() while an accepted GET or a partially uploaded POST is pending.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeServer } from '../helpers/native-server.mjs';
import { worker } from '../helpers/worker.mjs';

const holdMs = 75;
const trials = 5;
const median = (values) => +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2);

async function sample(t, method, connection) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { app, url, secret } = await nativeServer(t, {
    handler: {
      async fetch(...args) {
        entered.resolve();
        await resume.promise;
        return worker.fetch(...args);
      },
    },
  });
  const post = method === 'POST';
  const drop = connection === 'drop';
  const path = post ? '/api/v1/setup' : '/api/v1/status';
  const body = JSON.stringify({ name: 'Owner', setup_secret: secret });
  const accepted = once(app.server, 'request');
  const client = request(url + path, {
    method,
    headers: {
      Connection: drop ? 'keep-alive' : connection,
      ...(post ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}),
    },
  });
  const reply = drop ? once(client, 'error') : once(client, 'response');
  if (post) client.write(body.slice(0, 1));
  else client.end();
  await (post ? accepted : entered.promise);
  const start = performance.now();
  const closing = app.close().then(() => performance.now() - start);
  await delay(holdMs);
  resume.resolve();
  if (drop) client.destroy();
  else if (post) client.end(body.slice(1));
  const [response] = await reply;
  if (drop) assert.equal(response.code, 'ECONNRESET');
  else {
    assert.equal(response.statusCode, post ? 201 : 200);
    const data = await json(response);
    if (post) assert.ok(data.access_key);
    else assert.equal(data.initialized, false);
  }
  const clientMs = performance.now() - start;
  const closeMs = await closing;
  assert.throws(() => app.database.prepare('SELECT 1'), /database is not open/);
  return { clientMs, closeMs };
}

test('shutdown with one accepted request', async (t) => {
  t.diagnostic(JSON.stringify({ node: process.version, holdMs, trials }));
  for (const method of ['GET', 'POST']) {
    const cases = method === 'GET' ? ['close', 'keep-alive'] : ['close', 'keep-alive', 'drop'];
    const results = new Map(cases.map((name) => [name, []]));
    for (let i = 0; i < trials; i++) {
      for (const name of cases) results.get(name).push(await sample(t, method, name));
      cases.reverse();
    }
    for (const [connection, samples] of results) {
      const clientMs = median(samples.map((s) => s.clientMs));
      const closeMs = median(samples.map((s) => s.closeMs));
      t.diagnostic(JSON.stringify({ method, connection, clientMs, closeMs }));
    }
  }
});
