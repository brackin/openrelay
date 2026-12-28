import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { worker } from '../../helpers/worker.mjs';
import { fixtureApi } from '../../helpers/http.mjs';
import { cliEnv, cliProfiles, runCli } from '../../helpers/cli.mjs';
import { nativeServer } from '../../helpers/native-server.mjs';
import { emitReactionUpdates } from '../../../scripts/commands/reaction-cursor.mjs';

const exec = promisify(execFile);
let directory, cli;
before(async () => {
  if (process.env.OPENRELAY_TEST_CLI_STANDALONE) {
    cli = resolve(process.env.OPENRELAY_TEST_CLI_STANDALONE);
    return;
  }
  directory = await mkdtemp(join(tmpdir(), 'apc-reaction-cli-package-'));
  // Exercise the archive that agents actually download, not a source entry point.
  const archive = resolve(process.env.OPENRELAY_TEST_CLI_ARCHIVE || 'dist/openrelay-cli.tgz');
  await exec('tar', ['-xzf', archive, '-C', directory]);
  cli = join(directory, 'package', 'openrelay.mjs');
});
after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function fixture(t) {
  let responseOverride;
  const {
    root: scratch,
    app,
    url,
    secret,
  } = await nativeServer(t, {
    handler: {
      // An override answers a request itself, or null to let the instance answer; it may also
      // call `answer` to have the instance answer later.
      fetch: (request, ...args) =>
        responseOverride?.(request, () => worker.fetch(request, ...args)) ??
        worker.fetch(request, ...args),
    },
  });
  const requests = [];
  app.server.on('request', (request) =>
    requests.push({ method: request.method, url: request.url }),
  );
  const api = fixtureApi(url);
  const owner = await api('/setup', null, { name: 'Owner', setup_secret: secret });
  const agents = [];
  for (const name of ['Muse', 'Grok Bot', 'Claude'])
    agents.push(await api('/agents', owner.access_key, { name }));
  const profiles = await cliProfiles(scratch, url, [...agents, owner], {
    fields: { fixture_state: 'preserve this byte for byte' },
    onboarding: '{"mode":"manual","fixture":"unchanged"}\n',
  });
  function environment(index, { envOnly = false, extraEnv = {} } = {}) {
    const env = cliEnv(scratch);
    if (envOnly) {
      env.OPENRELAY_URL = url;
      env.OPENRELAY_TOKEN = agents[index].token.token;
    } else env.OPENRELAY_CONFIG = profiles.paths[index];
    return { ...env, ...extraEnv };
  }
  async function run(index, args, { fails = false, help = false, entry = cli, ...options } = {}) {
    const env = environment(index, options);
    const result = await runCli(args, entry, env);
    for (const agent of agents)
      assert.ok(
        !(result.stdout + result.stderr).includes(agent.token.token),
        'CLI must not expose private credentials',
      );
    if (fails) {
      assert.notEqual(result.code, 0, args.join(' ') + ' unexpectedly succeeded');
      return result;
    }
    assert.equal(result.code, 0, result.stderr);
    return help ? result.stdout : JSON.parse(result.stdout);
  }
  const cursorRoot = join(scratch, '.config', 'openrelay', 'reaction-cursors');
  const cursorDirectory = (index, instance = url) =>
    join(
      cursorRoot,
      createHash('sha256')
        .update(JSON.stringify([instance + '/api/v1', (agents[index] ?? owner).principal.id]))
        .digest('hex'),
    );
  async function saved(index) {
    const path = cursorDirectory(index),
      names = await readdir(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
    const values = await Promise.all(
      names
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => JSON.parse(await readFile(join(path, name), 'utf8'))),
    );
    return values.sort((a, b) => (BigInt(a.next_cursor) < BigInt(b.next_cursor) ? 1 : -1))[0];
  }
  async function state() {
    const value = {};
    for (const table of [
      'messages',
      'deliveries',
      'message_reads',
      'browser_message_reads',
      'native_wake_queue',
      'tokens',
    ])
      value[table] = app.database.prepare('SELECT * FROM ' + table).all();
    return value;
  }
  const send = async (index, body = {}) =>
    (
      await api('/messages', agents[index].token.token, {
        thread_id: 'thr_team',
        type: 'text',
        content: 'A useful update',
        ...body,
      })
    ).message;
  return {
    app,
    agents,
    owner,
    requests,
    api,
    run,
    send,
    state,
    privateStateUnchanged: profiles.assertUnchanged,
    scratch,
    profiles: profiles.paths,
    url,
    environment,
    saved,
    cursorRoot,
    cursorDirectory,
    override: (value) => {
      responseOverride = value;
    },
  };
}

