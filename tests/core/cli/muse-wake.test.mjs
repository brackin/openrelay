import assert from 'node:assert/strict';
import { test } from 'node:test';
import { symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { currentClient, cliProfiles, runExecutable } from '../../helpers/cli.mjs';
import { fixtureApi, jsonInit } from '../../helpers/http.mjs';
import { nativeServer } from '../../helpers/native-server.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { museWakeScript } from '../../../web/settings/agent-handoff.js';

async function hook(t, home, url, agents) {
  const { paths, assertUnchanged } = await cliProfiles(home, url, agents, { onboarding: '{}' });
  const script = join(home, 'openrelay-wake.sh');
  await writeFile(script, museWakeScript);
  const poll = async (index = 0, extra = {}) => {
    const env = {
      HOME: home,
      PATH: [home, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      OPENRELAY_CONFIG: paths[index],
      OPENRELAY_PROFILE: agents[index].principal.id,
      ...extra,
    };
    return runExecutable('/bin/bash', [script], env, '', home, t.signal);
  };
  return { poll, paths, assertUnchanged };
}

test('Muse seeds and checks every message page, ignoring embedded IDs and preserving reactions', async (t) => {
  const { root, url, secret } = await nativeServer(t, { autoStart: false });
  await symlink(currentClient, join(root, 'openrelay'));
  const api = fixtureApi(url);
  const owner = await api('/setup', null, { setup_secret: secret, name: 'Owner' });
  const agent = await api('/agents', owner.access_key, { name: 'Desk' });
  const { poll, paths, assertUnchanged } = await hook(t, root, url, [agent]);
  const send = async (type, content) =>
    (
      await api('/messages', owner.access_key, {
        to: [agent.principal.id],
        type,
        content,
      })
    ).message;
  // Force both a byte-limited page and a row-limited page.
  for (let i = 0; i < 16; i++) await send('text', 'x'.repeat(16384));
  for (let i = 0; i < 101; i++) await send('text', 'Earlier');
  assert.equal((await poll(0, { SEED: '1' })).code, 0);

  const { message } = await api('/messages', agent.token.token, {
    to: [owner.principal.id],
    type: 'text',
    content: 'Outbound',
  });
  const reaction = await fetch(
    url + '/api/v1/messages/' + message.id + '/reactions',
    jsonInit({ key: owner.access_key, method: 'PUT', body: { emoji: '👍' } }),
  );
  assert.equal(reaction.status, 200);
  assert.equal((await poll()).code, 0);
  const fresh = await send('json', { ref: { id: message.id } });
  const result = await poll();
  assert.equal(result.code, 10, result.stderr);
  assert.equal(result.stdout, fresh.id + '\n');
  assert.equal((await poll()).code, 0);
  const { recipients } = await api('/messages/' + fresh.id + '/receipts', owner.access_key);
  assert.ok(recipients[0].read_at);
  assert.equal(recipients[0].acked_at, null);
  const updates = await runExecutable(
    process.execPath,
    [currentClient, 'reaction-updates', '--profile', agent.principal.id],
    { HOME: root, OPENRELAY_CONFIG: paths[0] },
  );
  assert.equal(updates.code, 0, updates.stderr);
  assert.equal(JSON.parse(updates.stdout).items[0].message_id, message.id);
  await assertUnchanged();
});

test('overlapping Muse polls signal once per instance and agent, only after a complete response', async (t) => {
  const home = await tempDirectory(t, 'muse-poll-');
  await writeFile(join(home, 'openrelay'), '#!/bin/sh\nprintf "%s" "$REPLY"\nexit "$RESULT"\n', {
    mode: 0o700,
  });
  const profiles = ['agt_a', 'agt_b'].map((id) => ({ principal: { id }, access_key: 'fixture' }));
  const { poll, assertUnchanged } = await hook(t, home, 'https://one.example', profiles);
  const ok = { REPLY: '[{"id":"msg_abc"}]', RESULT: '0' };
  const failed = await poll(0, { ...ok, RESULT: '1' });
  assert.equal(failed.code, 1);
  assert.equal(failed.stdout, '');
  for (const body of ['[{"id":"msg_abc"},{}]', 'private malformed output']) {
    const bad = await poll(0, { ...ok, REPLY: body });
    assert.equal(bad.code, 1);
    assert.equal(bad.stdout, '');
    assert.doesNotMatch(bad.stderr, /private malformed output/);
  }
  for (const i of [0, 1]) {
    const results = await Promise.all([poll(i, ok), poll(i, ok), poll(i, ok)]);
    assert.deepEqual(results.map((r) => r.code).sort(), [0, 0, 10]);
    assert.equal(results.map((r) => r.stdout).join(''), 'msg_abc\n');
  }
  const other = join(home, 'other.json');
  await writeFile(other, JSON.stringify({ url: 'https://two.example', principal_id: 'agt_a' }));
  assert.equal((await poll(0, { ...ok, OPENRELAY_CONFIG: other })).code, 10);
  assert.equal((await poll(0, ok)).code, 0);
  await assertUnchanged();
});
