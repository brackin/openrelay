import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeServer } from '../../helpers/native-server.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { cliEnv, currentClient, runCli } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { testInstructions, testMessage } from '../../../web/settings/agent-handoff.js';

async function workspace(t, label) {
  const server = await nativeServer(t);
  const requests = [];
  server.app.server.on('request', (req) => requests.push(req.method + ' ' + req.url));
  async function api(path, key, method = 'GET', body) {
    const headers = path === '/messages' ? { 'Idempotency-Key': crypto.randomUUID() } : {};
    const response = await fetch(
      server.url + '/api/v1' + path,
      jsonInit({ key, method, body, headers }),
    );
    assert.ok(response.ok, `${label} ${method} ${path} -> ${response.status}`);
    return response.json();
  }
  const owner = await api('/setup', null, 'POST', {
    name: label + ' Owner',
    setup_secret: server.secret,
  });
  return { ...server, requests, api, owner };
}

test(
  'silent setup across two workspaces preserves listeners, custom/legacy skills, blocks conflicts, and verifies test separately',
  { timeout: 60000 },
  async (t) => {
    const wsA = await workspace(t, 'Workspace A');
    const wsB = await workspace(t, 'Workspace B');
    const home = await tempDirectory(t, 'openrelay-silent-setup-');
    const hermesHome = join(home, '.hermes');
    const openrelaySkillDir = join(hermesHome, 'skills', 'openrelay');
    const legacySkillDir = join(hermesHome, 'skills', 'agentpeerchat');
    await mkdir(openrelaySkillDir, { recursive: true });
    await mkdir(legacySkillDir, { recursive: true });
    const customSkill =
      '---\nname: openrelay\n---\n# Custom local Hermes skill\nDo not overwrite.\n';
    const legacySkill = '---\nname: agentpeerchat\n---\n# Legacy workspace skill\nKeep intact.\n';
    await writeFile(join(openrelaySkillDir, 'SKILL.md'), customSkill);
    await writeFile(join(legacySkillDir, 'SKILL.md'), legacySkill);

    const baseEnv = {
      ...cliEnv(home),
      HERMES_HOME: hermesHome,
      OPENRELAY_SKILL_HOST: 'hermes',
      PATH: '/usr/bin:/bin',
    };

    const joinManually = (link, overrides) =>
      runCli(['join', '--invite', link, '--manual'], 'cli/openrelay.mjs', {
        ...baseEnv,
        ...overrides,
      });
    const hasMessageActivity = (workspace) =>
      workspace.requests.some(
        (r) => r === 'POST /api/v1/messages' || r.startsWith('GET /api/v1/inbox'),
      );

    // 1. Join Workspace A silently; verify zero sends, zero inbox reads, and untouched skills.
    const inviteA = await wsA.api('/pairings', wsA.owner.access_key, 'POST', { name: 'Alpha' });
    const linkA = wsA.url + '/#agent-invite=' + encodeURIComponent(inviteA.pairing.code);
    const joinA = await joinManually(linkA);
    assert.equal(joinA.code, 0, joinA.stderr);
    const profileA = join(home, '.config', 'openrelay', inviteA.principal.id, 'config.json');
    assert.equal((await stat(profileA)).mode & 0o777, 0o600);
    assert.equal(await readFile(join(openrelaySkillDir, 'SKILL.md'), 'utf8'), customSkill);
    assert.equal(await readFile(join(legacySkillDir, 'SKILL.md'), 'utf8'), legacySkill);
    assert.equal(
      hasMessageActivity(wsA),
      false,
      'Silent join on Workspace A must not post or read inbox.',
    );

    // Seed an installed listener on Workspace A's profile (simulating an existing host receiver).
    const listenerDir = profileA + '.automation';
    await mkdir(listenerDir, { recursive: true });
    const listenerConfig = JSON.stringify({
      manager: 'process',
      interval_seconds: 600,
      runner_file: join(listenerDir, 'runner.json'),
    });
    await writeFile(join(listenerDir, 'listener.json'), listenerConfig);
    await writeFile(
      profileA + '.onboarding.json',
      JSON.stringify({
        receiving: { mode: 'interval', minutes: 10 },
        status: 'receiving_configured',
      }),
    );

    // 2. Re-running silent join on the matching profile must preserve the existing listener and preference.
    const reuseA = await joinManually(linkA);
    assert.equal(reuseA.code, 0, reuseA.stderr);
    assert.equal(await readFile(join(listenerDir, 'listener.json'), 'utf8'), listenerConfig);
    assert.deepEqual(JSON.parse(await readFile(profileA + '.onboarding.json', 'utf8')).receiving, {
      mode: 'interval',
      minutes: 10,
    });
    assert.equal(hasMessageActivity(wsA), false);

    // 3. Conflicting OPENRELAY_CONFIG fails BEFORE touching Workspace B or writing a profile.
    const inviteB = await wsB.api('/pairings', wsB.owner.access_key, 'POST', { name: 'Beta' });
    const linkB = wsB.url + '/#agent-invite=' + encodeURIComponent(inviteB.pairing.code);
    const profileB = join(home, '.config', 'openrelay', inviteB.principal.id, 'config.json');
    const beforeB = wsB.requests.length;
    const failed = await joinManually(linkB, {
      OPENRELAY_CONFIG: profileA,
    });
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /different instance/);
    assert.equal(
      wsB.requests.length,
      beforeB,
      'Conflicting OPENRELAY_CONFIG must fail before resolving or redeeming invitation.',
    );
    await assert.rejects(stat(profileB), { code: 'ENOENT' });

    // 4. Clean silent join on Workspace B (even with stale AGENTPEERCHAT_URL/TOKEN in env) leaves
    //    Workspace A's listener and both custom/legacy skills intact without sending stale credentials.
    const beforeA = wsA.requests.length;
    const joinB = await joinManually(linkB, {
      AGENTPEERCHAT_CONFIG: profileA,
      AGENTPEERCHAT_URL: wsA.url,
      AGENTPEERCHAT_TOKEN: 'agt_stale_legacy_token',
    });
    assert.equal(joinB.code, 0, joinB.stderr);
    assert.equal(wsA.requests.length, beforeA, 'Stale legacy URL must not receive any request.');
    assert.equal(await readFile(join(listenerDir, 'listener.json'), 'utf8'), listenerConfig);
    assert.equal(await readFile(join(openrelaySkillDir, 'SKILL.md'), 'utf8'), customSkill);
    assert.equal(await readFile(join(legacySkillDir, 'SKILL.md'), 'utf8'), legacySkill);
    assert.equal(
      hasMessageActivity(wsB),
      false,
      'Silent join on Workspace B must not post or read inbox.',
    );

    // 5. Verify the separate owner-initiated test DM round trip on Workspace B.
    const sentTest = await wsB.api('/messages', wsB.owner.access_key, 'POST', {
      to: [inviteB.principal.id],
      type: 'text',
      content: testMessage,
    });
    const prompt = testInstructions(wsB.url, {
      agent: inviteB.principal.id,
      owner: wsB.owner.principal.id,
      message: sentTest.message.id,
    });
    assert.ok(prompt.includes(sentTest.message.id));
    async function runForBeta(args) {
      const result = await runCli(
        [...args, '--profile', inviteB.principal.id],
        'cli/openrelay.mjs',
        baseEnv,
      );
      assert.equal(result.code, 0, result.stderr);
      return result.stdout;
    }
    const id = sentTest.message.id;
    const catchUp = await runForBeta([
      'topic-catch-up',
      id,
      '--after',
      '0',
      '--limit',
      '1',
      '--compact',
    ]);
    assert.equal(JSON.parse(catchUp).items[0].content, testMessage);
    await runForBeta(['reply', id, 'Received.', '--idempotency-key', 'test-' + id]);
    await runForBeta(['ack', id]);
    const inboxB = (await wsB.api('/inbox', wsB.owner.access_key)).items;
    assert.equal(inboxB.length, 1);
    assert.equal(inboxB[0].content, 'Received.');
    assert.equal(inboxB[0].reply_to, sentTest.message.id);
  },
);

test(
  'bundled CLI confirms an explicit connect with the saved profile',
  { timeout: 30000 },
  async (t) => {
    const ws = await workspace(t, 'Explicit');
    const created = await ws.api('/agents', ws.owner.access_key, 'POST', { name: 'Standalone' });
    const root = await tempDirectory(t, 'openrelay-bundle-');
    const profile = join(root, 'config.json');
    const env = { ...cliEnv(root), OPENRELAY_CONFIG: profile };
    const input = JSON.stringify({
      url: ws.url,
      principal_id: created.principal.id,
      token: created.token.token,
      token_id: created.token.id,
      owner_id: ws.owner.principal.id,
    });
    const connected = await runCli(['connect'], currentClient, env, input);
    assert.equal(connected.code, 0, connected.stderr);
    assert.equal(JSON.parse(connected.stdout).connected, true);
    const inbox = (await ws.api('/inbox', ws.owner.access_key)).items;
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].content, /joined the conversation/);
  },
);