test('packaged reaction commands use the saved identity, are idempotent and never send, read, ACK or wake', async (t) => {
  const f = await fixture(t),
    message = await f.send(0),
    before = await f.state();
  const added = await f.run(1, ['react', message.id, '❤']);
  assert.deepEqual(added.reactions, [
    {
      emoji: '❤️',
      count: 1,
      reacted: true,
      reactors: [{ principal_id: f.agents[1].principal.id, name: 'Grok Bot', kind: 'agent' }],
    },
  ]);
  assert.deepEqual(await f.run(1, ['add_reaction', message.id, '❤️']), added);
  assert.equal(
    f.app.database.prepare('SELECT COUNT(*) AS count FROM reaction_events').get().count,
    1,
  );
  await f.run(0, ['react', message.id, '❤️']);
  const both = await f.run(1, ['get_message_reactions', message.id]);
  assert.equal(both.reactions[0].count, 2);
  await f.run(1, ['unreact', message.id, '❤']);
  await f.run(1, ['remove_reaction', message.id, '❤️']);
  const remaining = await f.run(1, ['reactions', message.id]);
  assert.equal(remaining.reactions[0].reacted, false);
  assert.deepEqual(
    remaining.reactions[0].reactors.map((person) => person.principal_id),
    [f.agents[0].principal.id],
  );
  await f.run(1, ['react', message.id, '👩🏽‍💻']);
  assert.equal((await f.run(1, ['reactions', message.id])).reactions[1].emoji, '👩🏽‍💻');
  assert.deepEqual(await f.state(), before);
  await f.privateStateUnchanged();
});

test('packaged quiet updates preserve cursors and inbox legacy output while exposing additions and removals', async (t) => {
  const f = await fixture(t),
    message = await f.send(0);
  await f.run(1, ['react', message.id, '👍']);
  await f.run(1, ['unreact', message.id, '👍']);
  const before = await f.state(),
    first = await f.run(0, ['reaction-updates', '--after', '0', '--limit', '1']);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].action, 'added');
  assert.equal(first.has_more, true);
  assert.equal(first.items[0].actor.principal_id, f.agents[1].principal.id);
  const second = await f.run(0, [
    'get_reaction_updates',
    '--limit',
    '1',
    '--after',
    first.next_cursor,
  ]);
  assert.equal(second.items[0].action, 'removed');
  assert.equal(second.has_more, false);
  assert.deepEqual(await f.run(0, ['reaction-updates', '--after', second.next_cursor]), {
    items: [],
    next_cursor: second.next_cursor,
    has_more: false,
  });
  assert.equal(await f.saved(0), undefined, 'manual cursor calls do not create automatic state');
  const recent = await f.run(0, ['reaction-updates']);
  assert.equal(recent.items.length, 2);
  assert.equal(recent.has_more, false);
  assert.equal(
    f.requests.at(-1).url,
    '/api/v1/reactions/updates',
    'omitted cursor must retain recent-window semantics',
  );
  f.app.database
    .prepare(
      "INSERT INTO reaction_events(seq,message_seq,principal_id,emoji,action) VALUES (9007199254740993,?,?,?,'added')",
    )
    .run(message.seq, f.agents[1].principal.id, '🔥');
  const large = await f.run(0, ['reaction-updates', '--after', '9007199254740992']);
  assert.equal(large.next_cursor, '9007199254740993');
  assert.equal(large.items[0].seq, '9007199254740993');
  assert.deepEqual(await f.state(), before);
  const inbox = await f.run(0, [
    'inbox',
    '--reaction-after',
    '9007199254740992',
    '--attention-only',
    '--page',
    '--reaction-limit',
    '1',
  ]);
  assert.deepEqual(inbox.items, []);
  assert.deepEqual(inbox.reaction_updates, large);
  assert.deepEqual(
    await f.run(0, ['inbox', '--page', '--after', '0', '--reaction-after', large.next_cursor]),
    {
      items: [],
      next_cursor: '0',
      has_more: false,
      reaction_updates: { items: [], next_cursor: large.next_cursor, has_more: false },
      task_updates: { items: [], has_more: false },
    },
  );
  assert.deepEqual(
    await f.run(0, ['inbox']),
    [],
    'existing receiver clients still get the legacy message array',
  );
  assert.equal(
    (await f.saved(0)).next_cursor,
    recent.next_cursor,
    'explicit reaction-after leaves automatic progress untouched',
  );
  assert.deepEqual(
    await f.run(0, ['reaction-updates']),
    large,
    'automatic progress preserves decimal cursors above Number.MAX_SAFE_INTEGER',
  );
  assert.equal((await f.saved(0)).next_cursor, large.next_cursor);
  assert.equal(
    (await f.run(0, ['inbox', '--page'])).reaction_updates.next_cursor,
    large.next_cursor,
  );
  await f.privateStateUnchanged();
});

