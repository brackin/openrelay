// @ts-check
// Source ZIPs have no Git metadata. Hash named build inputs and served outputs
// together, including filenames so a missing or renamed file invalidates the build.
import { createHash } from 'node:crypto';
import { globSync, readFileSync, lstatSync } from 'node:fs';

export const stamp = 'dist/server/build.sha256';
export function fingerprint(verification = false) {
  const paths = [
    'package*.json',
    'tsconfig.json',
    'config/*.json',
    'LICENSE',
    'NOTICE',
    'README.md', // npm pack automatically includes it in the source client download.
    '{web,src,server,cli,scripts,skills,docs,migrations}/**/*.{ts,js,mjs,css,sql,md,svg,py}',
    'deploy/google/README.md',
    'public/**/*.{html,js,css,md,png,svg,mjs,json,tgz,br,gz,woff2,webmanifest,txt}',
    'dist/server/worker.mjs',
  ];
  if (verification)
    paths.push(
      'tests/**/*.{mjs,js,ts,json,md}',
      'examples/**/*.{mjs,md}',
      'deploy/**/*.{mjs,sh,py,service,md}',
      'scripts/**/*.sh',
      'docs/images/*.png',
      '*.md',
      'THIRD_PARTY_NOTICES.txt',
      '.github/**/*.{md,yml,yaml}',
      '.nvmrc',
      '.oxfmtrc.json',
      '.oxlintrc.json',
      '.editorconfig',
      '.gitignore',
      '.dockerignore',
      'Dockerfile',
      'docker-compose.yml',
      'dist/cli/**/*',
      'dist/openrelay-{cli,source}.tgz',
    );
  const digest = createHash('sha256');
  for (const file of globSync(paths).sort()) {
    if (!lstatSync(file).isFile()) continue;
    const data = readFileSync(file);
    digest.update(JSON.stringify([file, data.length])).update(data);
  }
  return digest.digest('hex');
}
