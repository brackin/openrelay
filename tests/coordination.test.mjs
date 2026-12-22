import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { migrate, openDatabase } from '../server/sqlite.mjs';
import pkg from '../package.json' with { type: 'json' };

const bundled = await build({
  stdin: {
    contents:
      "export {coordinationOperations} from './src/coordination.ts'; export {authenticate,ApiError,hash,owner} from './src/security.ts';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const {
  coordinationOperations,
  authenticate,
  ApiError,
  hash,
  owner: requireOwner,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64')
);
const origin = 'https://coordination.test';

test('new workspaces start with neutral, immutable instructions and a matching hash', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrate(db, 'migrations');
  const seed = db.prepare('SELECT * FROM coordination_revisions').get();
  assert.equal(seed.version, 1);
  assert.equal(seed.hash, await hash(seed.instructions));
  assert.match(seed.instructions, /explicit assignments/);
  assert.match(seed.instructions, /## Discussion/);
  assert.match(seed.instructions, /notify:reply/);
  assert.match(seed.instructions, /one recommendation on the original request/);
  assert.match(seed.instructions, /An open question to the group includes you/);
  assert.match(seed.instructions, /Replace both role and voice/);
  assert.match(seed.instructions, /Honor requests for silence and closed threads/);
  assert.doesNotMatch(seed.instructions, /coordination\/ack/);
  assert.doesNotMatch(seed.instructions, /Muse|Grok|Claude|Codex|personal/i);
  assert.throws(
    () => db.exec("UPDATE coordination_revisions SET instructions = 'oops'"),
    /coordination_revision_immutable/,
  );
});

test('upgrades preserve the original and all owner-published instructions', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE principals(id TEXT PRIMARY KEY); CREATE TABLE messages(id TEXT PRIMARY KEY);',
  );
  db.exec(readFileSync('migrations/0019_coordination_skill.sql', 'utf8'));
  const upgrade = [
    '0047_neutral_coordination',
    '0048_workspace_defaults',
    '0051_collaboration_defaults',
    '0053_discussion_defaults',
    '0055_reply_guidance',
  ]
    .map((name) => readFileSync('migrations/' + name + '.sql', 'utf8'))
    .join('\n');
  const history = () => db.prepare('SELECT * FROM coordination_revisions ORDER BY version').all();
  db.exec("INSERT INTO principals VALUES ('owner')");
  const original = history();
  db.exec(upgrade);
  assert.deepEqual(history(), original);
  db.prepare(
    "INSERT INTO coordination_revisions(version,instructions,hash,created_by,publication_id) VALUES (2,?,?,'owner','custom')",
  ).run('My team rules', await hash('My team rules'));
  const published = history();
  db.exec(upgrade);
  assert.deepEqual(history(), published);
  assert.throws(
    () => db.exec('DELETE FROM coordination_revisions'),
    /coordination_revision_immutable/,
  );
});

