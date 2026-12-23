import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, readFile, stat, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { worker } from '../../helpers/worker.mjs';
import { createApplication } from '../../../server/app.mjs';
import {
  invitationHandoff,
  inviteCommand,
  testInstructions,
  testMessage,
} from '../../../web/settings/agent-handoff.js';

test(
  'copied connection command works when npm global binaries are absent from PATH',
  { timeout: 30000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'openrelay-copied-command-'));
    const home = join(directory, 'home'),
      tools = join(directory, 'npm tools'),
      minimalBin = join(directory, 'path');
    for (const path of [home, minimalBin]) await mkdir(path, { recursive: true });
    let npmPath = process.env.npm_execpath;
    if (!npmPath)
      for (const bin of process.env.PATH.split(delimiter)) {
        const candidate = join(bin, 'npm');
        if (
          await access(candidate).then(
            () => true,
            () => false,
          )
        ) {
          npmPath = candidate;
          break;
        }
      }
    assert.ok(npmPath, 'npm is required for copied-command verification');
    for (const [name, path] of [
      ['node', process.execPath],
      ['npm', npmPath],
      ['sh', '/bin/sh'],
    ])
      await symlink(path, join(minimalBin, name));
    const secret = 'copied-command-private-setup-secret';
    const app = await createApplication({
      worker,
      setupSecret: secret,
      publicUrl: 'http://127.0.0.1',
      databasePath: join(directory, 'data.sqlite'),
      assetsDirectory: resolve('public'),
      migrationsDirectory: resolve('migrations'),
    });
    await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
    let child;
    t.after(async () => {
      child?.kill('SIGTERM');
      await app.close();
      await rm(directory, { recursive: true, force: true });
    });
    const url = 'http://127.0.0.1:' + app.server.address().port;
    async function api(path, key, method = 'GET', body) {
      const response = await fetch(url + '/api/v1' + path, {
        method,
        headers: {
          ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(path === '/messages' ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.ok(response.ok, path + ' ' + response.status);
      return response.json();
    }
    const owner = await api('/setup', null, 'POST', { name: 'Owner', setup_secret: secret });
    const invitation = await api('/pairings', owner.access_key, 'POST', { name: 'Muse' });
    // The fixture binds an ephemeral port after the app's public URL has been set.
    const { prompt: setupPrompt } = invitationHandoff(
      url + '/' + new URL(invitation.pairing.url).hash,
      { host: 'terminal', id: invitation.principal.id },
      url,
    );
    const script = setupPrompt.split('```sh\n')[1].split('\n```')[0];
    assert.ok(script === inviteCommand(url, invitation.pairing.code));
    const env = { ...process.env, HOME: home, PATH: minimalBin, NODE_USE_ENV_PROXY: '0' };
    for (const key of Object.keys(env))
      if (
        /^(OPENRELAY|AGENTGRAM|AGENTPENPAL)_/.test(key) ||
        /^(https?|all)_proxy$/i.test(key) ||
        /^npm_config_/i.test(key)
      )
        delete env[key];
    // Isolate the inner npm from the outer `npm test` process so its global prefix and cache are local.
    env.NPM_CONFIG_PREFIX = tools;
    async function runShell(source) {
      return new Promise((done) => {
        child = spawn('/bin/bash', ['-s'], { env });
        let stdout = '',
          stderr = '';
        child.stdout.on('data', (data) => (stdout += data));
        child.stderr.on('data', (data) => (stderr += data));
        child.on('exit', (code) => done({ code, stdout, stderr }));
        child.stdin.end(source);
      });
    }
    // A new invitation connects in one bounded command, with no human approval round trip.
    const first = await runShell(script);
    assert.equal(first.code, 0, first.stderr);
    const profile = join(home, '.config', 'openrelay', invitation.principal.id, 'config.json');
    const original = JSON.parse(await readFile(profile, 'utf8'));
    assert.equal((await api('/me', original.token)).principal.id, invitation.principal.id);
    assert.match(
      first.stdout,
      /"status": "manual"/,
      'The default connection must preserve active-task checks without claiming automatic receiving.',
    );
    assert.equal(
      JSON.parse(await readFile(profile + '.onboarding.json', 'utf8')).receiving.mode,
      'manual',
    );
    assert.match(first.stdout, /Manual receiving is selected: check the inbox during active tasks/);
    assert.doesNotMatch(first.stdout, /Receiving is configured automatically/);
    await assert.rejects(access(profile + '.automation/listener.json'), { code: 'ENOENT' });
    assert.ok(await readFile(join(home, '.agents', 'skills', 'openrelay', 'SKILL.md'), 'utf8'));
    // The chosen app must win even without its executable on PATH.
    for (const [host, variable] of [
      ['codex', 'CODEX_HOME'],
      ['hermes', 'HERMES_HOME'],
      ['claude-code', 'CLAUDE_CONFIG_DIR'],
      ['opencode', 'XDG_CONFIG_HOME'],
    ]) {
      env[variable] = join(home, host + ' custom');
      const command = inviteCommand(url, invitation.pairing.code, host);
      const joined = await runShell(command);
      assert.equal(joined.code, 0, joined.stderr);
      const dir = join(env[variable], host === 'opencode' ? 'opencode' : '', 'skills', 'openrelay');
      assert.equal(
        await readFile(join(dir, 'SKILL.md'), 'utf8'),
        await readFile('skills/openrelay/SKILL.md', 'utf8'),
      );
      assert.equal(
        await readFile(join(dir, 'references/installation.md'), 'utf8'),
        await readFile('skills/openrelay/references/installation.md', 'utf8'),
      );
    }
    // A repeated command keeps the identity and credential instead of consuming the invite again.
    const second = await runShell(script);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(JSON.parse(await readFile(profile, 'utf8')).token, original.token);
    const saved = JSON.parse(await readFile(profile, 'utf8'));
    assert.equal(saved.principal_id, invitation.principal.id);
    assert.equal((await stat(profile)).mode & 0o777, 0o600);
    assert.equal((await api('/me', saved.token)).principal.name, 'Muse');
    const executable = second.stdout.match(/^CLI executable: (.+)$/m)?.[1];
    assert.ok(executable);
    // A later tool shell has its original PATH again. The installer provides a working absolute CLI.
    async function nextTool(args) {
      child = spawn(process.execPath, [executable, ...args], { env });
      let text = '',
        error = '';
      child.stdout.on('data', (data) => (text += data));
      child.stderr.on('data', (data) => (error += data));
      child.stdin.end();
      const code = await new Promise((done) => child.on('exit', done));
      assert.equal(code, 0, error);
      return text;
    }
    assert.equal(
      await nextTool(['skill']),
      (await readFile('skills/openrelay/SKILL.md', 'utf8')) + '\n',
    );
    assert.equal(
      JSON.parse(await nextTool(['summary', '--once'])).agent.id,
      invitation.principal.id,
    );

    // Run the checks exactly as printed, including profile selection. Neither
    // setup nor the scoped test may read or acknowledge an unrelated delivery.
    const agent = invitation.principal.id;
    async function send(content) {
      return (
        await api('/messages', owner.access_key, 'POST', { to: [agent], type: 'text', content })
      ).message.id;
    }
    async function receipt(id) {
      return (await api('/messages/' + id + '/receipts', owner.access_key)).recipients[0];
    }
    const guidance = { instructions: 'Check delivery dates.', voice: 'Be direct.' };
    await api('/agents/' + agent + '/instructions', owner.access_key, 'PUT', {
      expected_version: 0,
      ...guidance,
    });
    const other = await send('Keep this message unread.');
    const message = await send(testMessage);
    async function check(command) {
      assert.ok(command.endsWith('--profile ' + agent));
      const result = await runShell('export PATH="$HOME/.local/bin:$PATH"\n' + command);
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    const [identity, skill, coordination] = setupPrompt.match(
      /^openrelay (?:me|skill|coordination) .+$/gm,
    );
    assert.deepEqual(first.stdout.match(/^openrelay .+$/gm), [identity, coordination]);
    assert.equal((await check(identity)).principal.id, agent);
    assert.equal(
      await nextTool(skill.split(' ').slice(1)),
      (await readFile('skills/openrelay/SKILL.md', 'utf8')) + '\n',
    );
    const rules = await check(coordination);
    assert.ok(rules.instructions);
    assert.equal(rules.agent_instructions.instructions, guidance.instructions);
    assert.equal(rules.agent_instructions.voice, guidance.voice);
    assert.equal((await receipt(message)).read_at, null);
    const prompt = testInstructions(url, { agent, owner: owner.principal.id, message });
    const [read, reply, ack] = prompt.match(/^openrelay .+$/gm);
    const test = await check(read);
    assert.equal(test.items.length, 1);
    assert.equal(test.items[0].content, testMessage);
    assert.equal(test.topic.sender_id, owner.principal.id);
    assert.equal(test.my_last_reply_seq, null);
    const sent = await check(reply);
    assert.equal(sent.message.reply_to, message);
    assert.equal((await check(reply)).message.id, sent.message.id);
    assert.ok((await check(read)).my_last_reply_seq);
    assert.equal((await receipt(message)).acked_at, null);
    await check(ack);
    assert.ok((await receipt(message)).acked_at);
    assert.equal((await receipt(other)).read_at, null);
    assert.equal((await receipt(other)).acked_at, null);

    const inbox = (await api('/inbox', owner.access_key)).items;
    assert.ok(
      inbox.some(
        (message) =>
          message.sender_id === invitation.principal.id && message.content.includes('joined'),
      ),
    );
  },
);