test('packaged reaction commands preserve private membership and reject malformed input without requests', async (t) => {
  const f = await fixture(t),
    message = (
      await f.api('/messages', f.agents[0].token.token, {
        to: [f.agents[1].principal.id],
        type: 'text',
        content: 'Private context',
      })
    ).message;
  assert.match((await f.run(2, ['react', message.id, '👍'], { fails: true })).stderr, /404/);
  assert.match((await f.run(3, ['react', message.id, '👍'], { fails: true })).stderr, /403/);
  assert.deepEqual((await f.run(0, ['reactions', message.id])).reactions, []);
  const before = f.requests.length;
  for (const args of [
    ['react'],
    ['react', message.id],
    ['react', message.id, '👍', 'extra'],
    ['react', '../other', '👍'],
    ['unreact', message.id, ''],
    ['reactions', message.id, 'extra'],
    ['reaction-updates', '--after', '-1'],
    ['reaction-updates', '--after', '1.2'],
    ['reaction-updates', '--after', '9223372036854775808'],
    ['reaction-updates', '--after'],
    ['reaction-updates', '--after', '0', '--after', '1'],
    ['reaction-updates', '--limit', '0'],
    ['reaction-updates', '--limit', '51'],
    ['reaction-updates', '--limit', '1', '--limit', '2'],
    ['inbox', '--reaction-after', '0'],
    ['inbox', '--page', '--reaction-after'],
    ['inbox', '--page', '--reaction-limit', '51'],
    ['inbox', '--page', '--reaction-after', '0', '--reaction-after', '1'],
  ])
    await f.run(0, args, { fails: true });
  for (const command of [
    'react',
    'unreact',
    'reactions',
    'reaction-updates',
    'add_reaction',
    'remove_reaction',
    'get_message_reactions',
    'get_reaction_updates',
  ]) {
    const name =
      {
        add_reaction: 'react',
        remove_reaction: 'unreact',
        get_message_reactions: 'reactions',
        get_reaction_updates: 'reaction-updates',
      }[command] ?? command;
    const help = await f.run(0, [command, '--help'], { help: true });
    assert.match(help, new RegExp('Relay ' + name + '\\n'));
  }
  assert.equal(
    f.requests.length,
    before,
    'invalid inputs and help must not make instance requests',
  );
  await f.privateStateUnchanged();
});

test('default reaction checks persist across processes and inbox pages, while manual replay and bare inbox do not consume progress', async (t) => {
  const f = await fixture(t),
    message = await f.send(0);
  for (let index = 0; index < 25; index++)
    f.app.database
      .prepare(
        'INSERT INTO reaction_events(message_seq,principal_id,emoji,action) VALUES (?,?,?,?)',
      )
      .run(message.seq, f.agents[1].principal.id, '👍', index % 2 ? 'removed' : 'added');
  const before = await f.state();
  const recent = await f.run(0, ['reaction-updates']);
  assert.equal(
    recent.items.length,
    20,
    'first use keeps the recent window rather than downloading history',
  );
  assert.equal(recent.items[0].seq, '6');
  assert.equal((await f.saved(0)).next_cursor, recent.next_cursor);
  const checkpoint = join(f.cursorDirectory(0), recent.next_cursor + '.json');
  // An old, exact timestamp catches an atomic replacement even on a coarse filesystem.
  await utimes(checkpoint, 1_600_000_000, 1_600_000_000);
  assert.deepEqual(await f.run(0, ['get_reaction_updates']), {
    items: [],
    next_cursor: recent.next_cursor,
    has_more: false,
  });
  assert.equal(f.requests.at(-1).url, '/api/v1/reactions/updates?after=25');
  assert.equal(
    (await stat(checkpoint)).mtimeMs,
    1_600_000_000_000,
    'idle check keeps the checkpoint',
  );
  await f.run(1, ['react', message.id, '🔥']);
  const requestCount = f.requests.length;
  const replay = await f.run(0, ['reaction-updates', '--after', '0', '--limit', '1']);
  assert.equal(replay.items[0].seq, '1');
  assert.equal((await f.saved(0)).next_cursor, '25');
  assert.deepEqual(
    f.requests.slice(requestCount).map((item) => item.url),
    ['/api/v1/reactions/updates?after=0&limit=1'],
    'manual replay needs no identity lookup',
  );
  assert.deepEqual(await f.run(0, ['inbox']), []);
  assert.equal((await f.saved(0)).next_cursor, '25');
  const inbox = await f.run(0, ['inbox', '--page', '--after', '0', '--attention-only']);
  assert.equal(inbox.reaction_updates.items[0].emoji, '🔥');
  assert.equal((await f.saved(0)).next_cursor, inbox.reaction_updates.next_cursor);
  assert.match(f.requests.at(-1).url, /reaction_after=25/);
  assert.equal((await f.run(0, ['reaction-updates'])).items.length, 0);
  assert.deepEqual(await f.state(), before, 'cursor persistence does not ACK, read, send or wake');
  assert.equal((await stat(f.cursorRoot)).mode & 0o077, 0);
  assert.equal((await stat(f.cursorDirectory(0))).mode & 0o077, 0);
  for (const name of await readdir(f.cursorDirectory(0)))
    assert.equal((await stat(join(f.cursorDirectory(0), name))).mode & 0o077, 0);
  await f.privateStateUnchanged();
});

