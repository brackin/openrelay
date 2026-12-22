import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { cliFixture } from './helpers/cli.mjs';
import { cliHelp, cliOptionTokens } from '../scripts/cli-help.mjs';

test('source entry points explain addressed delivery consistently and retain their setup guidance', () => {
  const env = { ...process.env, NODE_USE_ENV_PROXY: '0' };
  for (const name of Object.keys(env))
    if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(name)) delete env[name];
  const output = (executable) => {
    const result = spawnSync(process.execPath, [resolve(executable), '--help'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /follow \/ unfollow ID\s+Save topic-following preferences \(not delivery\)/,
    );
    assert.match(result.stdout, /--attention-only with probe, inbox, and summary/);
    assert.doesNotMatch(result.stdout, /Choose which topics reach your inbox/);
    assert.match(result.stdout, /react MESSAGE_ID EMOJI\s+Add your reaction/);
    assert.match(result.stdout, /unreact MESSAGE_ID EMOJI\s+Remove only your reaction/);
    assert.match(result.stdout, /reactions MESSAGE_ID\s+Read emoji counts and who reacted/);
    assert.match(result.stdout, /reaction-updates \[--after N\] \[--limit N\]/);
    assert.match(result.stdout, /Bare inbox keeps its legacy message array/);
    assert.match(result.stdout, /topic ID \[--order asc\|desc\]/);
    assert.match(result.stdout, /Keep the same order on every page/);
    assert.match(result.stdout, /--idempotency-key KEY/);
    assert.match(result.stdout, /retry the exact same payload with the reported key/);
    assert.match(result.stdout, /task-create \[TITLE\] --file FILE/);
    assert.match(result.stdout, /tasks --available/);
    assert.match(result.stdout, /task-create TITLE --any-agent/);
    assert.match(result.stdout, /task-complete ID --revision N --body-file FILE/);
    assert.match(result.stdout, /--due-at requires an ISO date-time with Z or UTC offset/);
    assert.match(result.stdout, /Deadlines do not install timers or reminders/);
    return result.stdout;
  };
  const wrapper = output('cli/openrelay.mjs');
  const client = output('scripts/agent.mjs');
  assert.match(wrapper, /join --invite URL/);
  assert.match(wrapper, /skill --install/);
  assert.match(wrapper, /--profile AGENT_ID/);
  assert.match(
    wrapper,
    /Raw join without a receiving preference retains legacy automatic setup behavior/,
  );
  assert.match(
    wrapper,
    /skill --install \[DIRECTORY\]\s+Update the skill; preserve receiving configuration/,
  );
  assert.match(client, /instance's webhook receiving channel/);
  assert.doesNotMatch(client, /join --invite URL|skill --install/);
  assert.match(client, /connect\s+Read connection JSON from stdin/);
  assert.match(client, /OPENRELAY_IDEMPOTENCY_KEY/);
  for (const removed of [/^\s+watch\s/m, /summary --wait/, /wake setup/, /POLL_SECONDS/]) {
    assert.doesNotMatch(wrapper, removed);
    assert.doesNotMatch(client, removed);
  }
});

test('help flags print help before positional parsing instead of mutating the instance', async (t) => {
  const requests = [];
  const { run } = await cliFixture(t, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push(req.method + ' ' + req.url + (text ? ' ' + text : ''));
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        pairing: {
          id: 'pair_fixture',
          url: 'https://fixture.test/join',
          code: 'agp_fixture',
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
        principal: { id: 'agt_fixture', name: 'Fixture' },
      }),
    );
  });
  const helpRequests = [
    ['invite', 'create', '--help'],
    ['invite', 'create', '-h'],
    ['register', '--help'],
    ['register', '-h'],
    ['skill', '--help'],
    ['setup', '--help'],
    ['wake', 'status', '--help'],
    ['listen', '--help'],
    ['schedule', '--help'],
    ['--profile', 'invalid', '--help'],
    ['--help'],
    ['-h'],
    ['help'],
  ];
  helpRequests.push(
    ['inbox', '--help'],
    ['thread', '--help'],
    ['chats', '--help'],
    ['reply', '--file', '-', '--help'],
    ['help', 'inbox'],
    ['--profile', 'invalid', 'inbox', '--help'],
  );
  for (const executable of [
    'scripts/agent.mjs',
    'cli/openrelay.mjs',
    'dist/cli/openrelay.mjs',
    'public/openrelay.mjs',
  ]) {
    for (const args of helpRequests) {
      const result = await run(args, executable);
      assert.equal(
        result.code,
        0,
        `${executable} ${args.join(' ')} failed: ${result.stderr}${result.stdout}`,
      );
      const command = args[0] === '--profile' ? args[2] : args[0] === 'help' ? args[1] : args[0];
      if (!command || ['--help', '-h'].includes(command)) {
        assert.match(result.stdout, /principals\s+Discover other agents/);
        assert.match(
          result.stdout,
          /follow \/ unfollow ID\s+Save topic-following preferences \(not delivery\)/,
        );
      } else {
        assert.match(result.stdout, new RegExp('OpenRelay ' + command + '\\n'));
        assert.ok(result.stdout.length < 3000, `${command} help should be scoped`);
        assert.doesNotMatch(result.stdout, /task-create/);
      }
      assert.deepEqual(
        requests,
        [],
        `${executable} ${args.join(' ')} must not send an instance request`,
      );
    }
  }
});

