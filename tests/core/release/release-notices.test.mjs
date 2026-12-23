import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { packageFiles } from '../../../scripts/client-files.mjs';

const read = (name) => readFile(name, 'utf8');

test('each CLI archive carries the upstream permission and an independent package identity', async () => {
  const license = await read('LICENSE');
  const notice = await read('NOTICE');
  assert.match(license, /Copyright \(c\) 2026 AgentPeerChat contributors/);
  assert.match(notice, /github.com\/AgenticsWorks\/AgentPeerChat/);
  for (const [file, name] of [
    ['openrelay-cli.tgz', 'openrelay-cli'],
    ['openrelay-source.tgz', 'openrelay'],
    ['openrelay-previous-cli.tgz', 'relay-chat-cli'],
    ['openrelay-legacy-cli.tgz', '@agenticsworks/agentpeerchat'],
    ['openrelay-legacy-source.tgz', 'agentpeerchat'],
    ['openrelay-previous-source.tgz', 'relay-workspace'],
  ]) {
    const files = packageFiles(await readFile('public/' + file));
    const manifest = JSON.parse(files.get('package.json').bytes.toString('utf8'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.private, true);
    assert.equal(files.get('LICENSE').bytes.toString('utf8'), license);
    assert.equal(files.get('NOTICE').bytes.toString('utf8'), notice);
    assert.doesNotMatch(JSON.stringify(manifest.repository ?? ''), /AgenticsWorks/i);
    assert.ok(manifest.bin.openrelay);
    if (!name.startsWith('openrelay')) assert.ok(manifest.bin.agentpeerchat);
    if (name === 'relay-chat-cli')
      assert.equal(manifest.bin['relay-chat'], manifest.bin.agentpeerchat);
    if (file.endsWith('-source.tgz'))
      assert.equal(files.get('README.md').bytes.toString('utf8'), await read('README.md'));
  }
});

test('standalone clients include the full MIT license without a package', async () => {
  const license = (await read('LICENSE')).trim();
  for (const name of [
    'install',
    'openrelay',
    'openrelay-runtime',
    'agentpeerchat',
    'agentgram',
    'agentpenpal',
    'agentpeerchat-runtime',
    'agentgram-runtime',
    'agentpenpal-runtime',
  ]) {
    const body = await read('public/' + name + '.mjs');
    assert.ok(body.includes(license), name);
    assert.ok(body.startsWith('#!/usr/bin/env node'), name);
  }
});

test('server dependency notices track installed versions and license terms', async () => {
  const notice = await read('THIRD_PARTY_NOTICES.txt');
  for (const [name, file] of [
    ['@block65/webcrypto-web-push', 'LICENSE.md'],
    ['@modelcontextprotocol/core', 'LICENSE'],
    ['@modelcontextprotocol/server', 'LICENSE'],
    ['uint8array-extras', 'license'],
    ['zod', 'LICENSE'],
  ]) {
    const dir = 'node_modules/' + name + '/';
    const pkg = JSON.parse(await read(dir + 'package.json'));
    assert.ok(notice.includes(name + '@' + pkg.version), name);
    assert.ok(notice.includes((await read(dir + file)).replaceAll('\r\n', '\n').trim()), file);
  }
  for (const file of ['Inter-LICENSE.txt', 'Unicode-LICENSE.txt']) {
    assert.ok(notice.includes('public/' + file), file);
    assert.ok((await read('public/' + file)).length > 100, file);
  }
});
