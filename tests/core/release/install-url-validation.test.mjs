import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const repository = resolve(import.meta.dirname, '../../..');
const token = 'agt_installer_test_private_key';

async function install(t, url) {
  const directory = await mkdtemp(join(tmpdir(), 'openrelay-install-url-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = join(directory, 'identity.json'),
    log = join(directory, 'requests.jsonl'),
    preload = join(directory, 'fetch-fixture.mjs');
  await writeFile(
    preload,
    `
import {appendFile} from 'node:fs/promises';
globalThis.fetch=async (input,options={})=>{
 const url=new URL(input),headers=new Headers(options.headers);
 await appendFile(process.env.INSTALL_TEST_REQUEST_LOG,JSON.stringify({url:url.href,method:options.method||'GET',authorized:headers.get('Authorization')==='Bearer ${token}',redirect:options.redirect})+'\\n');
 const pathname=url.pathname;
 const data=pathname.endsWith('/api/v1/me')?{principal:{id:'agt_fixture',name:'Fixture',kind:'agent'}}
  :pathname.endsWith('/api/v1/principals')?{items:[{id:'usr_fixture',kind:'owner'}]}
  :pathname.endsWith('/api/v1/messages')?{message:{id:'msg_fixture'}}:null;
 if(!data)throw Error('Unexpected installer request: '+pathname);
 return Response.json(data);
};
`,
  );
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (
      /^(OPENRELAY|AGENTGRAM|AGENTPENPAL|CODEX|CLAUDE|OPENCLAW|WORKBUDDY|CODEBUDDY|OPENCODE)_/.test(
        key,
      ) ||
      /^(https?|all)_proxy$/i.test(key) ||
      /^npm_config_/i.test(key)
    )
      delete env[key];
  Object.assign(env, {
    HOME: directory,
    PATH: '',
    NODE_USE_ENV_PROXY: '0',
    NODE_OPTIONS: '--import ' + JSON.stringify(pathToFileURL(preload).href),
    OPENRELAY_TOKEN: token,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_BUNDLED_DIRECTORY: join(repository, 'scripts'),
    OPENRELAY_BUNDLED_CLIENT: join(repository, 'scripts/agent.mjs'),
    INSTALL_TEST_REQUEST_LOG: log,
  });
  const result = await new Promise((done, reject) => {
    const child = spawn(process.execPath, [join(repository, 'scripts/install.mjs'), '--manual'], {
      env,
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(url + '\n');
  });
  const requests = await readFile(log, 'utf8').then(
    (value) =>
      value
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    (error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  assert.ok(
    !result.stdout.includes(token) && !result.stderr.includes(token),
    'The credential stays out of installer output',
  );
  return { ...result, requests, profile };
}

for (const url of [
  'http://openrelay.example',
  'https://user:password@openrelay.example',
  'https://openrelay.example?token=private',
  'https://openrelay.example#private',
  'not-a-url',
]) {
  test(
    'interactive installer rejects ' + url + ' before sending credentials',
    { timeout: 10000 },
    async (t) => {
      const result = await install(t, url);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Use the HTTPS URL of your instance/);
      assert.deepEqual(result.requests, []);
      await assert.rejects(readFile(result.profile), { code: 'ENOENT' });
    },
  );
}

for (const url of [
  'https://openrelay.example/deployment',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
  'http://[::1]:8787',
]) {
  test(
    'interactive installer preserves a valid manual connection to ' + url,
    { timeout: 10000 },
    async (t) => {
      const result = await install(t, url);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Manual receiving is selected/);
      assert.deepEqual(
        result.requests.map((request) => request.url),
        [
          url + '/api/v1/me',
          url + '/api/v1/principals',
          url + '/api/v1/me',
          url + '/api/v1/messages',
        ],
      );
      assert.ok(
        result.requests.every((request) => request.authorized && request.redirect === 'error'),
      );
      const profile = JSON.parse(await readFile(result.profile, 'utf8'));
      assert.equal(profile.url, url);
      assert.equal(profile.token, token);
      assert.equal(profile.principal_id, 'agt_fixture');
      assert.deepEqual(profile.receiving, { mode: 'manual' });
    },
  );
}
