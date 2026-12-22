import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: "export {queryReader,refuse} from './src/validation.ts';export {z} from 'zod/v4';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'error',
});
const { queryReader, refuse, z } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);

test('query transforms run once per request and values cannot leak between requests', () => {
  let calls = 0;
  const read = queryReader(
    z.object({
      label: z.string().transform((s) => {
        calls++;
        return s.toUpperCase();
      }),
    }),
  );
  assert.deepEqual(read(new URLSearchParams('label=first&ignored=1')), { label: 'FIRST' });
  assert.deepEqual(read(new URLSearchParams('label=second')), { label: 'SECOND' });
  assert.equal(calls, 2);
});

test('duplicate and invalid query fields retain precedence around an identity check', () => {
  const read = queryReader(
    z.object({
      order: refuse(z.enum(['asc', 'desc']), { code: 'bad_order', message: 'Invalid order.' }),
      size: refuse(
        z.string(),
        { code: 'bad_size', message: 'Invalid size.' },
        { code: 'repeated_size', message: 'Size given twice.' },
      ).optional(),
    }),
  );
  const params = new URLSearchParams('order=bad&size=2&size=3');
  assert.throws(() => read(params), { code: 'bad_order', status: 400 });
  const wrongIdentity = () => {
    throw new Error('Wrong identity');
  };
  assert.throws(() => read(params, wrongIdentity), { code: 'repeated_size', status: 400 });
  params.delete('size');
  assert.throws(() => read(params, wrongIdentity), /Wrong identity/);
  assert.throws(() => read(new URLSearchParams('order=asc&size=2&size=3')), {
    code: 'repeated_size',
  });
  assert.deepEqual(read(new URLSearchParams('order=desc')), { order: 'desc' });
});
