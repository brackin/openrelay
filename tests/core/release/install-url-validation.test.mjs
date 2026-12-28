import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliEnv, runCli } from '../../helpers/cli.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

const repository = resolve(import.meta.dirname, '../../..');
const token = 'agt_installer_test_private_key';

async function install(t, url, firstStatus = 0) {
  const directory = await tempDirectory(t, 'openrelay-install-url-');
  const profile = join(directory, 'identity.json'),
    log = join(directory, 'requests.jsonl'),
    preload = join(directory, 'fetch-fixture.mjs');
  await writeFile(
    preload,
    `
import {appendFile} from 'node:fs/promises';
let firstStatus = process.argv[1].endsWith('install.mjs') ? ${firstStatus} : 0;
globalThis.fetch=async (input,options={})=>{
 const url=new URL(input),headers=new Headers(options.headers);
 await appendFile(process.env.INSTALL_TEST_REQUEST_LOG,JSON.stringify({url:url.href,method:options.method||'GET',authorized:headers.get('Authorization')==='Bearer ${token}',redirect:options.redirect})+'\\n');
 const pathname=url.pathname;
 if (firstStatus) {
   const status = firstStatus;
   firstStatus = 0;
   return Response.json({error:{message:headers.get('Authorization')}},{status});
 }
 const data=pathname.endsWith('/api/v1/me')?{principal:{id:'agt_fixture',name:'Fixture',kind:'agent'}}
  :pathname.endsWith('/api/v1/principals')?{items:[{id:'usr_fixture',kind:'owner'}]}
  :pathname.endsWith('/api/v1/messages')?{message:{id:'msg_fixture'}}:null;
 if(!data)throw Error('Unexpected installer request: '+pathname);
 return Response.json(data);
};
`,
  );
  const env = cliEnv(directory);
  for (const key of Object.keys(env))
    if (
      /^(CODEX|CLAUDE|OPENCLAW|OPENCODE|npm_config)_/i.test(key) ||
      /^(https?|all)_proxy$/i.test(key)
    )
      delete env[key];
  Object.assign(env, {
    PATH: '',
    NODE_OPTIONS: '--import ' + JSON.stringify(pathToFileURL(preload).href),
    OPENRELAY_TOKEN: token,
    OPENRELAY_CONFIG: profile,
    OPENRELAY_BUNDLED_DIRECTORY: join(repository, 'scripts'),
    OPENRELAY_BUNDLED_CLIENT: join(repository, 'scripts/agent.mjs'),
    INSTALL_TEST_REQUEST_LOG: log,
  });
  const result = await runCli(
    ['--manual'],
    join(repository, 'scripts/install.mjs'),
    env,
    url + '\n',
  );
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

test('interactive setup retries an unavailable instance but stops at a rejected key', async (t) => {
  const url = 'https://openrelay.example';
  const recovered = await install(t, url, 503);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(
    recovered.requests.map((request) => new URL(request.url).pathname),
    ['/api/v1/me', '/api/v1/me', '/api/v1/principals', '/api/v1/me'],
  );
  const denied = await install(t, url, 401);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /access key is invalid/);
  assert.equal(denied.requests.length, 1);
  await assert.rejects(readFile(denied.profile), { code: 'ENOENT' });
});

test('damaged connection instructions are refused without printing the key or a stack trace', async (t) => {
  const root = await tempDirectory(t, 'openrelay-install-input-');
  const installer = join(repository, 'scripts/install.mjs');
  const result = await runCli(['--from-stdin'], installer, cliEnv(root), `"${token}" oops`);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, 'Connection instructions are not valid JSON. Copy them again.\n');
});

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
        [url + '/api/v1/me', url + '/api/v1/principals', url + '/api/v1/me'],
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
