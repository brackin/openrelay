// Loaded with --import only in the CLI subprocess. Keep all requests inside the test worker.
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../../server/sqlite.mjs';

const root = process.env.OPENRELAY_TEST_ROOT;
const { default: worker } = await import(pathToFileURL(join(root, 'worker.mjs')).href);
const db = openDatabase(join(root, 'messages.sqlite'));
process.on('exit', () => db.close());

globalThis.fetch = async (url, options = {}) => {
  const request = new Request(url, options);
  if (!request.url.startsWith(process.env.OPENRELAY_TEST_ORIGIN + '/api/v1/'))
    throw new Error('Unexpected fixture destination');
  const { pathname: path, search: query } = new URL(request.url);
  const record = {
    method: request.method,
    path,
    query,
    key: request.headers.get('Idempotency-Key'),
    body: options.body ? JSON.parse(options.body) : null,
  };
  await appendFile(join(root, 'requests.jsonl'), JSON.stringify(record) + '\n');
  const response = await worker.fetch(request, { DB: db });
  if (process.env.OPENRELAY_TEST_LOSE_RESPONSE === '1' && request.method !== 'GET' && response.ok)
    throw new Error('Fixture connection lost after commit');
  return response;
};
