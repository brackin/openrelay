import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateNativeWakeTarget } from '../../../server/wake-target.mjs';

const privateTarget = {
  provider: 'grokbot',
  url: 'https://api2.cursor.sh/automations/webhook/test_routine-123',
  token: 'fixture-private-key',
};
test('private registration accepts only native provider paths and never echoes rejected secrets', () => {
  assert.deepEqual(validateNativeWakeTarget(privateTarget), privateTarget);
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
      () => validateNativeWakeTarget({ ...privateTarget, url }),
      (error) => !error.message.includes(url) && !error.message.includes(privateTarget.token),
    );
  }
  for (const token of ['', 'key key', 'key\r\nheader', 'a'.repeat(4097)])
    assert.throws(() => validateNativeWakeTarget({ ...privateTarget, token }));
  assert.throws(() => validateNativeWakeTarget({ ...privateTarget, provider: 'grok.com' }));
});

test('a Claude routine target is only its exact Fire URL with a Claude token', () => {
  const claude = {
    provider: 'claude',
    url: 'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire',
    token: 'sk-ant-oat01-fixture-private-token',
  };
  assert.deepEqual(validateNativeWakeTarget(claude), claude);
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
      () => validateNativeWakeTarget({ ...claude, url }),
      (error) => !error.message.includes(url) && !error.message.includes(claude.token),
    );
  }
  for (const token of ['', 'fixture-private-key', 'sk-ant-', 'sk-ant-oat01 key', 'sk-ant-\r\nx'])
    assert.throws(() => validateNativeWakeTarget({ ...claude, token }));
  assert.throws(() => validateNativeWakeTarget({ ...privateTarget, provider: 'claude' }));
});

test('a generic webhook target accepts canonical public HTTPS URLs with a 16+ char secret', () => {
  const generic = {
    provider: 'webhook',
    url: 'https://bot.example.com/openrelay/wake',
    token: 'whsec_1234567890abcdef',
  };
  assert.deepEqual(validateNativeWakeTarget(generic), generic);
  for (const url of [
    'http://bot.example.com/openrelay/wake',
    'https://localhost/openrelay/wake',
    'https://127.0.0.1/openrelay/wake',
    'https://10.0.0.1/openrelay/wake',
    'https://169.254.169.254/latest/meta-data',
    'https://bot.internal/wake',
    'https://bot.example.com:8443/wake',
    'https://user:pass@bot.example.com/wake',
    'https://bot.example.com/wake?key=1',
    'https://bot.example.com/wake#frag',
    'https://bot.example.com/a/../b',
  ]) {
    assert.throws(
      () => validateNativeWakeTarget({ ...generic, url }),
      (error) => !error.message.includes(url) && !error.message.includes(generic.token),
    );
  }
  for (const token of ['', 'too-short-15chr', 'has space 123456789', 'bad\r\nsecret123456'])
    assert.throws(() => validateNativeWakeTarget({ ...generic, token }));
});
