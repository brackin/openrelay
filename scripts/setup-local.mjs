// @ts-check
// Runs from an unpacked server as well as a source tree. Use only Node built-ins.
import { randomBytes } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';

const file = '.dev.vars';
try {
  // Exclusive creation keeps a second setup process from replacing the first secret.
  await writeFile(file, 'SETUP_SECRET=' + randomBytes(32).toString('hex') + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  console.log(
    'Created .dev.vars. For first setup, open it privately and copy only the value after SETUP_SECRET=.',
  );
} catch (error) {
  if (error.code !== 'EEXIST' || !(await stat(file)).isFile()) throw error;
  console.log('Using your existing .dev.vars. No changes made.');
}
