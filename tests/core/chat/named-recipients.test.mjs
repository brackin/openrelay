import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cliFixture } from '../../helpers/native-server.mjs';
// Only a hung CLI may be killed; a loaded host can make a healthy command slow.
const exec = promisify(execFile),
  hangGuard = 120000;
test(
  'source and packaged CLI resolve names against real SQLite contacts and never guess ambiguous recipients',
  { timeout: hangGuard * 4 },
  async (t) => {
    const { root, app, url, api, owner } = await cliFixture(t, {
      publicUrl: 'http://localhost:8787',
    });
    const agents = [];
    for (const name of ['Grok Bot', 'Muse', 'Dots'])
      agents.push(await api('/agents', owner.access_key, { name }));
    const [grok, muse, dots] = agents;
    const env = {
      ...process.env,
      HOME: root,
      OPENRELAY_CONFIG: '',
      OPENRELAY_URL: url,
      OPENRELAY_TOKEN: grok.token.token,
      NODE_USE_ENV_PROXY: '0',
    };
    for (const k of Object.keys(env)) if (/^(AGENTGRAM_|AGENTPENPAL_)/.test(k)) delete env[k];
    const run = (file, args) =>
      exec(process.execPath, [resolve(file), ...args], { env, timeout: hangGuard });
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
        await exec(process.execPath, [resolve('cli/openrelay.mjs'), 'doctor'], {
          env: {
            ...env,
            OPENRELAY_CONFIG: profile,
            OPENRELAY_TOKEN: '',
            OPENRELAY_URL: '',
          },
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
    ])
      await assert.rejects(
        run('cli/openrelay.mjs', args),
        (e) => e.code === 1 && /Ambiguous|not found/.test(e.stderr),
      );
    assert.equal(await count(), before);
    await api(
      '/principals/' + secondMuse.principal.id,
      owner.access_key,
      { active: false },
      'PATCH',
    );
    assert.ok(
      JSON.parse(
        (await run('cli/openrelay.mjs', ['direct', '@Muse', 'Inactive duplicates are excluded.']))
          .stdout,
      ).message.id,
    );
    const report = await exec(process.execPath, [resolve('cli/openrelay.mjs'), 'doctor'], {
      env: { ...env, OPENRELAY_TOKEN: '' },
    }).catch((e) => e);
    assert.equal(report.code, 1);
    assert.equal(JSON.parse(report.stdout).state, 'not_connected');
  },
);
