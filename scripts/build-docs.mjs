// @ts-check
// Docs build: runs build-cli and openapi, then renders maintainer Markdown to public/*.html.
// Only maintainer docs are compiled; user messages are never parsed as HTML.
import './build-cli.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import {
  documentationPages,
  documentationDownloads,
  renderDocumentationPage,
  renderMarkdownDownload,
} from './documentation.mjs';
import { spec } from './openapi.mjs';
import { writeRelease } from './build-release.mjs';

for (const [source, output, title] of documentationPages) {
  const page = renderDocumentationPage(await readFile(source, 'utf8'), { source, output, title });
  await writeFile(`public/${output}`, page);
  console.log(`Generated public/${output} from ${source}`);
}

await writeFile('public/openapi.json', JSON.stringify(spec, null, 2) + '\n');
console.log(
  `Generated OpenAPI v3.1 with ${Object.values(spec.paths).reduce((n, methods) => n + Object.keys(methods).length, 0)} operations.`,
);

await mkdir('public/references', { recursive: true });
for (const [source, output] of documentationDownloads) {
  await writeFile(
    `public/${output}`,
    renderMarkdownDownload(await readFile(source, 'utf8'), source),
  );
}

// Last, once every download is in public/: the release description and its checksums.
await writeRelease();
