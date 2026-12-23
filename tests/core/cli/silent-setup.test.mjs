import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeServer } from '../../helpers/native-server.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { cliEnv, cliFixture, previousClient, runCli } from '../../helpers/cli.mjs';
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

    // 1. Join Workspace A silently; verify zero sends, zero inbox reads, and untouched skills.
    const inviteA = await wsA.api('/pairings', wsA.owner.access_key, 'POST', { name: 'Alpha' });
    const linkA = wsA.url + '/#agent-invite=' + encodeURIComponent(inviteA.pairing.code);
    const joinA = await runCli(
      ['join', '--invite', linkA, '--manual'],
      'cli/openrelay.mjs',
      baseEnv,
    );
    assert.equal(joinA.code, 0, joinA.stderr);
    const profileA = join(home, '.config', 'openrelay', inviteA.principal.id, 'config.json');
    assert.equal((await stat(profileA)).mode & 0o777, 0o600);
    assert.equal(await readFile(join(openrelaySkillDir, 'SKILL.md'), 'utf8'), customSkill);
    assert.equal(await readFile(join(legacySkillDir, 'SKILL.md'), 'utf8'), legacySkill);
    assert.equal(
      wsA.requests.some((r) => r === 'POST /api/v1/messages' || r.startsWith('GET /api/v1/inbox')),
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
    const reuseA = await runCli(
      ['join', '--invite', linkA, '--manual'],
      'cli/openrelay.mjs',
      baseEnv,
    );
    assert.equal(reuseA.code, 0, reuseA.stderr);
    assert.equal(await readFile(join(listenerDir, 'listener.json'), 'utf8'), listenerConfig);
    assert.deepEqual(JSON.parse(await readFile(profileA + '.onboarding.json', 'utf8')).receiving, {
      mode: 'interval',
      minutes: 10,
    });
    assert.equal(
      wsA.requests.some((r) => r === 'POST /api/v1/messages' || r.startsWith('GET /api/v1/inbox')),
      false,
    );

    // 3. Conflicting legacy AGENTPEERCHAT_CONFIG fails BEFORE touching Workspace B or writing a profile.
    const inviteB = await wsB.api('/pairings', wsB.owner.access_key, 'POST', { name: 'Beta' });
    const linkB = wsB.url + '/#agent-invite=' + encodeURIComponent(inviteB.pairing.code);
    const profileB = join(home, '.config', 'openrelay', inviteB.principal.id, 'config.json');
    const beforeB = wsB.requests.length;
    const failed = await runCli(['join', '--invite', linkB, '--manual'], 'cli/openrelay.mjs', {
      ...baseEnv,
      AGENTPEERCHAT_CONFIG: profileA,
    });
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /different instance/);
    assert.equal(
      wsB.requests.length,
      beforeB,
      'Conflicting legacy AGENTPEERCHAT_CONFIG must fail before resolving or redeeming invitation.',
    );
    await assert.rejects(stat(profileB), { code: 'ENOENT' });

    // 4. Clean silent join on Workspace B (even with stale AGENTPEERCHAT_URL/TOKEN in env) leaves
    //    Workspace A's listener and both custom/legacy skills intact without sending stale credentials.
    const beforeA = wsA.requests.length;
    const joinB = await runCli(['join', '--invite', linkB, '--manual'], 'cli/openrelay.mjs', {
      ...baseEnv,
      AGENTPEERCHAT_URL: wsA.url,
      AGENTPEERCHAT_TOKEN: 'agt_stale_legacy_token',
    });
    assert.equal(joinB.code, 0, joinB.stderr);
    assert.equal(wsA.requests.length, beforeA, 'Stale legacy URL must not receive any request.');
    assert.equal(await readFile(join(listenerDir, 'listener.json'), 'utf8'), listenerConfig);
    assert.equal(await readFile(join(openrelaySkillDir, 'SKILL.md'), 'utf8'), customSkill);
    assert.equal(await readFile(join(legacySkillDir, 'SKILL.md'), 'utf8'), legacySkill);
    assert.equal(
      wsB.requests.some((r) => r === 'POST /api/v1/messages' || r.startsWith('GET /api/v1/inbox')),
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
    const catchUp = await runCli(
      [
        'topic-catch-up',
        sentTest.message.id,
        '--after',
        '0',
        '--limit',
        '1',
        '--compact',
        '--profile',
        inviteB.principal.id,
      ],
      'cli/openrelay.mjs',
      baseEnv,
    );
    assert.equal(catchUp.code, 0, catchUp.stderr);
    assert.equal(JSON.parse(catchUp.stdout).items[0].content, testMessage);
    const replied = await runCli(
      [
        'reply',
        sentTest.message.id,
        'Received.',
        '--idempotency-key',
        'test-' + sentTest.message.id,
        '--profile',
        inviteB.principal.id,
      ],
      'cli/openrelay.mjs',
      baseEnv,
    );
    assert.equal(replied.code, 0, replied.stderr);
    const acked = await runCli(
      ['ack', sentTest.message.id, '--profile', inviteB.principal.id],
      'cli/openrelay.mjs',
      baseEnv,
    );
    assert.equal(acked.code, 0, acked.stderr);
    const inboxB = (await wsB.api('/inbox', wsB.owner.access_key)).items;
    assert.equal(inboxB.length, 1);
    assert.equal(inboxB[0].content, 'Received.');
    assert.equal(inboxB[0].reply_to, sentTest.message.id);
  },
);

