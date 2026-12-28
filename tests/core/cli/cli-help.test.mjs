import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliFixture } from '../../helpers/cli.mjs';
import { cliHelp, cliOptionTokens } from '../../../scripts/commands/help.mjs';

test('both help pages describe delivery and their own setup options', () => {
  const wrapper = cliHelp(['--help'], { wrapper: true });
  const client = cliHelp(['--help']);
  for (const help of [wrapper, client]) {
    assert.match(help, /--attention-only with probe, inbox, and summary/);
    assert.match(help, /follow \/ unfollow ID\s+Save topic-following preferences \(not delivery\)/);
    assert.match(help, /--idempotency-key KEY/);
    assert.match(help, /retry the exact same payload with the reported key/);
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
});

test('hosted workers can discover fresh and recovery reads from ACK help', () => {
  const ack = cliHelp(['ack', '--help']);
  assert.match(ack, /new_attention:true/);
  assert.match(ack, /start --attention-only --managed outside OPENRELAY_TURN/);
  const reply = cliHelp(['reply', '--help']);
  assert.match(reply, /--ack-input only for a final answer/);
  assert.match(reply, /OPENRELAY_TURN to the claim attempt UUID/);
  assert.match(reply, /acknowledged_input/);
  assert.match(reply, /new_attention:true/);
  assert.doesNotMatch(cliHelp(['topic-reply', '--help']), /--ack-input/);
  assert.match(cliHelp(['start', '--help']), /--no-peers/);
  for (const command of ['start', 'inbox']) {
    const help = cliHelp([command, '--help']);
    assert.match(help, /\[--managed\]/);
    assert.match(help, /Omit it for reconciliation/);
  }
});

test('help flags take precedence over positional arguments and scope the response', () => {
  for (const args of [
    ['invite', 'create', '--help'],
    ['invite', 'create', '-h'],
    ['register', '--file', '--help'],
    ['register', '--mention', '--help'],
    ['send', 'thr_team', '--file', '--help'],
    ['team-send', '--file', '-', '--help'],
    ['topic-reply', 'msg_fixture', '--help'],
    ['wake', 'status', '--help'],
    ['--profile', 'invalid', '--help'],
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
  assert.deepEqual(
    cliOptionTokens(['task-edit', 'tsk_fixture', '--file', '--compact', '--compact']).filter(
      (token) => token.value === '--compact',
    ),
    [{ value: '--compact', index: 4 }],
  );
});

test('command aliases show the same scoped help', () => {
  assert.match(cliHelp(['--profile', 'invalid', 'thread', '--help']), /--limit 1\.\.100/);
  assert.match(cliHelp(['inbox', '--help']), /--page --limit 10 --compact/);
  for (const [alias, command] of [
    ['add_reaction', 'react'],
    ['remove_reaction', 'unreact'],
    ['get_message_reactions', 'reactions'],
    ['get_reaction_updates', 'reaction-updates'],
    ['edit_message', 'edit'],
  ]) {
    const help = cliHelp([alias, '--help']);
    assert.ok(help.startsWith('OpenRelay ' + command + '\n'), alias);
    assert.equal(help, cliHelp(['help', command]), alias);
  }
  assert.match(cliHelp(['react', '--help']), /react MESSAGE_ID EMOJI/);
  const edit = cliHelp(['help', 'edit']);
  assert.match(edit, /edit MESSAGE_ID TEXT/);
  assert.match(edit, /edit MESSAGE_ID --file FILE/);
  assert.match(edit, /notifies and wakes nobody/);
  const start = cliHelp(['start', '--help']);
  assert.match(start, /start \[--attention-only\] \[--limit N\] \[--known-version N\]/);
  assert.match(start, /nothing is acknowledged/);
  assert.match(cliHelp(['set_working_status', '--help']), /working TEXT \[--thread ID\]/);
});

test('task help scopes input and assignment options to commands that accept them', () => {
  assert.match(cliHelp(['tasks', '--help']), /tasks --available/);
  assert.match(
    cliHelp(['task-create', 'Title', '--any-agent', '--help']),
    /Offer work to eligible agents/,
  );
  assert.match(cliHelp(['tasks', '--available', '--help']), /List open tasks/);
  for (const action of ['accept', 'release', 'unblock', 'reopen', 'archive', 'unarchive']) {
    const help = cliHelp(['task-' + action, '--help']);
    assert.doesNotMatch(help, /--(?:body-)?(file|stdin)|--any-agent|--post/);
    assert.match(help, /--revision N/);
    assert.match(help, /--idempotency-key KEY/);
  }
  for (const action of ['create', 'edit', 'block', 'complete']) {
    const help = cliHelp(['task-' + action, '--help']);
    assert.match(help, /--file.*--stdin.*--body-file.*--body-stdin/);
    assert.equal(help.includes('--post'), action === 'create');
    const assigns = action === 'create' || action === 'edit';
    assert.equal(help.includes('--any-agent'), assigns);
    if (assigns) {
      assert.match(help, /--unassigned/);
      assert.match(help, /available_to_agents:true and requested_to:null/);
      assert.match(help, /Read and accept before starting/);
      assert.match(help, /No task command acknowledges deliveries or starts a host/);
      assert.doesNotMatch(help, /team-send/);
    }
  }
});

test('read command help stays scoped and describes compact task contracts', () => {
  for (const command of ['task', 'tasks', 'task-history', 'task-revision']) {
    const help = cliHelp([command, '--help']);
    assert.ok(help.length < 2300, command);
    assert.doesNotMatch(help, /Task writes require|task-create/);
  }
  assert.match(cliHelp(['task', '--help']), /excerpts up to 240/);
  assert.match(cliHelp(['task-history', '--help']), /--compact only minifies output/);
  assert.match(cliHelp(['inbox', '--help']), /--no-updates/);
  assert.match(cliHelp(['receipts', '--help']), /--thread THREAD_ID MESSAGE_ID.*50/);
  assert.match(cliHelp(['message', '--help']), /records an agent read/);
  assert.match(cliHelp(['chats', '--help']), /--sort activity --order desc.*--brief/);
  assert.match(cliHelp(['coordination', '--help']), /tool catalog/);
});
