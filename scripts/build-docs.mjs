// @ts-check
// Build CLI downloads, published guides and the OpenAPI document.
// Only maintainer docs are compiled; user messages are never parsed as HTML.
import './build-cli.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import {
  documentationPages,
  documentationDownloads,
  renderDocumentationPage,
  renderMarkdownDownload,
} from './documentation.mjs';
import { writeRelease } from './build-release.mjs';

for (const [source, output, title] of documentationPages) {
  const page = renderDocumentationPage(await readFile(source, 'utf8'), { source, output, title });
  await writeFile(`public/${output}`, page);
  console.log(`Generated public/${output} from ${source}`);
}

await mkdir('public/references', { recursive: true });
for (const [source, output] of documentationDownloads) {
  await writeFile(
    `public/${output}`,
    renderMarkdownDownload(await readFile(source, 'utf8'), source),
  );
}

// The API registry imports the manifest, including on a fresh checkout.
await writeRelease();
const { spec } = await import('./openapi.mjs');
await writeFile('public/openapi.json', JSON.stringify(spec) + '\n');
console.log(
  `Generated OpenAPI v3.1 with ${Object.values(spec.paths).reduce((n, methods) => n + Object.keys(methods).length, 0)} operations.`,
);