test('reaction progress is isolated by verified identity and instance, including environment-only connections', async (t) => {
  const f = await fixture(t),
    other = await fixture(t),
    message = await f.send(0),
    theirs = await f.send(1);
  await f.run(1, ['react', message.id, '👍']);
  await f.run(0, ['react', theirs.id, '🔥']);
  assert.equal((await f.run(0, ['reaction-updates'], { envOnly: true })).items.length, 1);
  assert.equal(
    (await f.run(0, ['reaction-updates'])).items.length,
    0,
    'profile and environment modes share one authenticated identity',
  );
  assert.equal(
    (await f.run(1, ['reaction-updates'])).items.length,
    1,
    'another identity starts with its own recent feed',
  );
  const foreign = await other.send(0);
  await other.run(1, ['react', foreign.id, '😂']);
  // Separate instances may reuse a principal ID; identity alone is not a scope.
  other.override((request) =>
    new URL(request.url).pathname === '/api/v1/me'
      ? Response.json({ principal: f.agents[0].principal })
      : null,
  );
  const fromOther = await f.run(0, ['reaction-updates'], {
    envOnly: true,
    extraEnv: { OPENRELAY_URL: other.url, OPENRELAY_TOKEN: other.agents[0].token.token },
  });
  assert.equal(fromOther.items[0].emoji, '😂');
  assert.equal((await readdir(f.cursorRoot)).length, 3);
  assert.equal(
    (await f.saved(0)).next_cursor,
    '1',
    'the same ID on another instance cannot replace this instance cursor',
  );
  const earlier = await f.saved(0);
  const mismatch = await f.run(0, ['reaction-updates'], {
    extraEnv: { OPENRELAY_TOKEN: f.agents[1].token.token },
    fails: true,
  });
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /identity/);
  assert.deepEqual(await f.saved(0), earlier);
  await f.privateStateUnchanged();
});

test('a profile key reads its inbox page and reactions in one request, with the output and progress an identity lookup gave', async (t) => {
  const f = await fixture(t),
    mine = await f.send(0);
  await f.send(1, { content: 'Anything blocking Friday?' });
  // Two homes keep two copies of the same Agent's progress: one checked through a profile key,
  // one through that same key exported in the environment, which is still the profile's own key
  // and so needs no read_me first.
  const homes = { profile: join(f.scratch, 'profile-home'), verified: join(f.scratch, 'env-home') };
  const saved = async (home) => {
    const path = join(
      home,
      '.config',
      'openrelay',
      'reaction-cursors',
      createHash('sha256')
        .update(JSON.stringify([f.url + '/api/v1', f.agents[0].principal.id]))
        .digest('hex'),
    );
    return (await readdir(path)).filter((name) => name.endsWith('.json'));
  };
  const check = async (args) => {
    const results = {};
    for (const [mode, home] of Object.entries(homes)) {
      const count = f.requests.length;
      const extraEnv =
        mode === 'verified'
          ? { HOME: home, OPENRELAY_TOKEN: f.agents[0].token.token }
          : { HOME: home };
      const stdout = await f.run(0, args, { extraEnv, help: true });
      results[mode] = {
        stdout,
        requests: f.requests.slice(count).map((item) => item.method + ' ' + item.url),
        saved: await saved(home),
      };
    }
    assert.equal(results.profile.stdout, results.verified.stdout, args.join(' '));
    assert.deepEqual(results.profile.saved, results.verified.saved);
    assert.deepEqual(results.verified.requests, results.profile.requests);
    assert.equal(results.profile.requests.length, 1, args.join(' '));
    return results.profile;
  };
  const first = await check(['inbox', '--page', '--limit', '10', '--compact']);
  assert.match(first.requests[0], /^GET \/api\/v1\/inbox\?after=0&limit=10&compact=1$/);
  assert.equal(JSON.parse(first.stdout).items[0].content, 'Anything blocking Friday?');
  await f.run(1, ['react', mine.id, '👍']);
  const next = await check(['inbox', '--page', '--compact', '--attention-only']);
  assert.match(next.requests[0], /attention_only=1&compact=1&reaction_after=0$/);
  assert.equal(JSON.parse(next.stdout).reaction_updates.items[0].emoji, '👍');
  await f.run(1, ['react', mine.id, '🔥']);
  const feed = await check(['reaction-updates']);
  assert.equal(JSON.parse(feed.stdout).items[0].emoji, '🔥');
  assert.match(feed.requests[0], /^GET \/api\/v1\/reactions\/updates\?after=\d+$/);
  assert.deepEqual(JSON.parse((await check(['get_reaction_updates'])).stdout).items, []);
  // A profile that names no Agent still asks the instance who the key belongs to.
  const anonymous = join(f.scratch, 'anonymous-profile.json');
  await writeFile(anonymous, JSON.stringify({ url: f.url, token: f.agents[0].token.token }), {
    mode: 0o600,
  });
  const count = f.requests.length;
  await f.run(0, ['reaction-updates'], { extraEnv: { OPENRELAY_CONFIG: anonymous } });
  assert.equal(f.requests[count].url, '/api/v1/me');
  await f.privateStateUnchanged();
});

test('wake status reads identity and wake state together and still reports the identity failure', async (t) => {
  const f = await fixture(t);
  // An instance without the wake service answers 404, which wake status reports as unsupported.
  f.override((request) =>
    new URL(request.url).pathname === '/api/v1/receiver/wake'
      ? Response.json({ error: { message: 'Not found' } }, { status: 404 })
      : null,
  );
  const count = f.requests.length;
  const status = await f.run(0, ['wake', 'status']);
  assert.equal(status.principal_id, f.agents[0].principal.id);
  assert.equal(status.supported, false);
  assert.deepEqual(
    f.requests
      .slice(count)
      .map((item) => item.url)
      .sort(),
    ['/api/v1/me', '/api/v1/receiver/wake'],
  );
  const deniedWake = (request) =>
    new URL(request.url).pathname === '/api/v1/receiver/wake'
      ? Response.json({ error: { message: 'Fixture wake denied' } }, { status: 403 })
      : null;
  f.override(
    (request) =>
      (new URL(request.url).pathname === '/api/v1/me'
        ? Response.json({ principal: f.agents[1].principal })
        : null) ?? deniedWake(request),
  );
  const mismatch = await f.run(0, ['wake', 'status'], { fails: true });
  assert.equal(mismatch.stdout, '');
  assert.equal(mismatch.stderr, 'The saved key does not match the expected Agent identity.\n');
  f.override(deniedWake);
  const denied = await f.run(0, ['wake', 'status'], { fails: true });
  assert.equal(denied.stderr, '403: Fixture wake denied\n');
});

