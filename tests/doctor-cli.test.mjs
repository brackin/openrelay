import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const execute = promisify(execFile);
test('source, copied-source, detached and packaged doctor report the active client without mutating anything', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-doctor-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const preload = join(directory, 'fetch.mjs'),
    log = join(directory, 'requests.jsonl');
  await writeFile(
    preload,
    `
    import {appendFile} from 'node:fs/promises';
    globalThis.fetch=async (url,options={})=>{
      const request=new Request(url,options),path=new URL(request.url).pathname;
      await appendFile(process.env.OPENRELAY_DOCTOR_LOG,JSON.stringify({method:request.method,path})+'\\n');
      if(request.method!=='GET')throw Error('Doctor attempted a mutation');
      if(new URL(request.url).origin!=='https://doctor.example.test')throw Error('Unexpected origin');
      const responses={
        '/api/v1/me':{principal:{id:'agt_fixture',name:'Fixture Agent',kind:'agent'}},
        '/api/v1/status':{version:${JSON.stringify(pkg.version)}},
        '/api/v1/probe':{agent:{id:'agt_fixture'},pending:true},
        '/api/v1/receiver/wake':{supported:true,configured:true,wake_webhook:{provider:'grokbot',state:'accepted',last_accepted_at:'2026-11-19T00:00:00.000Z'},verification:null}
      };
      if(!responses[path])throw Error('Unexpected endpoint');
      return Response.json(responses[path]);
    };
  `,
  );
  const standalone = join(directory, 'renamed-client.mjs'),
    packageDirectory = join(directory, 'package');
  await mkdir(packageDirectory);
  const bundling = {
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    define: { __OPENRELAY_CLIENT_VERSION__: JSON.stringify(pkg.version) },
  };
  await build({ ...bundling, entryPoints: ['scripts/agent.mjs'], outfile: standalone });
  await cp(standalone, join(packageDirectory, 'client.mjs'));
  await build({
    ...bundling,
    entryPoints: ['cli/openrelay.mjs'],
    outfile: join(packageDirectory, 'openrelay.mjs'),
  });
  await writeFile(
    join(packageDirectory, 'package.json'),
    JSON.stringify({ name: 'openrelay-cli', type: 'module', version: pkg.version }),
  );
  const copiedDirectory = join(directory, 'source-copy');
  await cp('scripts', copiedDirectory, { recursive: true });
  const copiedClient = join(copiedDirectory, 'openrelay.mjs');
  await cp(join(copiedDirectory, 'agent.mjs'), copiedClient);
  await writeFile(
    join(copiedDirectory, 'openrelay-client.json'),
    JSON.stringify({ version: pkg.version }),
  );
  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: '0',
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
    OPENRELAY_DOCTOR_LOG: log,
  };
  for (const name of Object.keys(env))
    if (/^AGENT(PEERCHAT|GRAM|PENPAL)_/.test(name)) delete env[name];
  env.OPENRELAY_TOKEN = 'private-fixture-token';
  env.OPENRELAY_URL = 'https://doctor.example.test';
  for (const [entry, distribution] of [
    ['scripts/agent.mjs', 'source'],
    ['cli/openrelay.mjs', 'source'],
    [standalone, 'standalone'],
    [join(packageDirectory, 'openrelay.mjs'), 'package'],
    [copiedClient, 'standalone'],
  ]) {
    await writeFile(log, '');
    const { stdout, stderr } = await execute(process.execPath, [resolve(entry), 'doctor'], {
      env,
      timeout: 15000,
    });
    const report = JSON.parse(stdout);
    assert.equal(report.client.version, pkg.version, entry);
    assert.equal(report.client.distribution, distribution, entry);
    assert.equal(report.server.version, pkg.version);
    assert.equal(report.client.update_available, false);
    assert.equal(report.connected, true);
    assert.equal(report.receiving.verified, false);
    assert.equal(report.wake.last_accepted_at, '2026-11-19T00:00:00.000Z');
    assert.equal(report.wake.processing_verified, false);
    assert.ok(!stdout.includes(directory));
    assert.doesNotMatch(stdout + stderr, /private-fixture-token/);
    // doctor sends its four reads together, so they can reach the server in any order.
    assert.deepEqual(
      (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map(JSON.parse)
        .sort((a, b) => a.path.localeCompare(b.path)),
      ['/me', '/probe', '/receiver/wake', '/status'].map((path) => ({
        method: 'GET',
        path: '/api/v1' + path,
      })),
    );
  }
  // Older source copies without metadata remain usable instead of breaking every command at import.
  await rm(join(copiedDirectory, 'openrelay-client.json'));
  const { stdout } = await execute(process.execPath, [copiedClient, 'doctor'], {
    env,
    timeout: 15000,
  });
  const report = JSON.parse(stdout);
  assert.equal(report.connected, true);
  assert.equal(report.client.version, null);
  assert.equal(report.client.update_available, null);
});
