// Synchronous typed access to the process's native SQLite connection (opened by server/sqlite.mjs).
// Rows gain their types only by passing a guard built from these checks.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
export { tx } from '../server/sqlite.mjs';

export type Db = DatabaseSync;
type Param = SQLInputValue;
export type Row = Record<string, unknown>;
/** Checks one stored value. */
export type Check<T> = (value: unknown) => value is T;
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

/** The first row, or null when there is none. */
export function one<T>(db: Db, guard: Guard<T>, sql: string, ...params: Param[]): T | null {
  const row = db.prepare(sql).get(...params);
  return row === undefined ? null : decode(guard, row);
}
export function many<T>(db: Db, guard: Guard<T>, sql: string, ...params: Param[]): T[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => decode(guard, row));
}
/** Rows that go straight into a response unchanged, as plain objects. */
export function rows(db: Db, sql: string, ...params: Param[]): Row[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => ({ ...row }));
}
export function exists(db: Db, sql: string, ...params: Param[]): boolean {
  return db.prepare(sql).get(...params) !== undefined;
}
/** The number a `SELECT COUNT(*) AS n` query selects. */
export function count(db: Db, sql: string, ...params: Param[]): number {
  return one(db, shape({ n: num }), sql, ...params)?.n ?? 0;
}
/** Runs one write and returns the number of rows it changed. */
export function run(db: Db, sql: string, ...params: Param[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}
