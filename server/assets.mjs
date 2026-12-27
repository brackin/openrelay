// @ts-check
// Allowlisted static public asset server: precompressed Brotli/gzip negotiation and content-ETag caching.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** @type {Record<string, string>} */
const types = {
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.tgz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.md': 'text/plain; charset=utf-8',
};

// Nested files are limited to generated JS/CSS bundles and maintained public
// references/avatars. Never serve arbitrary folders or configuration files.
const GENERATED_ASSET = /^assets\/[a-z0-9-]{1,80}\.[a-f0-9]{12}\.(?:js|css)$/;
const SERVED_ASSETS = [
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
  GENERATED_ASSET,
  /^avatars\/(?:dots|grok|muse)\.svg$/,
  /^references\/(?:automation|identity-persistence|installation|messaging|command-line|http|tasks)\.md$/,
];
const notFound = () => new Response('Not found.', { status: 404 });

// Prefer Brotli on a tie. Explicit refusals override a wildcard, and an older
// build can fall back to its next available encoding without compressing on demand.
const variants = [
  { encoding: 'br', suffix: '.br' },
  { encoding: 'gzip', suffix: '.gz' },
];

/** @param {string | null} header */
function acceptedVariants(header) {
  if (!header) return [];
  const weights = new Map();
  for (const part of header.split(',')) {
    const match =
      /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(
        part,
      );
    if (match) weights.set(match[1].toLowerCase(), Number(match[2] ?? 1));
  }
  /** @param {string} encoding */
  const score = (encoding) => weights.get(encoding) ?? weights.get('*') ?? 0;
  return variants
    .filter(
      ({ encoding }) => score(encoding) > 0 && score(encoding) >= (weights.get('identity') ?? 0),
    )
    .sort((a, b) => score(b.encoding) - score(a.encoding));
}

/** @param {string} path @param {string | null} header */
async function readAsset(path, header) {
  for (const { encoding, suffix } of acceptedVariants(header)) {
    try {
      return { bytes: await readFile(path + suffix), encoding };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { bytes: await readFile(path), encoding: undefined };
}

// A compressing proxy may weaken the tag or add an encoding suffix; both name the same bytes.
/** @param {string | null} header @param {string} etag */
const etagMatches = (header, etag) =>
  header?.split(',').some(
    (tag) =>
      tag
        .trim()
        .replace(/^W\//, '')
        .replace(/-(?:gzip|zstd|br)"$/, '"') === etag,
  );

// Content-hashed bundles never change under one name, so browsers keep them. Everything
// else revalidates with a content ETag: an unchanged file costs a 304, not a download.
/**
 * @param {Request} request @param {Buffer} bytes
 * @param {{ type: string, immutable: boolean, encoding?: string }} kind
 */
function assetResponse(request, bytes, { type, immutable, encoding }) {
  const etag = '"' + createHash('sha256').update(bytes).digest('base64url').slice(0, 27) + '"';
  const headers = {
    'Content-Type': type,
    ...(immutable ? { Vary: 'Accept-Encoding' } : {}),
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: etag,
  };
  if (etagMatches(request.headers.get('If-None-Match'), etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : bytes, { headers });
}

/** @param {Request} request @param {string} assetsDirectory */
export async function serveAsset(request, assetsDirectory) {
  if (!['GET', 'HEAD'].includes(request.method))
    return new Response('Method not allowed.', { status: 405 });
  const pathname = new URL(request.url).pathname;
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!SERVED_ASSETS.some((pattern) => pattern.test(name))) return notFound();
  const filename = name.includes('.') ? name : name + '.html';
  const extension = filename.slice(filename.lastIndexOf('.'));
  if (!types[extension]) return notFound();
  try {
    const path = join(assetsDirectory, filename);
    const immutable = GENERATED_ASSET.test(name);
    const kind = { type: types[extension], immutable };
    const { bytes, encoding } = await readAsset(
      path,
      immutable ? request.headers.get('Accept-Encoding') : null,
    );
    return assetResponse(request, bytes, { ...kind, encoding });
  } catch (error) {
    if (['ENOENT', 'EISDIR'].includes(error.code)) return notFound();
    throw error;
  }
}
