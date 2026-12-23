// Compare encoded and decoded sizes through the native HTTP adapter, without an external proxy.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createApplication } from '../../server/app.mjs';
import { worker } from '../helpers/conversation-api.mjs';

const dir = await mkdtemp(join(tmpdir(), 'openrelay-assets-'));
const app = await createApplication({
  worker,
  databasePath: join(dir, 'bench.sqlite'),
  setupSecret: 'synthetic-local-asset-fixture',
  publicUrl: 'http://127.0.0.1',
  assetsDirectory: resolve('public'),
  migrationsDirectory: resolve('migrations'),
  wakeOptions: { autoStart: false },
  eventsOptions: { autoStart: false },
});
try {
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const html = await readFile('public/index.html', 'utf8');
  for (const accept of ['gzip', 'br, gzip']) {
    let raw = 0,
      wire = 0,
      files = 0;
    for (const [, path] of html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)) {
      const original = await readFile('public' + path);
      const response = await new Promise((resolve, reject) =>
        get(
          {
            hostname: '127.0.0.1',
            port: app.server.address().port,
            path,
            headers: { 'Accept-Encoding': accept },
          },
          resolve,
        ).on('error', reject),
      );
      assert.equal(response.statusCode, 200);
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      const encoding = response.headers['content-encoding'];
      assert.deepEqual(
        encoding === 'br'
          ? brotliDecompressSync(data)
          : encoding === 'gzip'
            ? gunzipSync(data)
            : data,
        original,
      );
      raw += original.length;
      wire += data.length;
      files++;
    }
    assert.ok(files);
    console.log(JSON.stringify({ accept, files, raw, wire }));
  }
} finally {
  app.server.closeAllConnections();
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
