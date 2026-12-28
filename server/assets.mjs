// @ts-check
// Allowlisted static public asset server: precompressed Brotli/gzip negotiation and content-ETag caching.
import { hash } from 'node:crypto';
import { open } from 'node:fs/promises';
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
  if (!header) return { compressed: [], allowIdentity: true };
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
  const identity = weights.get('identity');
  const compressed = variants
    .filter(({ encoding }) => score(encoding) > 0 && score(encoding) >= (identity ?? 0))
    .sort((a, b) => score(b.encoding) - score(a.encoding));
  return { compressed, allowIdentity: (identity ?? weights.get('*')) !== 0 };
}

/** @param {string} path @param {string | null} header */
async function openAsset(path, header) {
  const { compressed, allowIdentity } = acceptedVariants(header);
  for (const { encoding, suffix } of compressed) {
    try {
      return { file: await open(path + suffix), path: path + suffix, encoding };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  // Open the original first so a missing bundle still gets a 404.
  return { file: await open(path), path, encoding: undefined, refused: !allowIdentity };
}

// A compressing proxy may weaken the tag or add an encoding suffix; both name the same bytes.
/** @param {string | null} header @param {string} etag */
const etagMatches = (header, etag) =>
  header === '*' ||
  header?.split(',').some((tag) => {
    const value = tag.trim().replace(/^W\//, '');
    return value === etag || value.replace(/-(?:gzip|zstd|br)"$/, '"') === etag;
  });

// Keep only validators, scoped to this server. Check the opened variant so a
// replacement at the same path cannot mix one file's metadata with another's bytes.
/** @typedef {Map<string, string>} Validators */
/**
 * @param {Request} request @param {Awaited<ReturnType<typeof openAsset>>} variant
 * @param {Validators} validators
 */
async function readAsset(request, { file, path }, validators) {
  const condition = request.headers.get('If-None-Match');
  // An unconditional GET always needs the body. Start it alongside the metadata read.
  const [stat, body] = await Promise.all([
    file.stat({ bigint: true }),
    request.method === 'GET' && !condition ? file.readFile() : null,
  ]);
  const version = [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
  const cached = !body && validators.get(version);
  if (cached && (request.method === 'HEAD' || etagMatches(condition, cached)))
    return { etag: cached, bytes: null, size: stat.size };

  const bytes = body ?? (await file.readFile());
  const etag = '"' + hash('sha256', bytes, 'base64url').slice(0, 27) + '"';
  validators.set(version, etag);
  if (validators.size > 128) {
    const oldest = validators.keys().next();
    if (!oldest.done) validators.delete(oldest.value);
  }
  return { etag, bytes, size: bytes.byteLength };
}

/**
 * @param {Request} request @param {Awaited<ReturnType<typeof readAsset>>} asset
 * @param {{ type: string, immutable: boolean, encoding?: string }} kind
 */
function assetResponse(request, { etag, bytes, size }, { type, immutable, encoding }) {
  const headers = {
    'Content-Type': type,
    ...(immutable ? { Vary: 'Accept-Encoding' } : {}),
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: etag,
  };
  if (etagMatches(request.headers.get('If-None-Match'), etag))
    return new Response(null, { status: 304, headers });
  if (request.method === 'HEAD')
    return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
  return new Response(bytes, { headers });
}

/** @param {string} assetsDirectory */
export function publicAssets(assetsDirectory) {
  /** @type {Validators} */
  const validators = new Map();
  return {
    fetch: (/** @type {Request} */ request) => serveAsset(request, assetsDirectory, validators),
  };
}

/** @param {Request} request @param {string} assetsDirectory @param {Validators} validators */
async function serveAsset(request, assetsDirectory, validators) {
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
    const variant = await openAsset(
      path,
      immutable ? request.headers.get('Accept-Encoding') : null,
    );
    try {
      if (variant.refused)
        return new Response(null, { status: 406, headers: { Vary: 'Accept-Encoding' } });
      const asset = await readAsset(request, variant, validators);
      return assetResponse(request, asset, { ...kind, encoding: variant.encoding });
    } finally {
      await variant.file.close();
    }
  } catch (error) {
    if (['ENOENT', 'EISDIR'].includes(error.code)) return notFound();
    throw error;
  }
}
