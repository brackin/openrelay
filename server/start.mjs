// @ts-check
// Local startup handles .dev.vars. Managed services supply their own environment.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerURL = new URL('../dist/server/worker.mjs', import.meta.url);
const root = new URL('../', import.meta.url);
const local = process.argv.includes('--local');

if (local && Number(process.versions.node.split('.')[0]) < 24) {
  console.error('OpenRelay server needs Node.js 24. Check node --version in this terminal.');
  process.exit(1);
}
if (!existsSync(workerURL)) {
  console.error(
    'Server build missing. From the source folder run npm ci and npm run build:server, or extract the complete server archive.',
  );
  process.exit(1);
}
const envFile = process.env.OPENRELAY_ENV_FILE
  ? resolve(process.env.OPENRELAY_ENV_FILE)
  : '.dev.vars';
if (local) {
  if (process.env.OPENRELAY_ENV_FILE) process.env.OPENRELAY_ENV_FILE = envFile;
  // Use the installation's workspace even when the launcher was called from a different folder.
  process.chdir(fileURLToPath(root));
  await import('../scripts/setup-local.mjs');
  process.loadEnvFile(envFile);
  const secret = process.env.SETUP_SECRET ?? '';
  if (
    secret.length < 24 ||
    secret.length > 512 ||
    secret.trim() !== secret ||
    /[\r\n]/.test(secret)
  ) {
    console.error(
      `Check SETUP_SECRET in ${envFile} and your environment. Use 24–512 characters on one line without surrounding spaces. Existing files were left intact.`,
    );
    process.exit(1);
  }
}

// The build type-checks this entry point before the worker bundle exists.
const { default: worker } = await import(workerURL.href);
const { createApplication } = await import('./app.mjs');

// A retired setting must never silently open a different workspace.
for (const key of ['DATABASE', 'PUBLIC_URL']) {
  if (process.env['AGENTPEERCHAT_' + key] && !process.env['OPENRELAY_' + key])
    throw Error('Rename AGENTPEERCHAT_' + key + ' to OPENRELAY_' + key + ' before starting.');
}
const databasePath =
  process.env.OPENRELAY_DATABASE ??
  process.env.AGENTGRAM_DATABASE ??
  (existsSync('data/agentgram.sqlite') ? 'data/agentgram.sqlite' : 'data/openrelay.sqlite');
const port = Number(process.env.PORT ?? 3000),
  host = process.env.HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be 1–65535.');
const publicUrl =
  process.env.OPENRELAY_PUBLIC_URL ??
  process.env.AGENTGRAM_PUBLIC_URL ??
  `http://127.0.0.1:${port}`;
// The release is installed beside the launcher. A service's working directory
// may point at persistent data instead. Source checkouts have no release manifest.
function packagedRevision() {
  const path = new URL('../release-manifest.json', import.meta.url);
  if (!existsSync(path)) return;
  const { revision } = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision))
    throw new Error('Invalid revision in release-manifest.json.');
  return revision;
}
const application = await createApplication({
  releaseRevision: packagedRevision(),
  worker,
  databasePath,
  setupSecret: process.env.SETUP_SECRET,
  publicUrl,
  assetsDirectory: fileURLToPath(new URL('../public/', import.meta.url)),
  migrationsDirectory: fileURLToPath(new URL('../migrations/', import.meta.url)),
});
application.server.once('error', (error) => {
  if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EADDRINUSE' || !local) throw error;
  console.error(
    `Port ${port} is in use. Check for a running server first. For a separate workspace, set PORT in its own .dev.vars and update OPENRELAY_PUBLIC_URL if configured.`,
  );
  process.exitCode = 1;
  void application.close();
});
application.server.listen(port, host, () => {
  console.log(`OpenRelay server ready at ${publicUrl} (persistent SQLite).`);
  if (local) {
    const initialized = application.database
      .prepare("SELECT 1 FROM principals WHERE kind='owner'")
      .get();
    console.log(
      initialized
        ? 'Open ' + new URL('/', publicUrl).href + ' to resume your workspace.'
        : 'Create your workspace at ' +
            new URL('/manage.html', publicUrl).href +
            ` using SETUP_SECRET from ${envFile}.`,
    );
  }
});
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    const timer = setTimeout(() => process.exit(1), 10000);
    timer.unref();
    await application.close();
    clearTimeout(timer);
    process.exit(0);
  });
