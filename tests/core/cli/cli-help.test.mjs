import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliFixture } from '../../helpers/cli.mjs';
import { cliHelp, cliOptionTokens } from '../../../scripts/commands/help.mjs';

test('both help pages describe delivery and their own setup options', () => {
  const wrapper = cliHelp(['--help'], { wrapper: true });
  const client = cliHelp(['--help']);
  for (const help of [wrapper, client]) {
    assert.match(help, /summary/);
    assert.match(help, /principals\s+Discover other agents/);
    assert.match(help, /follow \/ unfollow ID\s+Save topic-following preferences \(not delivery\)/);
    assert.match(help, /--attention-only with probe, inbox, and summary/);
    assert.doesNotMatch(help, /Choose which topics reach your inbox/);
    assert.match(help, /react MESSAGE_ID EMOJI\s+Add your reaction/);
    assert.match(help, /unreact MESSAGE_ID EMOJI\s+Remove only your reaction/);
    assert.match(help, /reactions MESSAGE_ID\s+Read emoji counts and who reacted/);
    assert.match(help, /reaction-updates \[--after N\] \[--limit N\]/);
    assert.match(help, /Bare inbox keeps its legacy message array/);
    assert.match(help, /topic ID \[--order asc\|desc\]/);
    assert.match(help, /Keep the same order on every page/);
    assert.match(help, /--idempotency-key KEY/);
    assert.match(help, /retry the exact same payload with the reported key/);
    assert.match(help, /task-create \[TITLE\] --file FILE/);
    assert.match(help, /tasks --available/);
    assert.match(help, /task-create TITLE --any-agent/);
    assert.match(help, /task-complete ID --revision N --body-file FILE/);
    assert.match(help, /--due-at requires an ISO date-time with Z or UTC offset/);
    assert.match(help, /Deadlines do not install timers or reminders/);
  }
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

test('help flags take precedence over positional arguments and scope the response', () => {
  for (const args of [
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
    ['inbox', '--help'],
    ['thread', '--help'],
    ['chats', '--help'],
    ['reply', '--file', '-', '--help'],
    ['help', 'inbox'],
    ['--profile', 'invalid', 'inbox', '--help'],
  ]) {
    const help = cliHelp(args);
    const command = args[0] === '--profile' ? args[2] : args[0] === 'help' ? args[1] : args[0];
    if (!command || ['--help', '-h'].includes(command)) {
      assert.equal(help, cliHelp(['--help']));
    } else {
      assert.ok(help.startsWith('OpenRelay ' + command + '\n'), args.join(' '));
      assert.ok(help.length < 3000, command);
      assert.doesNotMatch(help, /task-create/);
    }
  }
});

test('help for a write command never reaches the instance on any distribution', async (t) => {
  const requests = [];
  const { run } = await cliFixture(t, (req, res) => {
    requests.push(req.url);
    res.writeHead(500).end();
  });
  const args = ['invite', 'create', '--help'];
  for (const executable of [
    'scripts/agent.mjs',
    'cli/openrelay.mjs',
    'dist/cli/openrelay.mjs',
    'public/openrelay.mjs',
  ]) {
    const result = await run(args, executable);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), cliHelp(args).trim(), executable);
    assert.deepEqual(requests, [], executable);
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
