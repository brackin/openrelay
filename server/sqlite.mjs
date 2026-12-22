// @ts-check
// The process's one native SQLite connection: open, migrate, and run synchronous transactions.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Opens the database. Only one server process may use a database file. */
export function openDatabase(/** @type {string} */ path) {
  const database = new DatabaseSync(path, { timeout: 5000 });
  database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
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
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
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
