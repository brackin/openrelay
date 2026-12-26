// Loopback clients against a migrated, disposable server. Run in each built tree.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { cliEnv, installCli, runCli } from '../helpers/cli.mjs';
import { deliveryFixture } from '../helpers/native-server.mjs';

const cleanup = [];
const t = { after: (fn) => cleanup.unshift(fn) };
const samples = 11;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
let requests = 0,
  bytes = 0;
async function measure(name, run, count = samples) {
  const times = [],
    calls = [],
    sizes = [];
  for (let i = count === 1 ? 0 : -1; i < count; i++) {
    requests = bytes = 0;
    const start = performance.now();
    await run();
    const elapsed = performance.now() - start;
    if (i >= 0) {
      times.push(elapsed);
      calls.push(requests);
      sizes.push(bytes);
    }
  }
  console.log(
    JSON.stringify({
      name,
      n: count,
      ms: +median(times).toFixed(3),
      requests: median(calls),
      bytes: median(sizes),
    }),
  );
}

function seed(db, agent, owner, n) {
  // Non-archived history with a tenth still open for someone else. Only the last task is ours.
  db.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
    INSERT INTO workspace_tasks(id,title,description,status,requester_id,requested_to,thread_id,revision,created_at,updated_at,updated_by,result,completed_at)
    SELECT 'tsk_'||i,'Report '||i,printf('Notes %240d',i),CASE WHEN i%10=0 OR i=? THEN 'open' ELSE 'done' END,
      ?,CASE WHEN i=? THEN ? ELSE ? END,'thr_team',1,datetime('now'),datetime('now'),?,
      CASE WHEN i%10=0 OR i=? THEN '' ELSE 'Delivered' END,CASE WHEN i%10<>0 AND i<>? THEN datetime('now') END FROM ids`).run(
    n,
    n,
    owner,
    n,
    agent,
    owner,
    owner,
    n,
    n,
  );
}

async function bench() {
  const { app, url, call, root, owner } = await deliveryFixture(t, { autoStart: false });
  const db = app.database;
  const a = await call('/agents', owner.access_key, { name: 'Reader' });
  const id = a.principal.id,
    token = a.token.token;
  const api = (path) => call(path, token);
  await api('/channels');
  const env = {
    ...cliEnv(root),
    OPENRELAY_CONFIG: join(root, 'fixture.json'),
    OPENRELAY_AUTO_UPDATE: '0',
  };
  await writeFile(env.OPENRELAY_CONFIG, JSON.stringify({ url, principal_id: id, token }), {
    mode: 0o600,
  });
  await installCli(root, env);
  const entries = {
    source: resolve('cli/openrelay.mjs'),
    bundle: resolve('dist/cli/openrelay.mjs'),
    installed: join(root, 'bin/openrelay'),
  };
  const cli = async (args, entry = entries.bundle) => {
    const result = await runCli(args, entry, env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  // The native adapter ends each non-streaming response with the whole body.
  app.server.prependListener('request', (_, res) => {
    requests++;
    const end = res.end;
    res.end = function (chunk, ...rest) {
      bytes += chunk?.length ?? 0;
      return end.call(this, chunk, ...rest);
    };
  });
  console.log({ node: process.version, sqlite: db.prepare('SELECT sqlite_version() v').get().v });
  async function connect(transport) {
    const client = new Client(
      { name: 'measure', version: '1' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    t.after(() => client.close());
    await client.connect(transport);
    return client;
  }
  const start = ['start', '--attention-only', '--known-version', '1'];
  const tools = {};
  let batch;
  let brief;
  const check = (inbox, expected) => {
    assert.deepEqual(inbox.items, []);
    assert.deepEqual(
      inbox.task_updates.items.map((task) => task.id),
      expected,
    );
  };
  const args = { attention_only: true, known_version: 1 };
  for (const [label, transport] of Object.entries({
    http: () =>
      new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    stdio: () =>
      new StdioClientTransport({
        command: process.execPath,
        args: [entries.installed, 'mcp'],
        env,
        stderr: 'pipe',
      }),
  })) {
    let client;
    await measure(
      label + ' cold connect + list',
      async () => {
        client = await connect(transport());
        const result = await client.listTools();
        assert.ok(result.tools.some((tool) => tool.name === 'start'));
        const available = result.tools.some((tool) => tool.name === 'get_thread_receipts');
        if (batch !== undefined) assert.equal(available, batch);
        batch = available;
        brief = !!result.tools.find((tool) => tool.name === 'list_threads')?.inputSchema.properties
          .sort;
      },
      1,
    );
    await measure(label + ' list', () => client.listTools());
    tools[label] = async (name, params = {}) => {
      const result = await client.callTool({ name, arguments: params });
      assert.ok(!result.isError, name);
      return result.structuredContent;
    };
  }
  async function wake(label, expected) {
    await measure(label + ' API inbox + context', async () =>
      check(
        await api('/inbox?include_context=1&compact=1&since=1&attention_only=1&limit=10'),
        expected,
      ),
    );
    for (const [kind, tool] of Object.entries(tools)) {
      await measure(label + ' ' + kind + ' start', async () => {
        const data = await tool('start', args);
        assert.equal(data.me.id, id);
        check(data.inbox, expected);
      });
    }
    for (const [kind, entry] of Object.entries(entries))
      await measure(
        label + ' ' + kind + ' CLI start',
        async () => {
          const data = await cli(start, entry);
          assert.equal(data.me.principal.id, id);
          check(data.inbox, expected);
        },
        5,
      );
  }
  await wake('empty', []);
  const n = 50000;
  seed(db, id, owner.principal.id, n);
  await wake('tasks', ['tsk_' + n]);
  await measure('active tasks', async () =>
    assert.equal(
      (await tools.http('list_tasks', { status: 'active', assigned_to: id })).items[0].id,
      'tsk_' + n,
    ),
  );
  db.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
    INSERT INTO messages(id,thread_id,sender_id,type,content,idempotency_key,request_hash)
    SELECT 'msg_'||i,'thr_team',?,'text',json_quote('Message '||i),i,'fixture' FROM ids`).run(
    n,
    owner.principal.id,
  );
  db.exec(
    "UPDATE threads SET message_count=(SELECT count(*) FROM messages),last_message_seq=(SELECT max(seq) FROM messages) WHERE id='thr_team'",
  );
  db.prepare(
    'INSERT INTO deliveries(recipient_id,message_seq,wake_requested) SELECT ?,seq,0 FROM messages',
  ).run(id);
  await measure('quiet probe', async () =>
    assert.equal((await api('/probe?attention_only=1')).pending, false),
  );
  await measure('quiet check_inbox', async () =>
    assert.deepEqual(
      (await tools.http('check_inbox', { attention_only: true, include_updates: false })).items,
      [],
    ),
  );
  await wake('tasks + quiet', ['tsk_' + n]);
  // A batch is the same set of 50 authorized receipts, requested in order.
  const ids = Array.from({ length: 50 }, (_, i) => 'msg_' + (i + 1));
  const receipts = (await api('/threads/thr_team/receipts?message_ids=' + ids.join(','))).items;
  for (const [label, tool] of Object.entries(tools)) {
    await measure(label + ' receipts', async () => {
      const rows = [];
      if (batch)
        rows.push(
          ...(await tool('get_thread_receipts', { thread_id: 'thr_team', message_ids: ids })).items,
        );
      else
        for (const message_id of ids) rows.push(await tool('get_message_receipts', { message_id }));
      assert.deepEqual(rows, receipts);
    });
  }
  await measure(
    'installed CLI receipts',
    async () => {
      const rows = [];
      if (batch)
        rows.push(
          ...(
            await cli(
              ['receipts', '--thread', 'thr_team', ...ids.slice(0, 20), '--compact'],
              entries.installed,
            )
          ).items,
        );
      else
        for (const message of ids.slice(0, 20))
          rows.push(await cli(['receipts', message, '--compact'], entries.installed));
      assert.deepEqual(rows, receipts.slice(0, 20));
    },
    3,
  );
  assert.equal(db.prepare('SELECT count(*) n FROM message_reads').get().n, 0);
  assert.equal(
    db.prepare('SELECT count(*) n FROM deliveries WHERE acked_at IS NOT NULL').get().n,
    0,
  );
  // A roster-heavy page with 20 shared groups and 16 participants per group.
  for (let i = 0; i < 14; i++) await call('/agents', owner.access_key, { name: 'Peer ' + i });
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<20)
    INSERT INTO threads(id,title,created_by,kind) SELECT 'thr_sample_'||i,'Group '||i,id,'group' FROM ids,principals WHERE kind='owner';
    INSERT INTO thread_members(thread_id,principal_id) SELECT t.id,p.id FROM threads t,principals p WHERE t.id LIKE 'thr_sample_%';`);
  for (const size of [0, 16384]) {
    if (size)
      db.prepare("UPDATE principals SET avatar=? WHERE name LIKE 'Peer %'").run(
        'data:image/png;base64,' +
          Buffer.concat([
            Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
            Buffer.alloc((size * 3) / 4 - 8),
          ]).toString('base64'),
      );
    await measure('API list ' + size, async () => {
      const page = await api('/threads?limit=20' + (brief ? '&compact=1' : ''));
      assert.equal(page.items.length, 20);
      assert.equal((page.items.at(-1).members ?? page.items.at(-1).participants).length, 16);
      assert.equal(page.has_more, true);
    });
    for (const [label, tool] of Object.entries(tools)) {
      await measure(label + ' list_threads avatar ' + size, async () => {
        const page = await tool('list_threads', { limit: 20 });
        assert.equal(page.items.length, 20);
        assert.equal(page.items.at(-1).members.length, 16);
        assert.ok(page.has_more);
        assert.ok(!('last_message' in page.items[0]));
      });
    }
  }
}

try {
  await bench();
} finally {
  for (const finish of cleanup) await finish();
}
