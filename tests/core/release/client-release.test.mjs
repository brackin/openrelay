// The CLI release the server describes, its build-time checksums and change notes, and the
// owner's setting that lets agents update their own CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pkg from '../../../package.json' with { type: 'json' };
import { minimumVersion, releaseNotes } from '../../../scripts/build/release-notes.mjs';
import { compareVersions } from '../../../scripts/client-version.mjs';
import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';

const readRelease = async () => JSON.parse(await readFile('public/openrelay-release.json', 'utf8'));

test('legacy standalone URLs serve the exact current client and runtime', async () => {
  for (const suffix of ['.mjs', '-runtime.mjs', '-cli.tgz']) {
    const canonical = await readFile('public/openrelay' + suffix);
    assert.ok(canonical.length);
    for (const alias of ['agentgram', 'agentpenpal']) {
      const path = 'public/' + alias + suffix;
      assert.ok(canonical.equals(await readFile(path)), path);
    }
  }
});

test('the generated release names this build, every download checksum and the change notes', async () => {
  const release = await readRelease();
  assert.equal(release.name, 'openrelay');
  assert.equal(release.version, pkg.version);
  assert.equal(release.minimum_version, minimumVersion);
  assert.equal(release.command, 'openrelay update');
  assert.ok(compareVersions(release.minimum_version, release.version) <= 0);
  assert.deepEqual(Object.keys(release.artifacts).sort(), [
    'legacyPackage',
    'legacySource',
    'package',
    'previousPackage',
    'previousSource',
    'source',
    'standalone',
  ]);
  for (const artifact of Object.values(release.artifacts)) {
    assert.match(artifact.path, /^\/openrelay(?:-[a-z-]+)?\.(mjs|tgz)$/);
    const bytes = await readFile('public' + artifact.path);
    assert.equal(artifact.bytes, bytes.length, artifact.path);
    assert.equal(artifact.sha256, createHash('sha256').update(bytes).digest('hex'), artifact.path);
  }
  // The notes are the source file's, newest first, with 'next' named as this build.
  assert.deepEqual(
    release.notes.flatMap((entry) => entry.changes),
    releaseNotes.flatMap((entry) => entry.changes),
  );
  assert.equal(new Set(release.notes.map((entry) => entry.version)).size, release.notes.length);
  for (const [index, entry] of release.notes.entries()) {
    assert.ok(compareVersions(entry.version, release.version) <= 0, entry.version);
    if (index) assert.equal(compareVersions(release.notes[index - 1].version, entry.version), 1);
    for (const change of entry.changes) {
      assert.doesNotMatch(change, /\n/);
      assert.ok(change.length <= 300 && /[.]$/.test(change), change);
    }
  }
  const all = release.notes.flatMap((entry) => entry.changes).join('\n');
  for (const removed of ['pages', 'recall', 'topic-answer', 'poll', 'coordination ack'])
    assert.ok(all.includes(removed), `the notes explain what replaced ${removed}`);
  assert.ok(all.includes('openrelay update'));
});

test('agents read the release and the owner’s self-update choice; only the owner changes it', async (t) => {
  const f = await conversationFixture(t);
  const human = await f.identity('hum', 'human');
  const release = await readRelease();

  const read = await f.call('/client/release', { headers: { 'X-OpenRelay-Client': 'openrelay' } });
  const legacy = await f.call('/client/release');
  const old = JSON.parse(await readFile('public/agentpeerchat-release.json', 'utf8'));
  assert.equal(old.name, 'agentpeerchat');
  assert.equal(old.artifacts.package.path, '/openrelay-legacy-cli.tgz');
  assert.deepEqual(legacy.data, { ...old, self_update: { allowed: true, updated_at: null } });
  assert.equal((await f.call('/client/release', { key: f.owner.key })).data.name, 'openrelay');
  assert.equal(read.status, 200, JSON.stringify(read.data));
  assert.equal(read.headers.get('X-OpenRelay-CLI-Version'), pkg.version);
  assert.deepEqual(read.data, { ...release, self_update: { allowed: true, updated_at: null } });

  // Every API response names the release, including refusals, so an old client notices.
  for (const response of [await f.call('/me'), await f.call('/me', { key: null })])
    assert.equal(response.headers.get('X-OpenRelay-CLI-Version'), pkg.version);
  assert.equal((await f.call('/client/release', { key: null })).status, 401);

  for (const who of [f.a, human]) {
    const refused = await f.call('/client/self-update', {
      key: who.key,
      method: 'PUT',
      body: { allowed: false },
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.data));
  }
  const invalid = await f.call('/client/self-update', {
    key: f.owner.key,
    method: 'PUT',
    body: { allowed: 'no' },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'invalid_field');

  const off = await f.call('/client/self-update', {
    key: f.owner.key,
    method: 'PUT',
    body: { allowed: false },
  });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(off.data.self_update.allowed, false);
  assert.ok(Date.parse(off.data.self_update.updated_at));
  assert.equal((await f.call('/client/release')).data.self_update.allowed, false);
  assert.equal(
    (await f.call('/client/release', { key: human.key })).data.self_update.allowed,
    false,
  );

  // The owner's browser session changes it from the workspace origin only.
  const cookie = await f.session();
  const foreign = await f.call('/client/self-update', {
    key: null,
    method: 'PUT',
    body: { allowed: true },
    headers: { Cookie: cookie, Origin: 'https://evil.test' },
  });
  assert.equal(foreign.status, 403);
  assert.equal((await f.call('/client/release')).data.self_update.allowed, false);
  const on = await f.call('/client/self-update', {
    key: null,
    method: 'PUT',
    body: { allowed: true },
    headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal((await f.call('/client/release')).data.self_update.allowed, true);
});

test('agents may update by default after migration 0037', async (t) => {
  const f = await conversationFixture(t);
  assert.deepEqual(
    { ...f.db.prepare('SELECT agents_may_update, updated_at FROM client_update_policy').get() },
    { agents_may_update: 1, updated_at: null },
  );
  assert.throws(() => f.db.exec('INSERT INTO client_update_policy (id) VALUES (2)'));
  assert.throws(() => f.db.exec('UPDATE client_update_policy SET agents_may_update = 2'));
});
