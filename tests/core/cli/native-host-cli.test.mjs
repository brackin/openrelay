import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, writeFile, readFile, stat, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { workspaceTurn } from '../../../scripts/shared/private-state.mjs';
import { NativeRuntime } from '../../../scripts/listener/native-runtime.mjs';
import { hostCliTurn } from '../../../scripts/listener/native-host-cli.mjs';

test('native listeners serialize turns in a shared checkout and release it after failure', async (t) => {
  const { root } = await fixture(t, 'opencode');
  const run = (work) => workspaceTurn(root, undefined, work);
  await assert.rejects(
    run(async () => {
      throw Error('host failed');
    }),
    /host failed/,
  );

  let active = 0;
  const work = async () => {
    active++;
    assert.equal(active, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
  };
  const alias = join(root, 'checkout-alias');
  await symlink(root, alias, 'dir');
  await Promise.all([run(work), workspaceTurn(alias, undefined, work), run(work)]);
  assert.equal(active, 0);
});

async function fixture(t, host) {
  const root = await realpath(await tempDirectory(t, 'openrelay-host-'));
  const cli = join(root, 'host');
  await writeFile(
    cli,
    `#!${process.execPath}\nimport fs from 'node:fs';if(process.argv[2]==='acp')process.exit(2);const args=process.argv.slice(2),value=flag=>args[args.indexOf(flag)+1];let prompt='';for await(const chunk of process.stdin)prompt+=chunk;fs.writeFileSync(process.env.ARGS_FILE,JSON.stringify({args,cwd:process.cwd(),pwd:process.env.PWD}));if(process.env.WAIT==='1')await new Promise(r=>setTimeout(r,10000));if(process.env.FAIL==='1'){console.log(JSON.stringify({type:'error',error:{message:'provider failed'}}));process.exit(0);}if(args[0]==='run'){const id=value('--session')||'session_exact';console.log(JSON.stringify({type:'step_start',sessionID:id,part:{}}));console.log(JSON.stringify({type:'text',sessionID:id,part:{text:'Compared the current supplier quotes.'}}));console.log(JSON.stringify({type:'step_finish',sessionID:id,part:{reason:'stop'}}));}else{const input=value('--message-file');fs.writeFileSync(process.env.INPUT_MODE,String(fs.statSync(input).mode&511));console.log(JSON.stringify({payloads:[{text:fs.readFileSync(input,'utf8')}],meta:{aborted:false,stopReason:'stop',agentMeta:{sessionId:value('--session-id')}}}));}\n`,
    { mode: 0o700 },
  );
  const states = [];
  return {
    root,
    states,
    runner: { argv: [cli], cwd: root, result_protocol: host, timeout_seconds: 10 },
    env: { ...process.env, ARGS_FILE: join(root, 'args.json'), INPUT_MODE: join(root, 'mode') },
    save: async (state) => states.push(structuredClone(state)),
  };
}
test(
  'an exited one-shot host delivers its result while a helper still owns stdout',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t, 'hermes');
    const groups = [];
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL') groups.push(-pid);
      return kill(pid, signal);
    });
    await writeFile(
      f.runner.argv[0],
      `#!${process.execPath}
      import { spawn } from 'node:child_process';
      spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'],
        { stdio: ['ignore', 'inherit', 'inherit'] }).unref();
      console.log(JSON.stringify({ type: 'result', exit_code: 0,
        session_id: String(process.pid), text: 'x'.repeat(262144) }));
      `,
    );
    const answer = await hostCliTurn({ ...f, prompt: 'task' });
    assert.equal(answer, 'x'.repeat(262144));
    assert.deepEqual(groups, [Number(f.states[0].native_id)]);
  },
);

test('OpenClaw removes the private prompt when saving the running checkpoint fails', async (t) => {
  const f = await fixture(t, 'openclaw');
  const checkpoint = {
    save: async () => {
      throw Error('checkpoint unavailable');
    },
  };
  await assert.rejects(
    hostCliTurn({ ...f, prompt: 'Private request', checkpoint }),
    /checkpoint unavailable/,
  );
  assert.deepEqual(await readdir(join(f.root, 'inputs')), []);
  await assert.rejects(stat(f.env.ARGS_FILE), { code: 'ENOENT' });
});

for (const host of ['opencode', 'openclaw'])
  test(
    host +
      ' resumes only its exact native session and keeps incoming text out of process arguments',
    async (t) => {
      const f = await fixture(t, host),
        prompt = 'Private peer request';
      await hostCliTurn({ ...f, prompt });
      const binding = f.states.at(-1);
      assert.ok(binding.native_id);
      await hostCliTurn({ ...f, prompt, binding });
      const invocation = JSON.parse(await readFile(join(f.root, 'args.json'), 'utf8'));
      assert.equal(invocation.cwd, f.root);
      assert.equal(invocation.pwd, f.root);
      assert.ok(invocation.args.includes(binding.native_id));
      assert.ok(!invocation.args.includes(prompt));
      if (host === 'openclaw') {
        assert.equal(await readFile(join(f.root, 'mode'), 'utf8'), '384');
        const input = invocation.args[invocation.args.indexOf('--message-file') + 1];
        await assert.rejects(stat(input), { code: 'ENOENT' });
      }
    },
  );
test('zero-exit provider errors and interrupted acceptance never become successful work', async (t) => {
  const f = await fixture(t, 'opencode');
  await assert.rejects(
    hostCliTurn({ ...f, prompt: 'task', env: { ...f.env, FAIL: '1' } }),
    /failed/,
  );
  await assert.rejects(
    hostCliTurn({ ...f, prompt: 'task', checkpoint: { phase: 'running' } }),
    /interrupted/,
  );
});

test('closing a receiver cancels an in-flight host turn before another lease can process it', async (t) => {
  const f = await fixture(t, 'opencode');
  const engine = new NativeRuntime({
    ...f,
    env: { ...f.env, WAIT: '1' },
    identity: { url: 'https://instance.test', principal_id: 'agt_host' },
  });
  const work = engine.run({
    message: { id: 'msg_current', thread_id: 'thr_current' },
    thread: { id: 'thr_current' },
    checkpoint: { save: async () => {} },
  });
  work.catch(() => {});
  for (let n = 0; n < 100; n++) {
    try {
      await stat(join(f.root, 'args.json'));
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 10));
  }
  await engine.close();
  await assert.rejects(work, /failed/);
});

test('native host sees the recipient identity and clears a previous voice on reset', async (t) => {
  const f = await fixture(t, 'openclaw');
  const engine = new NativeRuntime({
    ...f,
    identity: { url: 'https://instance.test', principal_id: 'agt_jo', token: 'private-key' },
  });
  t.after(() => engine.close());
  const receive = (agent_instructions) =>
    engine.run({
      recipientName: 'Jo',
      message: { id: 'msg_current', thread_id: 'thr_current', content: 'Who wants to go first?' },
      thread: { id: 'thr_current' },
      checkpoint: { save: async () => {} },
      coordination: { instructions: 'Shared guidance.', agent_instructions },
    });
  const prompt = await receive({ version: 1, instructions: '', voice: 'Lead with a number.' });
  assert.match(prompt, /"id":"agt_jo","name":"Jo"/);
  assert.match(prompt, /Lead with a number/);
  assert.match(prompt, /open group questions/);
  assert.match(prompt, /\[openrelay:no-reply\]/);
  assert.doesNotMatch(prompt, /private-key/);
  const cleared = await receive({ version: 2, instructions: '' });
  assert.doesNotMatch(cleared, /Lead with a number/);
  assert.match(cleared, /clearing missing fields/);
});