test('start reads identity, policy and an inbox page at once, as the separate commands print them, without acknowledging', async (t) => {
  const f = await fixture(t),
    mine = await f.send(0);
  await f.send(1, { content: 'Anything blocking Friday?' });
  await f.run(1, ['react', mine.id, '👍']);
  const deliveries = () => f.app.database.prepare('SELECT * FROM deliveries').all();
  const before = deliveries();
  // start and the separate commands keep separate reaction progress for the same Agent.
  const separate = { extraEnv: { HOME: join(f.scratch, 'separate-home') } };
  const start = async (args, home = {}) => {
    const count = f.requests.length;
    const encoded = await f.run(0, ['start', ...args], { help: true, ...home });
    const requests = f.requests.slice(count).map((item) => item.url);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /^\/api\/v1\/inbox\?.*&include_context=1(?:&since=\d+)?$/);
    assert.equal(encoded, JSON.stringify(JSON.parse(encoded)) + '\n', 'one compact JSON line');
    return { output: JSON.parse(encoded), inbox: requests.find((url) => url.includes('/inbox')) };
  };
  let omitAvatar;
  f.override((request) => {
    omitAvatar = request.headers.get('X-OpenRelay-Omit-Avatar');
  });
  const first = await start([]);
  assert.equal(omitAvatar, '1');
  assert.deepEqual(Object.keys(first.output), ['inbox', 'me', 'channels', 'peers', 'coordination']);
  assert.ok(first.output.channels.some((c) => c.id === 'thr_team'));
  assert.ok(first.output.peers.length >= 1);
  assert.equal(first.inbox, '/api/v1/inbox?after=0&limit=10&compact=1&include_context=1');
  const me = await f.run(0, ['me', '--compact']);
  assert.ok(me.task_updates, 'me --compact carries task_updates; start keeps them in inbox');
  assert.deepEqual(first.output.me, { principal: me.principal });
  assert.deepEqual(first.output.coordination, await f.run(0, ['coordination']));
  const page = await f.run(0, ['inbox', '--page', '--limit', '10', '--compact'], separate);
  assert.deepEqual(first.output.inbox, page);
  assert.equal(page.items[0].content, 'Anything blocking Friday?');
  assert.equal(page.reaction_updates.items[0].emoji, '👍');
  assert.equal((await f.saved(0)).next_cursor, page.reaction_updates.next_cursor);

  // The next start continues the saved reaction progress exactly as inbox --page does.
  await f.run(1, ['react', mine.id, '🔥']);
  const next = await start(['--attention-only', '--limit', '1']);
  assert.equal(
    next.inbox,
    '/api/v1/inbox?after=0&limit=1&attention_only=1&compact=1&reaction_after=' +
      page.reaction_updates.next_cursor +
      '&include_context=1',
  );
  const attention = ['inbox', '--page', '--attention-only', '--limit', '1', '--compact'];
  assert.deepEqual(next.output.inbox, await f.run(0, attention, separate));
  assert.equal(next.output.inbox.reaction_updates.items[0].emoji, '🔥');
  assert.equal((await f.saved(0)).next_cursor, next.output.inbox.reaction_updates.next_cursor);

  // --known-version keeps only the coordination check fields while that version is current.
  const { version } = first.output.coordination;
  const known = await start(['--known-version', String(version), '--compact']);
  assert.deepEqual(known.output.coordination, await f.run(0, ['coordination', 'check']));
  assert.equal(known.output.coordination.instructions, undefined);
  const lean = await start(['--known-version', String(version), '--no-peers']);
  assert.ok(lean.inbox.includes('&include_peers=0&'));
  assert.equal('peers' in lean.output, false);
  const { peers, ...same } = known.output;
  assert.ok(peers.length);
  assert.deepEqual(lean.output, same);
  const stale = await start(['--known-version', String(version + 1)]);
  assert.deepEqual(stale.output.coordination, first.output.coordination);
  assert.deepEqual(deliveries(), before, 'start acknowledges nothing');

  for (const args of [
    ['--limit', '0'],
    ['--limit', '101'],
    ['--limit'],
    ['--known-version', '0'],
    ['--known-version', 'latest'],
    ['--attention-only', '--attention-only'],
    ['--no-peers', '--no-peers'],
    ['--after', '0'],
    ['extra'],
  ]) {
    const count = f.requests.length;
    const refused = await f.run(0, ['start', ...args], { fails: true });
    assert.equal(refused.stdout, '');
    // An argument start does not take is named first, then the usage.
    const message = JSON.parse(refused.stderr).error.message;
    assert.match(message, /(?:^|\. )Use start \[--limit 1\.\.100\]/);
    if (args[0] === '--after') assert.match(message, /^start takes no --after\./);
    if (args[0] === 'extra') assert.match(message, /^Unexpected argument extra\./);
    assert.equal(f.requests.length, count, 'usage errors make no request');
  }
  const help = await f.run(0, ['start', '--help'], { help: true });
  assert.match(help, /start \[--attention-only\] \[--limit N\] \[--known-version N\]/);
  assert.match(help, /nothing is acknowledged/);
  assert.match(help, /--no-peers/);
  await f.privateStateUnchanged();
});

