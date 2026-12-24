// @ts-check
// Runs from an unpacked server as well as a source tree. Use only Node built-ins.
import { randomBytes } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const file = process.env.OPENRELAY_ENV_FILE || '.dev.vars';
const parent = dirname(file);
if (parent && parent !== '.') await mkdir(parent, { recursive: true, mode: 0o700 });
try {
  // Exclusive creation keeps a second setup process from replacing the first secret.
  await writeFile(file, 'SETUP_SECRET=' + randomBytes(32).toString('hex') + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log(
    `Created ${file}. For first setup, open it privately and copy the value after SETUP_SECRET=.`,
  );
} catch (error) {
  if (error.code !== 'EEXIST' || !(await stat(file)).isFile()) throw error;
  console.log(`Using your existing ${file}. No changes made.`);
}
