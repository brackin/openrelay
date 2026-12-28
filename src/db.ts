// Synchronous typed access to the process's native SQLite connection (opened by server/sqlite.mjs).
// Rows gain their types only by passing a guard built from these checks.
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { ignoredWriteCount } from '../server/sqlite.mjs';
export { ignoreInternalWrites, tx } from '../server/sqlite.mjs';

export type Db = DatabaseSync;
type Param = SQLInputValue;
type Query = [sql: string, ...params: Param[]];
export type Row = Record<string, unknown>;
/** Checks one stored value. */
type Check<T> = (value: unknown) => value is T;
/** Checks a whole row (or a parsed JSON object). */
type Guard<T> = (row: Row) => row is Row & T;
type Checks = Record<string, Check<unknown>>;
type Checked<C extends Checks> = { [K in keyof C]: C[K] extends Check<infer T> ? T : never };

export const text = (value: unknown): value is string => typeof value === 'string';
export const num = (value: unknown): value is number => typeof value === 'number';
export const nil = (value: unknown): value is null => value === null;
export const maybe =
  <T>(check: Check<T>) =>
  (value: unknown): value is T | null =>
    value === null || check(value);
export const optional =
  <T>(check: Check<T>) =>
  (value: unknown): value is T | undefined =>
    value === undefined || check(value);
export const literal =
  <const T extends readonly (string | number)[]>(...values: T) =>
  (value: unknown): value is T[number] =>
    values.some((allowed) => allowed === value);
export const record = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A guard that checks each named column; other selected columns pass through. */
export function shape<C extends Checks>(checks: C): Guard<Checked<C>> {
  const entries = Object.entries(checks);
  return (row): row is Row & Checked<C> => entries.every(([column, check]) => check(row[column]));
}
/** Both guards must accept the row. */
export const both =
  <A, B>(first: Guard<A>, second: Guard<B>) =>
  (row: Row): row is Row & A & B =>
    first(row) && second(row);
/** The row type a guard accepts. */
export type Decoded<G> = G extends Guard<infer T> ? T : never;
/** A JSON text column, parsed without trusting its type. */
export const parseJsonColumn = (stored: string): unknown => JSON.parse(stored);
/** A plain copy of the row, with every selected column in order, once its guard accepts it. */
export function decode<T>(guard: Guard<T>, row: Row): T {
  if (!guard(row)) throw new TypeError('Stored row has an unexpected shape.');
  return { ...row };
}

// Keep a bounded set of compiled reads on the connection that prepared them.
// Every execution binds its own parameters. Writes stay short-lived so large bodies are
// never retained on a cached statement.
const reads = new WeakMap<Db, Map<string, StatementSync>>();
function statement(db: Db, sql: string) {
  // Cache read-only SELECT and WITH...SELECT queries; skip writes (including RETURNING).
  if (!/^\s*(?:SELECT|WITH)\b/i.test(sql) || /\b(?:INSERT|UPDATE|DELETE)\b/i.test(sql))
    return db.prepare(sql);
  let cache = reads.get(db);
  if (!cache) {
    cache = new Map();
    reads.set(db, cache);
  }
  const found = cache.get(sql);
  if (found) {
    // Refresh recency so hot queries stay cached ahead of one-off statements.
    cache.delete(sql);
    cache.set(sql, found);
    return found;
  }
  const result = db.prepare(sql);
  if (cache.size >= 128) {
    const oldest = cache.keys().next();
    if (oldest.value !== undefined) cache.delete(oldest.value);
  }
  cache.set(sql, result);
  return result;
}

/** The first row, or null when there is none. */
export function one<T>(db: Db, guard: Guard<T>, ...[sql, ...params]: Query): T | null {
  const row = statement(db, sql).get(...params);
  return row === undefined ? null : decode(guard, row);
}
export function many<T>(db: Db, guard: Guard<T>, ...[sql, ...params]: Query): T[] {
  return statement(db, sql)
    .all(...params)
    .map((row) => decode(guard, row));
}
/** Rows that go straight into a response unchanged, as plain objects. */
export function rows(db: Db, sql: string, ...params: Param[]): Row[] {
  return statement(db, sql)
    .all(...params)
    .map((row) => ({ ...row }));
}
export function exists(db: Db, sql: string, ...params: Param[]): boolean {
  return statement(db, sql).get(...params) !== undefined;
}
/** The number a `SELECT COUNT(*) AS n` query selects. */
export function count(db: Db, sql: string, ...params: Param[]): number {
  return one(db, shape({ n: num }), sql, ...params)?.n ?? 0;
}
/** Runs one write and returns the number of rows it changed. */
export function run(db: Db, sql: string, ...params: Param[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

// Reuse only the last read of a costly aggregate, per connection. Callers must
// authorize first and include the viewer and all scope IDs in the arguments.
// total_changes covers local writes (including triggers), data_version other
// connections. Never publish a result from a transaction that can roll back.
export function lastSummary<A extends (string | undefined)[], T>(read: (db: Db, ...args: A) => T) {
  const previous = new WeakMap<Db, { version: string; args: A; value: T }>();
  return (db: Db, ...args: A): T => {
    if (db.isTransaction) return read(db, ...args);
    const row = statement(
      db,
      'SELECT total_changes() AS changes, data_version AS data FROM pragma_data_version',
    ).get();
    if (!row || typeof row.changes !== 'number' || typeof row.data !== 'number')
      return read(db, ...args);
    const version = `${row.changes - ignoredWriteCount(db)}/${row.data}`;
    const cached = previous.get(db);
    if (
      cached?.version === version &&
      args.length === cached.args.length &&
      args.every((arg, i) => arg === cached.args[i])
    )
      return cached.value;
    const value = read(db, ...args);
    previous.set(db, { version, args, value });
    return value;
  };
}