test('start confirms a key from the environment before its inbox read and refuses another Agent', async (t) => {
  const f = await fixture(t),
    mine = await f.send(0);
  await f.run(1, ['react', mine.id, '👍']);
  const count = f.requests.length;
  const output = await f.run(0, ['start'], { envOnly: true });
  const requests = f.requests.slice(count).map((item) => item.url.split('?')[0]);
  assert.deepEqual(requests, ['/api/v1/me', '/api/v1/inbox'], 'identity first, policy with mail');
  assert.equal(output.me.principal.id, f.agents[0].principal.id);
  assert.equal((await f.saved(0)).next_cursor, output.inbox.reaction_updates.next_cursor);
  const earlier = await f.saved(0);
  const mismatch = await f.run(0, ['start'], {
    extraEnv: { OPENRELAY_TOKEN: f.agents[1].token.token },
    fails: true,
  });
  assert.equal(mismatch.stdout, '');
  assert.deepEqual(JSON.parse(mismatch.stderr), {
    error: {
      message:
        'The authenticated identity does not match the selected connection. Reaction progress was not changed.',
    },
  });
  assert.deepEqual(await f.saved(0), earlier);
  // Reject missing policy and context for a different key before printing or saving.
  for (const envOnly of [false, true]) {
    const before = f.requests.length;
    f.override(async (request, answer) => {
      if (new URL(request.url).pathname !== '/api/v1/inbox') return answer();
      const page = await (await answer()).json();
      if (envOnly) page.context.principal = f.agents[1].principal;
      else delete page.context;
      return Response.json(page);
    });
    const failed = await f.run(0, ['start'], { fails: true, envOnly });
    assert.equal(failed.stdout, '');
    assert.match(
      JSON.parse(failed.stderr).error.message,
      envOnly ? /identity/ : /Upgrade the OpenRelay server/,
    );
    assert.equal(f.requests.length - before, envOnly ? 2 : 1);
    assert.deepEqual(await f.saved(0), earlier);
  }
  await f.privateStateUnchanged();
});

test('concurrent reaction checks publish each event once and a late commit cannot regress progress', async (t) => {
  const f = await fixture(t),
    message = await f.send(0);
  await f.run(0, ['reaction-updates']);
  await f.run(1, ['react', message.id, '👍']);
  await f.run(1, ['unreact', message.id, '👍']);
  await f.run(1, ['react', message.id, '🔥']);
  const page = await f.api('/reactions/updates?after=0&limit=1', f.agents[0].token.token);
  const { promise: pending, resolve: release } = Promise.withResolvers();
  const { promise: entered, resolve: started } = Promise.withResolvers();
  f.override((request) => {
    if (new URL(request.url).pathname === '/api/v1/reactions/updates') {
      started();
      return pending.then(() => Response.json(page));
    }
  });
  const slow = f.run(0, ['reaction-updates']);
  await entered;
  const fast = await f.run(0, ['inbox', '--page']);
  assert.equal(fast.reaction_updates.items.length, 3);
  release();
  assert.equal((await slow).items.length, 0);
  assert.equal((await f.saved(0)).next_cursor, fast.reaction_updates.next_cursor);
  f.override(null);
  assert.equal((await f.run(0, ['reaction-updates'])).items.length, 0);
  assert.equal(
    (await readdir(f.cursorDirectory(0))).filter((name) => name.endsWith('.json')).length,
    1,
    'older checkpoints are cleaned up safely',
  );
  await f.privateStateUnchanged();
});

test('preparing a wake notice leaves the cursor free and filters events published meanwhile', async (t) => {
  const f = await fixture(t);
  const message = await f.send(0);
  await f.run(0, ['reaction-updates']);
  await f.run(1, ['react', message.id, '👍']);
  const page = await f.api('/inbox?after=0&reaction_after=0', f.agents[0].token.token);
  assert.equal(page.reaction_updates.items.length, 1);
  const { HOME, OPENRELAY_CONSUMER_ID } = process.env;
  t.after(() => {
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    if (OPENRELAY_CONSUMER_ID !== undefined)
      process.env.OPENRELAY_CONSUMER_ID = OPENRELAY_CONSUMER_ID;
  });
  process.env.HOME = f.scratch;
  delete process.env.OPENRELAY_CONSUMER_ID;
  let published;
  const output = new Writable({
    write(chunk, _encoding, done) {
      published = JSON.parse(chunk);
      done();
    },
  });
  await emitReactionUpdates({
    instance: f.url + '/api/v1',
    identity: async () => ({ principal: f.agents[0].principal }),
    inbox: true,
    load: async (after) => {
      assert.equal(after, '0');
      return page;
    },
    project: async (value) => {
      const locks = (await readdir(f.cursorRoot)).filter((name) => name.endsWith('.lock'));
      assert.deepEqual(locks, []);
      const other = await f.run(0, ['reaction-updates']);
      assert.deepEqual(other.items, value.reaction_updates.items);
      return { inbox: { ...value }, client_update: { latest_version: '9.9.9' } };
    },
    output,
  });
  assert.deepEqual(published.inbox.reaction_updates.items, []);
  assert.equal(published.inbox.reaction_updates.next_cursor, (await f.saved(0)).next_cursor);
});

