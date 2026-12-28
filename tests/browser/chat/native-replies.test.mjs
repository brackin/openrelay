import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeState } from '../../../scripts/shared/private-state.mjs';
import { sendWithEnter } from '../../helpers/chat-browser.mjs';
import { browserTest, waitForAppIdle } from '../../helpers/native-browser.mjs';
import { installNativeHost } from '../../helpers/native-host.mjs';

// Nothing leaves the fixture. The CLI, server, SQLite and browser are real. The
// ACP peer returns a fixed response so timings exclude any model or API delay.
const answer = 'Scripted local reply.';
async function listen(root, base, dot) {
  const profile = join(root, 'profile.json');
  const state = profile + '.automation';
  const runner = join(state, 'runner.json');
  const host = join(root, 'host');
  const trace = join(root, 'trace');
  await installNativeHost(host);
  await writeState(profile, { url: base, token: dot.token.token, principal_id: dot.principal.id });
  await writeState(runner, {
    mode: 'native',
    argv: [host],
    result_protocol: 'hermes',
    cwd: root,
    timeout_seconds: 30,
  });
  await writeState(join(state, 'listener.json'), { runner_file: runner, delivery_mode: 'native' });
  const child = spawn(process.execPath, [resolve('cli/openrelay.mjs'), 'listen', 'watch'], {
    cwd: root,
    env: {
      HOME: root,
      OPENRELAY_CONFIG: profile,
      OPENRELAY_AUTO_UPDATE: '0',
      HOST: 'hermes',
      RESPONSE: answer,
      TRACE_FILE: trace,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  let error = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    error += chunk;
  });
  return {
    trace,
    async stop() {
      child.kill('SIGTERM');
      const [code] = await closed;
      assert.equal(code, 0, error);
    },
  };
}

async function ask(page, content, count) {
  const composer = page.locator('#main-message');
  await composer.fill(content);
  // Start at the key event, excluding Playwright's own input scheduling.
  await composer.evaluate(
    (field, { answer, count }) => {
      window.replyMs = null;
      field.addEventListener(
        'keydown',
        () => {
          const start = performance.now();
          function frame() {
            const replies = [...document.querySelectorAll('#messages .message-text')].filter(
              (row) => row.textContent === answer,
            );
            const row = replies[count - 1];
            if (row && row.checkVisibility() && row.getBoundingClientRect().height > 0)
              window.replyMs = Math.round(performance.now() - start);
            else requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        },
        { once: true, capture: true },
      );
    },
    { answer, count },
  );
  const message = await sendWithEnter(page, '#main-message');
  await page.waitForFunction(() => window.replyMs !== null);
  return { message, ms: await page.evaluate(() => window.replyMs) };
}

async function checkTurns(f, dot, trace, messages) {
  const events = (await readFile(trace, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((e) => e.method === 'session/new').length, 1);
  const prompts = events.filter((e) => e.method === 'session/prompt');
  assert.deepEqual(
    prompts.map((e) => JSON.parse(e.params.prompt[0].text.split('Incoming message: ').at(-1)).id),
    messages.map((m) => m.id),
  );
  assert.equal(prompts[0].pid, prompts[1].pid);
  assert.ok(prompts[0].params.sessionId);
  assert.equal(prompts[0].params.sessionId, prompts[1].params.sessionId);
  const db = f.app.database;
  const replies = db
    .prepare(`SELECT w.message_seq, m.id FROM delivery_turns w
    JOIN messages m ON m.id=w.reply_id JOIN deliveries d USING (message_seq,recipient_id)
    WHERE m.sender_id=? AND w.recipient_id=? AND d.acked_at IS NOT NULL AND d.settled=0 ORDER BY m.seq`)
    .all(dot, dot);
  assert.deepEqual(
    replies.map((r) => r.message_seq),
    messages.map((m) => m.seq),
  );
  const expected = messages.flatMap((m, i) => [m.id, replies[i].id]);
  const stored = db
    .prepare('SELECT id FROM messages WHERE thread_id=? ORDER BY seq')
    .all(messages[0].thread_id);
  assert.deepEqual(
    stored.map((m) => m.id),
    expected,
  );
  const visible = await f.page
    .locator('#messages .message[data-message]')
    .evaluateAll((rows) => rows.map((row) => row.dataset.message));
  assert.deepEqual(visible, expected);
}

browserTest(
  'two owner DMs to local Dot render once each and reuse the scripted Hermes ACP session',
  async (f, t) => {
    const { app, page, base, owner } = f;
    const dot = await f.api('/agents', owner.access_key, { name: 'Dot' });
    const root = await mkdtemp(join(tmpdir(), 'relay-dot-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const listener = await listen(root, base, dot);
    const ready = () =>
      t.waitFor(() => assert.equal(app.agentEvents.waiting, 1), { timeout: 15000, interval: 15 });
    try {
      await ready();
      await f.start();
      await page.locator('#new-dm').click();
      await page.locator('#dm-person').selectOption(dot.principal.id);
      await page.locator('#dm-person').press('Meta+Enter');
      await page.waitForFunction(
        () => document.querySelector('#thread-title').textContent === 'Dot',
      );
      await waitForAppIdle(page);
      const first = await ask(page, 'First question', 1);
      await ready();
      const followup = await ask(page, 'Follow-up question', 2);
      await ready();
      await waitForAppIdle(page);
      await checkTurns(f, dot.principal.id, listener.trace, [first.message, followup.message]);
      t.diagnostic(
        'Scripted Hermes, Enter to visible reply in Chromium (ms): ' +
          JSON.stringify({ first: first.ms, warm: followup.ms }),
      );
    } finally {
      await listener.stop();
    }
  },
);
