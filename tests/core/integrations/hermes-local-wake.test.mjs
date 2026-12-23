import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfiguredHermes, runHermes } from '../../../deploy/hermes/run-hermes.mjs';
import { MODELS } from '../../../deploy/hermes/routing.mjs';

const KEY = 'k'.repeat(43);

/** A temporary Atlas home with an API key file and a one-shot client that records any use. */
async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), 'openrelay-local-wake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'hermes-api.key'),
    executable = join(dir, 'fixture-hermes'),
    oneshot = join(dir, 'oneshot-used');
  await writeFile(keyFile, KEY + '\n', { mode: 0o600 });
  await writeFile(
    executable,
    '#!' +
      process.execPath +
      '\nrequire("node:fs").writeFileSync(' +
      JSON.stringify(oneshot) +
      ',"1");process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({type:"result",session_id:"oneshot",exit_code:0,text:"ok"})));',
    { mode: 0o700 },
  );
  return {
    dir,
    keyFile,
    oneshotUsed: () =>
      readFile(oneshot, 'utf8').then(
        () => true,
        () => false,
      ),
    config: (url) => ({
      executable,
      cwd: dir,
      skill: 'openrelay',
      api: { url, key_file: keyFile },
    }),
  };
}

/**
 * A fake gateway Runs API. `events` are sent on the run's stream; `status` is what the run
 * reports afterwards. Every request is recorded.
 */
async function gateway(t, { events, status }) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: body && JSON.parse(body),
      });
      if (req.headers.authorization !== 'Bearer ' + KEY) return res.writeHead(401).end();
      if (req.method === 'POST' && req.url === '/v1/runs')
        return res
          .writeHead(202, { 'content-type': 'application/json' })
          .end(JSON.stringify({ run_id: 'run_1', status: 'started' }));
      if (req.url === '/v1/runs/run_1/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': open\n\n');
        events.forEach((event, seq) =>
          res.write(`id: ${seq}\ndata: ${JSON.stringify({ run_id: 'run_1', ...event, seq })}\n\n`),
        );
        res.write(': keepalive\n\n');
        return res.end();
      }
      if (req.url === '/v1/runs/run_1')
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(status));
      if (req.method === 'POST' && /^\/v1\/runs\/run_1\/(approval|stop)$/.test(req.url))
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      res.writeHead(404).end();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('a local wake runs the prompt in the running gateway without starting a Hermes client', async (t) => {
  const h = await home(t);
  const g = await gateway(t, {
    events: [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal' },
      { event: 'tool.completed', tool: 'terminal', error: false },
      { event: 'run.completed', output: '' },
    ],
    status: {
      object: 'hermes.run',
      run_id: 'run_1',
      status: 'completed',
      session_id: 'api-session',
      output: '',
    },
  });
  const prompt = 'Read Relay. Literal $HOME and `touch nope`.';
  assert.deepEqual(await runConfiguredHermes(h.config(g.url), prompt), {
    success: true,
    session_id: 'api-session',
  });
  const start = g.seen.find((r) => r.method === 'POST' && r.url === '/v1/runs');
  assert.deepEqual(start.body, { input: prompt });
  assert.match(start.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
  assert.equal(
    g.seen.some((r) => r.url.endsWith('/stop')),
    false,
  );
  assert.equal(await h.oneshotUsed(), false);
});

test('a local wake denies every approval request and never grants one', async (t) => {
  const h = await home(t);
  const g = await gateway(t, {
    events: [
      {
        event: 'approval.request',
        request_id: 'appr_1',
        command: 'rm -rf [redacted]',
        choices: ['once', 'session', 'always', 'deny'],
      },
      { event: 'approval.responded', choice: 'deny' },
      { event: 'run.completed', output: 'I could not run that command.' },
    ],
    status: {
      status: 'completed',
      output: 'I could not run that command.',
      session_id: 's',
    },
  });
  await runConfiguredHermes(h.config(g.url), 'Check Relay.');
  const approvals = g.seen.filter((r) => r.url === '/v1/runs/run_1/approval');
  assert.deepEqual(
    approvals.map((r) => r.body),
    [{ choice: 'deny', request_id: 'appr_1' }],
  );
});

test('a failed or unfinished local run fails closed and asks the gateway to stop it', async (t) => {
  for (const [events, status] of [
    [[{ event: 'run.failed', error: 'provider error' }], { status: 'failed' }],
    // The stream closes without an end, and the run still reports running.
    [[{ event: 'tool.started', tool: 'terminal' }], { status: 'running' }],
    // Completed without an answer or any tool use is not a handled inbox.
    [[{ event: 'run.completed', output: '' }], { status: 'completed', output: '' }],
  ]) {
    const h = await home(t);
    const g = await gateway(t, { events, status });
    await assert.rejects(runConfiguredHermes(h.config(g.url), 'Check Relay.'), {
      code: 'hermes_run_failed',
    });
    assert.equal(g.seen.filter((r) => r.url === '/v1/runs/run_1/stop').length, 1);
    assert.equal(
      await h.oneshotUsed(),
      false,
      'a run that may have started is never repeated by the one-shot client',
    );
  }
});

test('when the gateway is not listening yet, the one-shot client runs the wake and starts it', async (t) => {
  const h = await home(t);
  const closed = createServer();
  await new Promise((done) => closed.listen(0, '127.0.0.1', done));
  const { port } = closed.address();
  await new Promise((done) => closed.close(done));
  assert.deepEqual(
    await runConfiguredHermes(h.config(`http://127.0.0.1:${port}`), 'Check Relay.'),
    {
      success: true,
      session_id: 'oneshot',
    },
  );
  assert.equal(await h.oneshotUsed(), true);
});

test('a local API must be loopback with a real key, and a bad setup never falls back', async (t) => {
  const h = await home(t);
  for (const url of [
    'http://10.0.0.5:8642',
    'https://127.0.0.1:8642',
    'http://localhost:8642',
    'http://127.0.0.1:8642/v1',
  ])
    await assert.rejects(
      runConfiguredHermes(h.config(url), 'Check Relay.'),
      { code: 'invalid_hermes_api' },
      url,
    );
  const short = join(h.dir, 'short.key');
  await writeFile(short, 'short');
  await assert.rejects(
    runConfiguredHermes(
      {
        ...h.config('http://127.0.0.1:8642'),
        api: { url: 'http://127.0.0.1:8642', key_file: short },
      },
      'Check Relay.',
    ),
    { code: 'invalid_hermes_api_key' },
  );
  assert.equal(await h.oneshotUsed(), false);
});

test('runHermes stays the one-shot client: routed runs, which select a model, never use the API', async (t) => {
  const h = await home(t);
  const g = await gateway(t, { events: [], status: {} });
  assert.equal((await runHermes(h.config(g.url), 'Check Relay.')).session_id, 'oneshot');
  assert.equal(
    (await runHermes(h.config(g.url), 'Check Relay.', { model: MODELS.flash })).session_id,
    'oneshot',
  );
  assert.equal(g.seen.length, 0);
});

test('a openrelay-wake-v1 envelope sends only its instruction to the gateway', async (t) => {
  const h = await home(t);
  const g = await gateway(t, {
    events: [{ event: 'run.completed', output: 'Replied.' }],
    status: { status: 'completed', output: 'Replied.', session_id: 's' },
  });
  const input = JSON.stringify({ protocol: 'openrelay-wake-v1', instruction: 'Read your inbox.' });
  await runConfiguredHermes(h.config(g.url), input);
  assert.deepEqual(g.seen.find((r) => r.url === '/v1/runs').body, { input: 'Read your inbox.' });
});