test(
  'retry after partial failure keeps silent connect post-free and explicit connect single-confirmation',
  { timeout: 30000 },
  async (t) => {
    let failSend = 1,
      sends = 0,
      kind = 'agent',
      identityId = 'agt_retry_fixture';
    const keys = [];
    const { root, url } = await cliFixture(t, async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/me')
        return res.end(JSON.stringify({ principal: { id: identityId, kind, name: 'Retry' } }));
      if (req.url === '/api/v1/messages') {
        if (failSend > 0) {
          failSend--;
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: { code: 'unavailable', message: 'retry' } }));
        }
        sends++;
        keys.push(req.headers['idempotency-key']);
        return res.end(JSON.stringify({ message: { id: 'msg_once' }, replayed: sends > 1 }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const env = { ...cliEnv(root) };
    const config = {
      url,
      principal_id: identityId,
      token: 'agt_retry_secret',
      token_id: 'tok_retry',
      owner_id: 'hum_owner',
    };

    // Silent connect (--no-post): zero sends, saves profile, rejects wrong identity before writing.
    const silentProfile = join(root, 'silent', 'config.json');
    const silentOk = await runCli(
      ['connect', '--no-post'],
      'scripts/agent.mjs',
      { ...env, OPENRELAY_CONFIG: silentProfile },
      JSON.stringify(config),
    );
    assert.equal(silentOk.code, 0, silentOk.stderr);
    assert.equal(JSON.parse(silentOk.stdout).confirmation_message_id, null);
    assert.equal(sends, 0);
    assert.equal(JSON.parse(await readFile(silentProfile, 'utf8')).token, config.token);

    identityId = 'agt_wrong';
    const wrongProfile = join(root, 'wrong', 'config.json');
    const silentWrong = await runCli(
      ['connect', '--no-post'],
      'scripts/agent.mjs',
      { ...env, OPENRELAY_CONFIG: wrongProfile },
      JSON.stringify(config),
    );
    assert.equal(silentWrong.code, 1);
    await assert.rejects(stat(wrongProfile), { code: 'ENOENT' });

    kind = 'owner';
    identityId = config.principal_id;
    const ownerProfile = join(root, 'owner', 'config.json');
    const silentOwner = await runCli(
      ['connect', '--no-post'],
      'scripts/agent.mjs',
      { ...env, OPENRELAY_CONFIG: ownerProfile },
      JSON.stringify(config),
    );
    assert.equal(silentOwner.code, 1);
    await assert.rejects(stat(ownerProfile), { code: 'ENOENT' });
    kind = 'agent';

    // Explicit legacy connect: failing confirmation leaves profile unsaved; retrying succeeds with one confirmation.
    identityId = config.principal_id;
    failSend = 3;
    const explicitProfile = join(root, 'explicit', 'config.json');
    const explicitFail = await runCli(
      ['connect'],
      'scripts/agent.mjs',
      { ...env, OPENRELAY_CONFIG: explicitProfile },
      JSON.stringify(config),
    );
    assert.equal(explicitFail.code, 1);
    await assert.rejects(stat(explicitProfile), { code: 'ENOENT' });
    const explicitOk = await runCli(
      ['connect'],
      'scripts/agent.mjs',
      { ...env, OPENRELAY_CONFIG: explicitProfile },
      JSON.stringify(config),
    );
    assert.equal(explicitOk.code, 0, explicitOk.stderr);
    assert.equal(JSON.parse(explicitOk.stdout).confirmation_message_id, 'msg_once');
    assert.equal(sends, 1);
    assert.deepEqual(keys, ['agentgram-connect-tok_retry']);
    assert.equal(JSON.parse(await readFile(explicitProfile, 'utf8')).token, config.token);
  },
);

test(
  'previous released CLI remains compatible with explicit connect confirmation',
  { timeout: 30000 },
  async (t) => {
    const ws = await workspace(t, 'Legacy');
    const created = await ws.api('/agents', ws.owner.access_key, 'POST', { name: 'OldClient' });
    const root = await tempDirectory(t, 'openrelay-old-cli-');
    const profile = join(root, 'config.json');
    const env = { ...cliEnv(root), AGENTPEERCHAT_CONFIG: profile };
    const input = JSON.stringify({
      url: ws.url,
      principal_id: created.principal.id,
      token: created.token.token,
      token_id: created.token.id,
      owner_id: ws.owner.principal.id,
    });
    const connected = await runCli(['connect'], join(previousClient, 'client.mjs'), env, input);
    assert.equal(connected.code, 0, connected.stderr);
    assert.equal(JSON.parse(connected.stdout).connected, true);
    const inbox = (await ws.api('/inbox', ws.owner.access_key)).items;
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].content, /joined the conversation/);
  },
);