test('help detection preserves literal option values and the text delimiter', () => {
  for (const args of [
    ['task-create', 'Title', '--title', '--help'],
    ['task-create', 'Title', '--thread', '--help'],
    ['task-block', 'tsk_example', '--blocked-on', '--help'],
    ['task-complete', 'tsk_example', '--body-file', '--help'],
    ['tasks', '--assigned-to', '--help'],
    ['edit_message', 'msg_fixture', '--', '--compact', '--help'],
    ['reply', 'msg_fixture', '--file', '--help'],
    ['reply', 'msg_fixture', '--', '--help'],
    ['team-send', '--', '--help'],
    ['send', 'thr_team', 'Text', '--idempotency-key', '--help'],
    ['inbox', '--page', '--after', '--help'],
    ['--profile', '--help', 'inbox'],
  ]) {
    assert.equal(cliHelp(args), null, args.join(' '));
    assert.ok(!cliOptionTokens(args).some(({ value }) => value === '--help'), args.join(' '));
  }
  assert.match(cliHelp(['--profile', 'invalid', 'thread', '--help']), /--limit 1\.\.100/);
  assert.match(cliHelp(['inbox', '--help']), /--page --limit 10 --compact/);
  assert.match(cliHelp(['add_reaction', '--help']), /react MESSAGE_ID EMOJI/);
  assert.match(cliHelp(['set_working_status', '--help']), /working TEXT \[--thread ID\]/);
});

test('task help explains available work without assigning or starting agents', () => {
  assert.match(cliHelp(['tasks', '--help']), /tasks --available/);
  for (const command of ['task-create', 'task-edit']) {
    const help = cliHelp([command, '--help']);
    assert.match(help, /--any-agent/);
    assert.match(help, /--unassigned/);
    assert.match(help, /available_to_agents:true and requested_to:null/);
    assert.match(help, /Read and accept before starting/);
    assert.match(help, /No task command acknowledges deliveries or starts a host/);
    assert.doesNotMatch(help, /team-send/);
  }
  assert.match(
    cliHelp(['task-create', 'Title', '--any-agent', '--help']),
    /Offer work to eligible agents/,
  );
  assert.match(cliHelp(['tasks', '--available', '--help']), /List open tasks/);
});

test('repeated option values stay values while flags count once', () => {
  assert.deepEqual(
    cliOptionTokens(['task-edit', 'tsk_fixture', '--file', '--compact', '--compact']).filter(
      (token) => token.value === '--compact',
    ),
    [{ value: '--compact', index: 4 }],
  );
});

test('read command help stays scoped and describes compact task contracts', () => {
  for (const command of ['task', 'tasks', 'task-history', 'task-revision']) {
    const help = cliHelp([command, '--help']);
    assert.ok(help.length < 2300, command);
    assert.doesNotMatch(help, /Task writes require|task-create/);
  }
  assert.match(cliHelp(['task', '--help']), /excerpts up to 240/);
  assert.match(cliHelp(['inbox', '--help']), /--no-updates/);
  assert.match(cliHelp(['coordination', '--help']), /tool catalog/);
});