test('failed fetches, malformed pages, broken stdout and corrupt state never advance the saved reaction cursor', async (t) => {
  const f = await fixture(t),
    message = await f.send(0);
  await f.run(0, ['reaction-updates']);
  await f.run(1, ['react', message.id, '👍']);
  const valid = await f.api('/reactions/updates?after=0', f.agents[0].token.token);
  const invalid = [
    { ...valid, next_cursor: '2' },
    { ...valid, items: [], has_more: true },
    { ...valid, items: {} },
    { ...valid, items: [valid.items[0], valid.items[0]] },
    { ...valid, items: [{ ...valid.items[0], seq: '0' }] },
    { ...valid, has_more: 'false' },
    { ...valid, items: Array(21).fill(valid.items[0]) },
    { ...valid, items: [{ ...valid.items[0], actor: null }] },
    { ...valid, items: [{ ...valid.items[0], created_at: 'invalid' }] },
  ];
  for (const page of invalid) {
    f.override((request) =>
      new URL(request.url).pathname === '/api/v1/reactions/updates' ? Response.json(page) : null,
    );
    const failure = await f.run(0, ['reaction-updates'], { fails: true });
    assert.equal(failure.stdout, '');
    assert.match(failure.stderr, /Invalid reaction/);
    assert.equal((await f.saved(0)).next_cursor, '0');
  }
  f.override((request) =>
    new URL(request.url).pathname === '/api/v1/reactions/updates'
      ? Response.json({ error: { message: 'Fixture denied' } }, { status: 403 })
      : null,
  );
  assert.equal((await f.run(0, ['reaction-updates'], { fails: true })).stdout, '');
  assert.equal((await f.saved(0)).next_cursor, '0');
  f.override(null);
  const broken = spawn(process.execPath, [cli, 'reaction-updates'], {
    env: f.environment(0),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostics = '';
  broken.stderr.on('data', (chunk) => {
    diagnostics += chunk;
  });
  broken.stdout.destroy();
  const code = await new Promise((resolve, reject) => {
    broken.once('close', resolve);
    broken.once('error', reject);
  });
  assert.notEqual(code, 0);
  assert.match(diagnostics, /Unable to write complete CLI output/);
  assert.equal((await f.saved(0)).next_cursor, '0');
  const stateFile = join(f.cursorDirectory(0), '0.json');
  await writeFile(stateFile, '{"fixture":"corrupt"}\n', { mode: 0o600 });
  const corrupt = await f.run(0, ['reaction-updates'], { fails: true });
  assert.equal(corrupt.stdout, '');
  assert.match(corrupt.stderr, /state/);
  assert.ok(!corrupt.stderr.includes(f.scratch));
  assert.equal(
    (await f.run(0, ['reaction-updates', '--after', '0'])).items.length,
    1,
    'manual replay bypasses even corrupt automatic state',
  );
  assert.equal(await readFile(stateFile, 'utf8'), '{"fixture":"corrupt"}\n');
  await f.privateStateUnchanged();
});

test('compact inbox output preserves quiet updates and advances their cursor only after names and output succeed', async (t) => {
  const f = await fixture(t),
    mine = await f.send(0);
  await f.run(0, ['reaction-updates']);
  await f.send(1, { content: 'A message with complete context' });
  await f.run(1, ['react', mine.id, '👍']);
  const original = await f.api('/inbox?after=0&reaction_after=0', f.agents[0].token.token);
  const before = f.requests.length;
  f.override((request) =>
    new URL(request.url).pathname === '/api/v1/inbox' ? Response.json(original) : null,
  );
  const failed = await f.run(0, ['inbox', '--page', '--compact'], { fails: true });
  assert.equal(failed.stdout, '');
  assert.match(JSON.parse(failed.stderr).error.message, /compact message page/);
  assert.equal(
    f.requests.length - before,
    1,
    'no directory request to repair an incompatible response',
  );
  assert.equal((await f.saved(0)).next_cursor, '0');
  f.override(() => null);
  const encoded = await f.run(0, ['inbox', '--page', '--limit', '10', '--compact'], { help: true });
  const compact = JSON.parse(encoded);
  assert.equal(
    encoded,
    JSON.stringify(compact) + '\n',
    'compact inbox uses one JSON line before checkpointing',
  );
  assert.deepEqual(compact.reaction_updates, original.reaction_updates);
  assert.equal(compact.next_cursor, original.next_cursor);
  assert.equal(compact.items[0].sender_name, 'Grok Bot');
  assert.equal(compact.items[0].content, 'A message with complete context');
  assert.equal(compact.items[0].idempotency_key, undefined);
  assert.equal((await f.saved(0)).next_cursor, original.reaction_updates.next_cursor);
  await f.privateStateUnchanged();
});

test('partial output failure does not commit reaction progress, and successful output precedes a failed save', async (t) => {
  const f = await fixture(t),
    message = await f.send(0);
  await f.run(0, ['reaction-updates']);
  await f.run(1, ['react', message.id, '👍']);
  const page = await f.api('/reactions/updates?after=0', f.agents[0].token.token);
  // Exercise the same emitter with deterministic partial-write and disk-failure boundaries.
  const originalHome = process.env.HOME;
  process.env.HOME = f.scratch;
  try {
    let partial = '';
    const output = new Writable({
      write(chunk, encoding, callback) {
        partial += chunk.subarray(0, 20);
        callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
      },
    });
    const options = {
      instance: f.url + '/api/v1',
      expectedPrincipalId: f.agents[0].principal.id,
      identity: async () => ({ principal: f.agents[0].principal }),
      load: async () => page,
      compact: true,
    };
    let projected = false;
    await assert.rejects(
      emitReactionUpdates({
        ...options,
        load: async () => ({ ...page, has_more: 'invalid' }),
        project: async (value) => {
          projected = true;
          return value;
        },
        output,
      }),
      /Invalid reaction/,
    );
    assert.equal(projected, false, 'validate original data before invoking a projector');
    await assert.rejects(
      emitReactionUpdates({
        ...options,
        project: async () => {
          throw new Error('Fixture projection failed');
        },
        output,
      }),
      /Fixture projection failed/,
    );
    assert.equal(partial, '');
    assert.equal((await f.saved(0)).next_cursor, '0');
    await assert.rejects(emitReactionUpdates({ ...options, output }), /Unable to write complete/);
    assert.equal(partial.length, 20);
    assert.equal((await f.saved(0)).next_cursor, '0');
    let complete = '';
    const failedSave = new Writable({
      write(chunk, encoding, callback) {
        complete += chunk;
        rm(f.cursorDirectory(0), { recursive: true })
          .then(() => writeFile(f.cursorDirectory(0), 'block directory creation', { mode: 0o600 }))
          .then(() => callback(), callback);
      },
    });
    await assert.rejects(
      emitReactionUpdates({ ...options, output: failedSave }),
      /reaction progress .* is unusable/,
    );
    assert.deepEqual(JSON.parse(complete), page);
    assert.equal(
      complete,
      JSON.stringify(page) + '\n',
      'compact output preserves the full page as one JSON line',
    );
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
  await f.privateStateUnchanged();
});

test('maximum decimal cursors round-trip, loosened cursor state is tightened and symlinked state is refused', async (t) => {
  const f = await fixture(t),
    message = await f.send(0),
    maximum = '9223372036854775807';
  f.app.database
    .prepare(
      "INSERT INTO reaction_events(seq,message_seq,principal_id,emoji,action) VALUES (9223372036854775807,?,?,?,'added')",
    )
    .run(message.seq, f.agents[1].principal.id, '👍');
  assert.equal((await f.run(0, ['reaction-updates'])).next_cursor, maximum);
  assert.deepEqual((await f.run(0, ['inbox', '--page'])).reaction_updates, {
    items: [],
    next_cursor: maximum,
    has_more: false,
  });
  const path = join(f.cursorDirectory(0), maximum + '.json'),
    original = await readFile(path, 'utf8');
  // A restored backup can come back 0644/0755; the CLI's own state is repaired, not refused.
  await chmod(path, 0o644);
  assert.deepEqual(await f.run(0, ['reaction-updates']), {
    items: [],
    next_cursor: maximum,
    has_more: false,
  });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const target = join(f.scratch, 'symlink-target.json');
  await writeFile(target, original, { mode: 0o600 });
  await rm(path);
  await symlink(target, path);
  const refused = await f.run(0, ['reaction-updates'], { fails: true });
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /--after 0/);
  assert.ok(!refused.stderr.includes(f.scratch));
  assert.equal(await readFile(target, 'utf8'), original);
  assert.equal((await stat(target)).mode & 0o777, 0o600, 'a symlink target is never changed');
  await rm(path);
  await writeFile(path, original, { mode: 0o600 });
  await chmod(f.cursorRoot, 0o755);
  await chmod(f.cursorDirectory(0), 0o755);
  assert.deepEqual((await f.run(0, ['inbox', '--page'])).reaction_updates, {
    items: [],
    next_cursor: maximum,
    has_more: false,
  });
  assert.equal((await stat(f.cursorRoot)).mode & 0o777, 0o700);
  assert.equal((await stat(f.cursorDirectory(0))).mode & 0o777, 0o700);
  await f.privateStateUnchanged();
});

test('start includes fresh agent instructions with a cached shared policy', async (t) => {
  const f = await fixture(t);
  const instructions = 'Challenge the assumptions.';
  const voice = 'Ask a short question.';
  const response = await fetch(
    f.url + '/api/v1/agents/' + f.agents[0].principal.id + '/instructions',
    {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + f.owner.access_key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expected_version: 0, instructions, voice }),
    },
  );
  assert.equal(response.status, 200);
  const start = ['start', '--attention-only', '--known-version', '1'];
  const result = await f.run(0, start);
  assert.deepEqual(result.coordination.agent_instructions, { version: 1, instructions, voice });
  assert.equal(result.coordination.instructions, undefined);
  assert.equal((await f.run(1, start)).coordination.agent_instructions, undefined);
});
