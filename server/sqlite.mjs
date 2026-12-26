// @ts-check
// The process's one native SQLite connection: open, migrate, and run synchronous transactions.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Opens the database. Only one server process may use a database file. */
export function openDatabase(/** @type {string} */ path) {
  const database = new DatabaseSync(path, { timeout: 5000 });
  database.exec(
    'PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;',
  );
  return database;
}

/**
 * Runs fn under BEGIN IMMEDIATE: commit on return, roll back on throw. fn must be synchronous;
 * never await inside it.
 * @template T
 * @param {DatabaseSync} database
 * @param {() => T} fn
 * @returns {T}
 */
export function tx(database, fn) {
  const nested = database.isTransaction;
  database.exec(nested ? 'SAVEPOINT nested_write' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec(nested ? 'RELEASE nested_write' : 'COMMIT');
    return result;
  } catch (error) {
    database.exec(nested ? 'ROLLBACK TO nested_write; RELEASE nested_write' : 'ROLLBACK');
    throw error;
  }
}

// Outbox bookkeeping and agent check-in timestamps don't affect cached summaries.
// Count only direct changes so trigger writes still invalidate them. The shared symbol
// lets the unbundled dispatchers and bundled worker use the same connection counter.
const IGNORED_WRITES = Symbol.for('openrelay.ignoredWrites');
/** @param {DatabaseSync} database @param {number} changes */
export function ignoreInternalWrites(database, changes) {
  if (changes > 0) {
    const target = /** @type {any} */ (database);
    target[IGNORED_WRITES] = (target[IGNORED_WRITES] ?? 0) + changes;
  }
}
/** @param {DatabaseSync} database @returns {number} */
export function ignoredWriteCount(database) {
  return /** @type {any} */ (database)[IGNORED_WRITES] ?? 0;
}

/** Applies each numbered migration once, recording it in the legacy agentgram_migrations ledger. */
export function migrate(/** @type {DatabaseSync} */ database, /** @type {string} */ directory) {
  database.exec(
    "CREATE TABLE IF NOT EXISTS agentgram_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
  );
  const applied = database.prepare('SELECT 1 FROM agentgram_migrations WHERE name = ?');
  for (const name of readdirSync(directory)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort()) {
    if (applied.get(name)) continue;
    const sql = readFileSync(join(directory, name), 'utf8');
    tx(database, () => {
      database.exec(sql);
      database.prepare('INSERT INTO agentgram_migrations(name) VALUES (?)').run(name);
    });
  }
}
