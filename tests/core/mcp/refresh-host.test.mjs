import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { refreshGrant } from '../../../examples/shared/oauth-refresh.mjs';
import { simultaneous } from '../replay/simultaneous.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';

test('host copies share one refresh and refuse to replay a token after a lost response', async (t) => {
  const path = join(await tempDirectory(t, 'relay-grant-'), 'local-grant');
  let pair = { refresh_token: 'first', access_token: 'old' };
  let requests = 0;
  const host = {
    load: async () => pair,
    save: async (next) => {
      pair = next;
    },
    exchange: async (token) => {
      requests++;
      if (token === 'second') throw Error('lost response');
      return { refresh_token: 'second', access_token: 'new' };
    },
  };
  const [left, right] = await simultaneous(t)(() => refreshGrant(path, 'first', host));
  assert.deepEqual(left, right);
  assert.equal(left.access_token, 'new');
  assert.equal(requests, 1);
  await assert.rejects(refreshGrant(path, 'second', host), /lost response/);
  await assert.rejects(refreshGrant(path, 'second', host), /Reconnect/);
  assert.equal(requests, 2);
});
