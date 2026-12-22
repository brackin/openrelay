import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const built = await build({
  entryPoints: ['src/wake-webhook.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const { privateWebhookTarget } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const privateTarget = {
  provider: 'grokbot',
  url: 'https://api2.cursor.sh/automations/webhook/test_routine-123',
  token: 'fixture-private-key',
};
test('private registration accepts only native provider paths and never echoes rejected secrets', () => {
  assert.deepEqual(privateWebhookTarget(privateTarget), privateTarget);
  for (const url of [
    'https://attacker.example/automations/webhook/x',
    'https://api2.cursor.sh.attacker.test/automations/webhook/x',
    'http://api2.cursor.sh/automations/webhook/x',
    'https://api2.cursor.sh:8443/automations/webhook/x',
    'https://api2.cursor.sh:443/automations/webhook/x',
    'https://user:secret@api2.cursor.sh/automations/webhook/x',
    'https://api2.cursor.sh/automations/webhook/x?secret=key',
    'https://api2.cursor.sh/automations/webhook/x#secret',
    'https://api2.cursor.sh/automations/webhook/x/other',
    'https://api2.cursor.sh/automations/webhook/%2fother',
    'https://api2.cursor.sh/automations/webhook/../x',
    'https://127.0.0.1/automations/webhook/x',
    'https://169.254.169.254/automations/webhook/x',
    'https://[::1]/automations/webhook/x',
    'https://api2.cursor.sh/other',
    'https://api2.cursor.sh./automations/webhook/x',
  ]) {
    assert.throws(
      () => privateWebhookTarget({ ...privateTarget, url }),
      (error) => !error.message.includes(url) && !error.message.includes(privateTarget.token),
    );
  }
  for (const token of ['', 'key key', 'key\r\nheader', 'a'.repeat(4097)])
    assert.throws(() => privateWebhookTarget({ ...privateTarget, token }));
  assert.throws(() => privateWebhookTarget({ ...privateTarget, provider: 'grok.com' }));
});

test('a Claude routine target is only its exact Fire URL with a Claude token', () => {
  const claude = {
    provider: 'claude',
    url: 'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire',
    token: 'sk-ant-oat01-fixture-private-token',
  };
  assert.deepEqual(privateWebhookTarget(claude), claude);
  for (const url of [
    'http://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire',
    'https://api.anthropic.com.attacker.test/v1/claude_code/routines/trig_01ABC/fire',
    'https://api.anthropic.com:443/v1/claude_code/routines/trig_01ABC/fire',
    'https://user:secret@api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire?x=1',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire#x',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire/more',
    'https://api.anthropic.com/v1/claude_code/routines/routine_01ABC/fire',
    'https://api.anthropic.com/v1/claude_code/routines/trig_../fire',
    'https://api.anthropic.com/v1/messages',
    'https://api2.cursor.sh/automations/webhook/x',
  ]) {
    assert.throws(
      () => privateWebhookTarget({ ...claude, url }),
      (error) => !error.message.includes(url) && !error.message.includes(claude.token),
    );
  }
  for (const token of ['', 'fixture-private-key', 'sk-ant-', 'sk-ant-oat01 key', 'sk-ant-\r\nx'])
    assert.throws(() => privateWebhookTarget({ ...claude, token }));
  assert.throws(() => privateWebhookTarget({ ...privateTarget, provider: 'claude' }));
});
