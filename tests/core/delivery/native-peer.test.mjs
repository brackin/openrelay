import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { NativePeer, awaitResult } from '../../../scripts/listener/native-peer.mjs';

function host(t, source, jsonrpc = false) {
  const peer = new NativePeer([process.execPath, '-e', source], {
    cwd: process.cwd(),
    env: {},
    timeout: 5000,
    jsonrpc,
  });
  const events = [];
  peer.listeners.add((event) => events.push(event));
  t.after(() => peer.close());
  return { peer, events };
}

test(
  'an exited warm host drains the final response and stops descendants holding the pipes',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const { peer, events } = host(
      t,
      `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'],
      { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdin.once('data', () => {
      process.stdout.write(JSON.stringify({ id: 1, result: 'last response' }), () => process.exit(1));
    });
  `,
    );
    // Buffer even the last line until the host's exit. The descendant still owns stdout.
    peer.child.stdout.pause();
    const exit = once(peer.child, 'exit');
    const final = peer.request('last', {});
    const lost = assert.rejects(peer.request('pending', {}), /disconnected/);
    await exit;
    peer.child.stdout.resume();
    assert.ok(peer.closed, 'a dead worker cannot be reused');
    await assert.rejects(peer.request('new', {}), /disconnected/);
    assert.equal(await final, 'last response');
    await lost;
    await peer.close();
    assert.equal(peer.waiters.size, 0);
    assert.deepEqual(events, [{ type: 'native_disconnected' }]);
    // EOF can only arrive after the descendant releases its inherited stdout.
    assert.equal(peer.child.stdout.readableEnded, true);
  },
);

test(
  'a broken input pipe evicts a live warm worker without waiting for the RPC timeout',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const { peer, events } = host(
      t,
      `
    require('node:fs').closeSync(0);
    console.log(JSON.stringify({type:'ready'}));
    setInterval(() => {}, 5000);
  `,
    );
    await once(peer.lines, 'line');
    await assert.rejects(peer.request('write', {}), /disconnected/);
    await peer.close();
    assert.deepEqual(
      events.map((e) => e.type),
      ['ready', 'native_disconnected'],
    );
  },
);

test('closing a peer repeatedly cancels every pending request only once', async (t) => {
  const { peer, events } = host(t, 'process.stdin.resume()', true);
  const requests = [1, 2].map(() => assert.rejects(peer.request('wait', {}), /disconnected/));
  const closing = peer.close();
  assert.equal(peer.close(), closing);
  await Promise.resolve();
  assert.equal(peer.waiters.size, 0);
  await Promise.all([...requests, closing]);
  assert.deepEqual(events, [{ type: 'native_disconnected' }]);
});

test(
  'a live host which closes stdout is no longer a warm peer',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { peer } = host(
      t,
      `
    process.stdin.once('data', () => require('node:fs').closeSync(1));
    setInterval(() => {}, 5000);
  `,
    );
    await assert.rejects(peer.request('silent', {}), /disconnected/);
    assert.ok(peer.closed);
    await assert.rejects(
      awaitResult(peer, () => undefined, { timeout: 5000 }),
      /disconnected/,
    );
  },
);

test('a missing executable disconnects once across spawn error and close', async (t) => {
  const cwd = await tempDirectory(t, 'openrelay-missing-peer-');
  const peer = new NativePeer([join(cwd, 'missing-host')], { cwd, env: {} });
  const events = [];
  peer.listeners.add((event) => events.push(event));
  const closed = new Promise((resolve) => peer.child.once('close', resolve));
  await assert.rejects(peer.request('start', {}), /disconnected/);
  await closed;
  await peer.close();
  assert.deepEqual(events, [{ type: 'native_disconnected' }]);
});

test(
  'a refused group signal warns once without stranding a warm peer or exposing host output',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { peer, events } = host(t, 'process.stdin.resume()');
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid === -peer.child.pid)
        throw Object.assign(Error('private host diagnostic'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    const warnings = [];
    t.mock.method(process, 'emitWarning', (text) => warnings.push(text));
    const pending = assert.rejects(peer.request('wait', {}), /disconnected/);
    const exit = once(peer.child, 'exit');
    await Promise.all([peer.close(), pending, exit]);
    assert.deepEqual(events, [{ type: 'native_disconnected' }]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /cleanup failed/);
    assert.doesNotMatch(warnings[0], /private host diagnostic/);
  },
);
