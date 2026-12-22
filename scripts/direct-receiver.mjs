// @ts-check
// Verify a signed hint before scheduling a mailbox read. Only the server can supply work.
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
/** @param {import('node:http').IncomingMessage} req */
async function readHint(req) {
  req.setTimeout(3000, () => req.destroy());
  // Count and authenticate the original bytes, then decode the whole body once.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
/** @param {import('node:http').IncomingMessage} req @param {Buffer} raw @param {string} key */
function signed(req, raw, key) {
  const signature =
    req.headers['x-openrelay-signature'] ?? req.headers['x-agentpeerchat-signature'];
  const expected = createHmac('sha256', key).update(raw).digest();
  return (
    typeof signature === 'string' &&
    /^[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(expected, Buffer.from(signature, 'hex'))
  );
}
function addressed(data, recipient) {
  const now = Date.now();
  return (
    data.recipient_id === recipient &&
    Number.isSafeInteger(data.expires_at) &&
    data.expires_at >= now &&
    data.expires_at <= now + 90000 &&
    /^msg_[A-Za-z0-9_]+$/.test(data.message?.id || '')
  );
}
function workOnce(onWork) {
  const seen = new Set();
  return (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > 2048) seen.delete(seen.keys().next().value);
    void Promise.resolve()
      .then(onWork)
      .catch(() => seen.delete(id));
  };
}

/** @param {import('node:http').IncomingMessage} req */
function isHint(req) {
  return (
    req.method === 'POST' && ['/openrelay/direct', '/agentpeerchat/direct'].includes(req.url || '')
  );
}
/**
 * @param {{port:number,env:NodeJS.ProcessEnv,probe:string,healthPath:string,key:string,
 * identity:import('./native-runtime.mjs').Identity,onWork:()=>unknown}} options
 */
export async function listenForHints({ port, env, probe, healthPath, key, identity, onWork }) {
  const notify = workOnce(onWork);
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === healthPath) {
        res
          .writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
          .end(probe);
        return;
      }
      if (!isHint(req)) {
        res.writeHead(404).end();
        return;
      }

      const raw = await readHint(req);
      if (raw === null) {
        res.writeHead(413).end();
        return;
      }
      if (!signed(req, raw, key)) {
        res.writeHead(403).end();
        return;
      }
      const data = JSON.parse(raw.toString('utf8'));
      if (!addressed(data, identity.principal_id)) {
        res.writeHead(403).end();
        return;
      }
      // Never pass a direct message body to the host. It must read its own mailbox.
      notify(data.message.id);
      res.writeHead(202).end();
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  server.maxConnections = 32;
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, env.OPENRELAY_DIRECT_BIND || '127.0.0.1', () => ok(undefined));
  });
  return server;
}
