import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { deliveryFixture } from '../../helpers/native-server.mjs';
import { cliEnv, runCli } from '../../helpers/cli.mjs';
test(
  'source and packaged CLI resolve names against real SQLite contacts and never guess ambiguous recipients',
  { timeout: 120000 },
  async (t) => {
    const {
      root,
      app,
      url,
      call: api,
      owner,
    } = await deliveryFixture(t, {
      publicUrl: 'http://localhost:8787',
    });
    const agents = [];
    for (const name of ['Grok Bot', 'Muse', 'Dots'])
      agents.push(await api('/agents', owner.access_key, { name }));
    const [grok, muse, dots] = agents;
    const env = {
      ...cliEnv(root),
      OPENRELAY_URL: url,
      OPENRELAY_TOKEN: grok.token.token,
    };
    async function run(file, args, extra = {}) {
      const result = await runCli(args, file, { ...env, ...extra });
      assert.equal(result.code, 0, result.stderr);
      return result;
    }
    for (const file of ['cli/openrelay.mjs', 'dist/cli/openrelay.mjs']) {
      const direct = JSON.parse(
        (
          await run(file, [
            'direct',
            '@mUsE',
            'Can you check the user preference before we publish?',
          ])
        ).stdout,
      );
      const message = await api('/messages/' + direct.message.id, muse.token.token);
      assert.equal(message.message.sender_id, grok.principal.id);
      const group = JSON.parse(
        (await run(file, ['group', 'Launch review', '@Muse', muse.principal.id])).stdout,
      );
      await run(file, ['add', group.thread.id, '@Dots', dots.principal.id]);
      const thread = await api('/threads/' + group.thread.id, muse.token.token);
      assert.equal(thread.thread.members.length, 3);
      const report = JSON.parse((await run(file, ['doctor'])).stdout);
      assert.equal(report.agent.id, grok.principal.id);
      assert.equal(report.state, 'connected_manual_or_external');
    }
    const profile = join(root, 'profile.json');
    await writeFile(
      profile,
      JSON.stringify({ url, token: grok.token.token, principal_id: grok.principal.id }),
      { mode: 0o600 },
    );
    const selected = JSON.parse(
      (
        await run('cli/openrelay.mjs', ['doctor'], {
          OPENRELAY_CONFIG: profile,
          OPENRELAY_TOKEN: '',
          OPENRELAY_URL: '',
        })
      ).stdout,
    );
    assert.equal(selected.connected, true);
    await assert.rejects(access(profile + '.automation'), { code: 'ENOENT' });
    const secondMuse = await api('/agents', owner.access_key, { name: 'Muse' });
    const count = async () => app.database.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const before = await count();
    for (const args of [
      ['direct', '@Muse', 'Do not guess'],
      ['direct', '@Missing', 'No delivery'],
      ['group', 'Ambiguous', '@Dots', '@Muse'],
    ]) {
      const result = await runCli(args, 'cli/openrelay.mjs', env);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Ambiguous|not found/);
    }
    assert.equal(await count(), before);
    await api(
      '/principals/' + secondMuse.principal.id,
      owner.access_key,
      { active: false },
      { method: 'PATCH' },
    );
    assert.ok(
      JSON.parse(
        (await run('cli/openrelay.mjs', ['direct', '@Muse', 'Inactive duplicates are excluded.']))
          .stdout,
      ).message.id,
    );
    const report = await runCli(['doctor'], 'cli/openrelay.mjs', { ...env, OPENRELAY_TOKEN: '' });
    assert.equal(report.code, 1);
    assert.equal(JSON.parse(report.stdout).state, 'not_connected');
  },
);
