// Exercise the same bundle as the packaged server. Build once before running focused tests.
import { hash as digest } from 'node:crypto';
export { default as worker } from '../../dist/server/worker.mjs';
export const hash = (value) => digest('sha256', value);