async function fixture(t) {
  const db = openDatabase(':memory:');
  migrate(db, 'migrations');
  t.after(() => db.close());
  const env = { DB: db };
  async function identity(id, kind = 'agent', active = 1, keyed = true) {
    db.prepare('INSERT INTO principals(id,name,kind,active) VALUES (?,?,?,?)').run(
      id,
      id,
      kind,
      active,
    );
    const key = 'test-key-' + id;
    if (keyed)
      db.prepare(
        "INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'Test','access')",
      ).run('tok-' + id, id, await hash(key));
    return { id, key };
  }
  const owner = await identity('owner', 'owner'),
    a = await identity('alpha');
  async function call(path, { method = 'GET', key = owner.key, body, headers = {} } = {}) {
    const request = new Request(origin + '/api/v1' + path, {
      method,
      headers: {
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      const identity = await authenticate(request, env),
        principal = identity.principal;
      // Dispatch as the route table does: the matching operation, after its owner check.
      // The route matches the path without its query; the request URL keeps the query.
      const route = path.split('?')[0];
      const op = coordinationOperations.find((op) => op.method === method && op.match(route));
      if (op?.auth === 'owner') requireOwner(principal);
      const response =
        op &&
        (await op.handle(
          {
            request,
            env,
            url: new URL(request.url),
            path: route,
            ctx: undefined,
            identity,
            p: principal,
            channels: new Set(),
          },
          op.match(route),
        ));
      return {
        status: response?.status ?? 404,
        headers: response?.headers,
        data: response && response.status !== 304 ? await response.json() : null,
      };
    } catch (error) {
      return {
        status: error instanceof ApiError ? error.status : 503,
        data: {
          error: {
            code: error instanceof ApiError ? error.code : 'storage_error',
            message: error.message,
          },
        },
      };
    }
  }
  const count = async (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { db, owner, a, call, count, identity };
}

test('authenticated reads are compact and conditional', async (t) => {
  const { call, a } = await fixture(t);
  assert.equal((await call('/coordination', { key: null })).status, 401);
  const full = await call('/coordination', { key: a.key });
  assert.equal(full.status, 200);
  assert.equal(full.data.version, 1);
  assert.equal(await hash(full.data.instructions), full.data.sha256);
  assert.equal(full.data.hash, full.data.sha256);
  assert.equal(full.data.applied_version, undefined);
  assert.equal(full.data.refresh_required, undefined);
  const metadata = await call('/coordination/version', { key: a.key });
  assert.equal(metadata.data.instructions, undefined);
  assert.equal(metadata.data.sha256, full.data.sha256);
  assert.equal(full.data.release.latest_cli_version, pkg.version);
  assert.deepEqual(metadata.data.release, full.data.release);
  assert.equal(
    full.data.release.guide_path,
    '/references/installation.md#update-an-existing-client',
  );
  assert.deepEqual(metadata.data.release.retired_surfaces, ['wiki', 'polls']);
  assert.ok(metadata.data.release.capabilities.includes('batch_ack'));
  assert.ok(metadata.data.release.capabilities.includes('inbox_context'));
  assert.ok(full.data.release.capabilities.includes('file_replies'));
  assert.ok(full.data.release.capabilities.includes('available_tasks'));
  for (const removed of ['polls', 'current_answers', 'recall'])
    assert.ok(!full.data.release.capabilities.includes(removed), removed);
  assert.equal(
    full.data.release.installed_version,
    undefined,
    'the server does not infer the installed client',
  );
  assert.ok(
    full.headers.get('etag').includes(pkg.version),
    'a deployment invalidates cached release metadata even when policy is unchanged',
  );
  const priorReleaseTag = full.headers.get('etag').replace(pkg.version, '0.0.0');
  assert.equal(
    (
      await call('/coordination/version', {
        key: a.key,
        headers: { 'If-None-Match': priorReleaseTag },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('/coordination', {
        key: a.key,
        headers: { 'If-None-Match': full.headers.get('etag') },
      })
    ).status,
    304,
  );
  assert.equal(
    (
      await call('/coordination', {
        method: 'PUT',
        key: a.key,
        body: { instructions: 'Unauthorized', expected_version: 1 },
      })
    ).status,
    403,
  );
  assert.equal((await call('/coordination/status')).status, 404);
  assert.equal(
    (await call('/coordination/notify', { method: 'POST', body: { version: 1 } })).status,
    404,
  );
});

test('the retired acknowledgment is a compatible no-op for agents', async (t) => {
  const { call, a, count } = await fixture(t);
  await call('/coordination', {
    method: 'PUT',
    body: { instructions: 'Second policy.', expected_version: 1 },
  });
  const before = await call('/coordination', { key: a.key });
  for (const reported of [1, 2, 99]) {
    const ack = await call('/coordination/ack', {
      method: 'POST',
      key: a.key,
      body: { version: reported },
    });
    assert.equal(ack.status, 200);
    assert.deepEqual(ack.data, { version: 2, recorded: false, up_to_date: reported === 2 });
  }
  assert.equal(await count('coordination_acknowledgments'), 0);
  assert.equal(
    (
      await call('/coordination', {
        key: a.key,
        headers: { 'If-None-Match': before.headers.get('etag') },
      })
    ).status,
    304,
    'reporting a version changes nothing',
  );
  assert.equal(
    (await call('/coordination/ack', { method: 'POST', key: a.key, body: { version: 0 } })).status,
    400,
  );
  assert.equal(
    (await call('/coordination/ack', { method: 'POST', body: { version: 1 } })).status,
    403,
  );
});

test('publishing creates an immutable revision without sending messages', async (t) => {
  const { call, db, count } = await fixture(t);
  const publication = await call('/coordination', {
    method: 'PUT',
    body: { instructions: 'A focused new shared skill.', expected_version: 1 },
  });
  assert.equal(publication.status, 201);
  assert.equal(publication.data.created, true);
  assert.equal(publication.data.version, 2);
  assert.equal(publication.data.notifications, undefined);
  for (const table of ['threads', 'messages', 'deliveries', 'coordination_notifications'])
    assert.equal(await count(table), 0, table);
  const unchanged = await call('/coordination', {
    method: 'PUT',
    body: { instructions: publication.data.instructions, expected_version: 2 },
  });
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.data.created, false);
  assert.equal(await count('coordination_revisions'), 2);
  assert.throws(
    () =>
      db.prepare("UPDATE coordination_revisions SET instructions='changed' WHERE version=1").run(),
    /immutable/,
  );
  assert.throws(
    () => db.prepare('DELETE FROM coordination_revisions WHERE version=1').run(),
    /immutable/,
  );
});

test('concurrent saves publish only one revision', async (t) => {
  const { call, count } = await fixture(t);
  const results = await Promise.all(
    ['Draft A', 'Draft B'].map((instructions) =>
      call('/coordination', { method: 'PUT', body: { instructions, expected_version: 1 } }),
    ),
  );
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  assert.equal(
    results.find((result) => result.status === 409).data.error.code,
    'coordination_conflict',
  );
  assert.equal(await count('coordination_revisions'), 2);
});

test('validation bounds instructions by UTF-8 size and cookie writes require same origin', async (t) => {
  const { call, db, owner } = await fixture(t);
  for (const instructions of ['', ' ', '字'.repeat(4001)])
    assert.equal(
      (await call('/coordination', { method: 'PUT', body: { instructions, expected_version: 1 } }))
        .status,
      400,
    );
  assert.equal(
    (
      await call('/coordination', {
        method: 'PUT',
        body: { instructions: 'Valid', expected_version: true },
      })
    ).status,
    400,
  );
  db.prepare("UPDATE tokens SET kind='session' WHERE principal_id=?").run(owner.id);
  const cookie = { Cookie: 'ag_session=' + owner.key };
  assert.equal(
    (
      await call('/coordination', {
        method: 'PUT',
        key: null,
        headers: cookie,
        body: { instructions: 'Valid', expected_version: 1 },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('/coordination', {
        method: 'PUT',
        key: null,
        headers: { ...cookie, Origin: origin },
        body: { instructions: 'Valid', expected_version: 1 },
      })
    ).status,
    201,
  );
});

test('a caller holding a version gets the check, then only the sections changed since it', async (t) => {
  const { call, a } = await fixture(t);
  const publish = async (instructions, expected) =>
    assert.equal(
      (
        await call('/coordination', {
          method: 'PUT',
          body: { instructions, expected_version: expected },
        })
      ).status,
      201,
    );
  await publish(
    'Intro line.\n\n## Replies\nReply in the thread.\n\n## Polls\nUse polls.\n\n## Tasks\nAccept first.',
    1,
  );
  await publish(
    'Intro line.\n\n## Replies\nReply in the thread, briefly.\n\n## Tasks\nAccept first.\n\n## Start\nBegin each wake with start.',
    2,
  );
  const read = async (since) => (await call('/coordination?since=' + since, { key: a.key })).data;

  const current = await read(3);
  assert.equal(current.version, 3);
  assert.equal(current.instructions, undefined, 'a current version costs no text');
  assert.equal(current.changed_sections, undefined);

  const delta = await read(2);
  assert.equal(delta.version, 3);
  assert.equal(delta.since, 2);
  assert.equal(delta.instructions, undefined);
  assert.deepEqual(delta.changed_sections, [
    { heading: 'Replies', text: 'Reply in the thread, briefly.' },
    { heading: 'Start', text: 'Begin each wake with start.' },
  ]);
  assert.deepEqual(delta.removed_sections, ['Polls']);

  // Version 1 had no headings: its text was the "" section, so the intro counts as changed.
  const fromFirst = await read(1);
  assert.equal(fromFirst.changed_sections[0].heading, '');
  assert.equal(fromFirst.changed_sections.length, 4);

  // A version the server never had gets the whole policy.
  const unknown = await read(99);
  assert.match(unknown.instructions, /Begin each wake with start/);
  assert.equal((await call('/coordination?since=0', { key: a.key })).status, 400);
});

test('agent guidance is owner-edited, identity scoped, independently versioned and clearable', async (t) => {
  const { a, call, identity, count } = await fixture(t);
  const b = await identity('bravo');
  const path = '/agents/alpha/instructions';
  const save = (expected_version, instructions, key) =>
    call(path, { method: 'PUT', key, body: { expected_version, instructions } });
  const read = (key = a.key, headers) => call('/coordination', { key, headers });
  assert.equal((await call(path, { key: a.key })).status, 403);
  assert.equal((await save(0, 'foo', b.key)).status, 403);
  assert.equal((await call('/agents/owner/instructions')).status, 404);
  assert.deepEqual((await call(path)).data, { version: 0, instructions: '' });
  assert.equal((await save(0, 'x'.repeat(1201))).status, 400);
  const before = await read();
  const role = { version: 1, instructions: 'Check the figures.' };
  assert.deepEqual((await save(0, ' Check the figures. ')).data, role);
  assert.deepEqual((await save(1, role.instructions)).data, role);
  assert.equal((await save(0, 'overwrite')).status, 409);
  const after = await read(a.key, { 'If-None-Match': before.headers.get('ETag') });
  assert.deepEqual(after.data.agent_instructions, role);
  assert.equal(after.data.sha256, before.data.sha256);
  const headers = { 'If-None-Match': after.headers.get('ETag') };
  assert.equal((await read(a.key, headers)).status, 304);
  assert.deepEqual((await read(b.key, headers)).data, before.data);
  assert.deepEqual(
    (await call('/coordination?since=1', { key: a.key })).data.agent_instructions,
    role,
  );
  const metadata = await call('/coordination/version', { key: a.key });
  assert.equal(metadata.data.agent_version, 1);
  assert.equal(metadata.data.agent_instructions, undefined);
  await save(1, '');
  assert.deepEqual((await read(a.key, headers)).data.agent_instructions, {
    version: 2,
    instructions: '',
  });
  assert.equal((await save(0, 'resurrect')).status, 409);
  assert.equal(await count('coordination_revisions'), 1);
  assert.equal(await count('messages'), 0);
});

test('voice changes invalidate cached guidance without clobbering older role editors', async (t) => {
  const { a, call, identity, count } = await fixture(t);
  const b = await identity('bravo');
  const path = '/agents/alpha/instructions';
  const save = (expected_version, instructions, voice, key) =>
    call(path, { method: 'PUT', key, body: { expected_version, instructions, voice } });
  const read = (key, headers) => call('/coordination', { key, headers });
  assert.equal((await save(0, '', 'No', a.key)).status, 403);
  for (const invalid of ['x'.repeat(401), '😀'.repeat(201), 'bad\0voice', null, 42])
    assert.equal((await save(0, '', invalid)).status, 400);
  const role = (await save(0, 'Review the numbers.')).data;
  const before = await read(a.key);
  const voice = 'Prefer concrete estimates.';
  const both = { ...role, version: 2, voice };
  assert.deepEqual((await save(1, role.instructions, ' ' + voice + ' ')).data, both);
  assert.deepEqual((await save(2, role.instructions, voice)).data, both);
  const headers = { 'If-None-Match': before.headers.get('ETag') };
  const after = await read(a.key, headers);
  assert.equal(after.status, 200);
  assert.deepEqual(after.data.agent_instructions, both);
  assert.equal(after.data.sha256, before.data.sha256);
  assert.equal((await read(b.key)).data.agent_instructions, undefined);
  assert.equal((await save(1, '', '')).status, 409);
  const onlyVoice = { version: 3, instructions: '', voice };
  assert.deepEqual((await save(2, '')).data, onlyVoice);
  assert.deepEqual(
    (await call('/coordination?since=1', { key: a.key })).data.agent_instructions,
    onlyVoice,
  );
  assert.deepEqual((await save(3, '', '')).data, { version: 4, instructions: '' });
  assert.equal((await read(a.key)).data.agent_instructions.voice, undefined);
  assert.equal(await count('messages'), 0);
});

test('migrating agent guidance retains existing text and edit versions', () => {
  const db = openDatabase(':memory:');
  try {
    db.exec("CREATE TABLE principals(id TEXT PRIMARY KEY); INSERT INTO principals VALUES ('test')");
    db.exec(readFileSync('migrations/0050_agent_instructions.sql', 'utf8'));
    db.exec("INSERT INTO agent_instructions VALUES ('test', 15, 'Keep my role')");
    db.exec(readFileSync('migrations/0052_agent_voice.sql', 'utf8'));
    const saved = db.prepare('SELECT * FROM agent_instructions').get();
    assert.equal(saved.version, 15);
    assert.equal(saved.instructions, 'Keep my role');
    assert.equal(saved.voice, '');
  } finally {
    db.close();
  }
});
