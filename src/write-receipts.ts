// Never cache a secret-bearing response or use a receipt as authorization.
// A repeat of a one-time write reports the earlier commit without replaying it.
import { one, run, shape, text, maybe, type Db } from './db';
import { hash, fail, sameRequest } from './security';
import type { SignedIn } from './operations';

type Receipt = {
  actor: string;
  operation: string;
  key: string;
  body: unknown;
  resource?: string | null;
};
export function reserve(db: Db, { actor, operation, key, body, resource = null }: Receipt) {
  if (!key.trim() || key.length > 160)
    fail(400, 'invalid_field', 'Provide a nonempty operation key of up to 160 characters.');
  const params = [actor, operation, hash(key)];
  const digest = hash(JSON.stringify(body ?? null));
  if (
    run(
      db,
      'INSERT INTO write_receipts(actor,operation,request_key,request_hash,resource) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING',
      ...params,
      digest,
      resource,
    )
  )
    return null;
  const prior = one(
    db,
    shape({ request_hash: text, resource: maybe(text) }),
    'SELECT request_hash,resource FROM write_receipts WHERE actor=? AND operation=? AND request_key=?',
    ...params,
  );
  if (!prior) throw Error('Missing write receipt');
  sameRequest(prior, digest, 'This operation key already identifies a different request.');
  return prior;
}

export function beginWrite(c: SignedIn, body: unknown, resource: string | null = null) {
  const key = c.request.headers.get('Idempotency-Key');
  if (key === null) return null;
  const prior = reserve(c.env.DB, {
    actor: c.p.id,
    operation: c.request.method + ' ' + c.path,
    key,
    body,
    resource,
  });
  if (prior && resource === null)
    fail(
      409,
      'operation_applied',
      'This operation already committed. Reload the current state before making a new change.',
    );
  return prior;
}
export function checkVersion(request: Request, current: string | number) {
  const expected = request.headers.get('If-Match');
  if (expected !== null && expected !== String(current) && expected !== '"' + current + '"')
    fail(409, 'version_conflict', 'This item changed. Refresh it before trying again.');
}
