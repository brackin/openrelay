import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, readFile, writeFile, stat, access } from 'node:fs/promises';
import { join, delimiter } from 'node:path';
import { spawn } from 'node:child_process';
import { nativeServer, deliveryFixture } from '../../helpers/native-server.mjs';
import { jsonInit } from '../../helpers/http.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { cliEnv, runExecutable } from '../../helpers/cli.mjs';
import {
  invitationHandoff,
  inviteCommand,
  testInstructions,
  testMessage,
} from '../../../web/settings/agent-handoff.js';

async function installTools(minimalBin) {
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
}

test(
  'copied connection command works when npm global binaries are absent from PATH',
  { timeout: 30000 },
  async (t) => {
    let child;
    t.after(() => {
      child?.kill('SIGTERM');
    });
    const { root: directory, secret, url } = await nativeServer(t);
    const home = join(directory, 'home'),
      tools = join(directory, 'npm tools'),
      minimalBin = join(directory, 'path');
    for (const path of [home, minimalBin]) await mkdir(path, { recursive: true });
    await installTools(minimalBin);
    async function api(path, key, method = 'GET', body) {
      const headers = path === '/messages' ? { 'Idempotency-Key': crypto.randomUUID() } : {};
      const response = await fetch(
        url + '/api/v1' + path,
        jsonInit({ key, method, body, headers }),
      );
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
    const env = { ...cliEnv(home), PATH: minimalBin };
    for (const key of Object.keys(env))
      if (/^(https?|all)_proxy$/i.test(key) || /^npm_config_/i.test(key)) delete env[key];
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
    assert.equal(
      inbox.some(
        (message) =>
          message.sender_id === invitation.principal.id && message.content.includes('joined'),
      ),
      false,
      'Silent --manual setup must not post an unrequested join confirmation DM.',
    );
    assert.equal(
      inbox.filter((message) => message.sender_id === invitation.principal.id).length,
      1,
      'Only the explicit test reply should appear in the owner inbox.',
    );
    assert.equal(
      inbox.find((message) => message.sender_id === invitation.principal.id)?.content,
      'Received.',
    );
  },
);

test(
  'two copied automatic setup prompts join clean homes and answer one Team question',
  { timeout: 45000 },
  async (t) => {
    const { root, app, url, owner, call } = await deliveryFixture(t);
    const bin = join(root, 'bin');
    await mkdir(bin);
    await installTools(bin);
    // Only the model host is a fixture. The downloaded CLIs, leases, SSE and replies are real.
    await writeFile(
      join(bin, 'opencode'),
      `#!${process.execPath}
let input = '';
for await (const chunk of process.stdin) input += chunk;
const question = JSON.parse(input.split('Incoming message: ').at(-1));
const text = question.reply_to ? '[openrelay:no-reply]' : process.env.RESPONSE;
console.log(JSON.stringify({type:'text',sessionID:'session',part:{text}}));
console.log(JSON.stringify({type:'step_finish',sessionID:'session',part:{reason:'stop'}}));
`,
      { mode: 0o700 },
    );
    const listeners = [];
    try {
      for (const [name, answer] of [
        ['Planner', 'Plan A costs 60.'],
        ['Checker', 'Plan B saves 5.'],
      ]) {
        const home = join(root, name);
        await mkdir(home);
        const env = {
          HOME: home,
          PATH: bin,
          RESPONSE: answer,
          OPENRELAY_AUTO_UPDATE: '0',
          NODE_USE_ENV_PROXY: '0',
        };
        const { principal, pairing } = await call('/pairings', owner.access_key, { name });
        const { prompt } = invitationHandoff(
          url + '/' + new URL(pairing.url).hash,
          { host: 'opencode', id: principal.id, autoWake: true },
          url,
        );
        const script = prompt.split('```sh\n')[1].split('\n```')[0];
        const cli = join(home, '.local', 'bin', 'openrelay');
        listeners.push({ cli, home, env, id: principal.id });
        const installed = await runExecutable('/bin/bash', ['-s'], env, script, home);
        assert.equal(installed.code, 0, installed.stderr);
        const status = await runExecutable(
          cli,
          ['listen', 'status', '--profile', principal.id],
          env,
          '',
          home,
        );
        assert.equal(status.code, 0, status.stderr);
        assert.equal(JSON.parse(status.stdout).active, true);
      }
      assert.equal(app.database.prepare('SELECT count(*) n FROM messages').get().n, 0);
      const { message } = await call(
        '/messages',
        owner.access_key,
        {
          thread_id: 'thr_team',
          type: 'text',
          mentions: listeners.map((l) => l.id),
          content: 'Compare 5 seats at 12 each with a flat price of 55.',
        },
        { send: true },
      );
      const answered = app.database.prepare(
        'SELECT sender_id,content FROM messages WHERE reply_to=? ORDER BY seq',
      );
      const acked = app.database.prepare(
        'SELECT COUNT(*) n FROM deliveries WHERE message_seq=? AND acked_at IS NOT NULL',
      );
      for (let i = 0; i < 150 && acked.get(message.seq).n < 2; i++) await delay(100);
      assert.equal(acked.get(message.seq).n, 2);
      const replies = answered.all(message.id);
      assert.deepEqual(replies.map((r) => r.sender_id).sort(), listeners.map((l) => l.id).sort());
      assert.deepEqual(replies.map((r) => JSON.parse(r.content)).sort(), [
        'Plan A costs 60.',
        'Plan B saves 5.',
      ]);
    } finally {
      for (const { cli, id, env, home } of listeners) {
        if (
          await access(cli).then(
            () => true,
            () => false,
          )
        )
          await runExecutable(cli, ['listen', 'remove', '--profile', id], env, '', home);
      }
    }
  },
);
