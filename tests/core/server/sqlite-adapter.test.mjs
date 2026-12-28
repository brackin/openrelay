import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ignoreInternalWrites, migrate, openDatabase, tx } from '../../../server/sqlite.mjs';
import { tempDirectory } from '../../helpers/temp-directory.mjs';
import { importSource } from '../../../scripts/build/source-bundle.mjs';

const { rows, lastSummary } = await importSource("export {rows, lastSummary} from './src/db.ts';");

function database(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}
const plain = (rows) => rows.map((row) => ({ ...row }));

test('transactions enforce foreign keys and roll back failed writes and triggers', (t) => {
  const db = database(t);
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT UNIQUE);
    CREATE TABLE history(item_id INTEGER REFERENCES items(id), title TEXT);
    CREATE TRIGGER item_created AFTER INSERT ON items BEGIN INSERT INTO history VALUES(new.id,new.title); END;`);
  assert.throws(() => db.prepare('INSERT INTO history(item_id) VALUES(999)').run(), /FOREIGN KEY/);
  const ids = tx(db, () => [
    db.prepare("INSERT INTO items(title) VALUES ('One') RETURNING id").get().id,
    db.prepare("INSERT INTO items(title) VALUES ('Two') RETURNING id").get().id,
  ]);
  assert.deepEqual(ids, [1, 2]);
  assert.throws(
    () =>
      tx(db, () => {
        db.prepare("INSERT INTO items(title) VALUES ('Three')").run();
        db.prepare("INSERT INTO items(title) VALUES ('One')").run();
      }),
    /UNIQUE/,
  );
  assert.throws(
    () =>
      tx(db, () => {
        db.prepare("INSERT INTO items(title) VALUES ('Four')").run();
        throw new Error('checked after the write');
      }),
    /checked after the write/,
  );
  assert.deepEqual(plain(db.prepare('SELECT title FROM items ORDER BY id').all()), [
    { title: 'One' },
    { title: 'Two' },
  ]);
  assert.deepEqual(plain(db.prepare('SELECT title FROM history ORDER BY item_id').all()), [
    { title: 'One' },
    { title: 'Two' },
  ]);
  assert.equal(db.isTransaction, false);
});

test('64-bit rowids never break later reads', (t) => {
  const db = database(t);
  db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT);');
  db.prepare("INSERT INTO items VALUES(9007199254740993,'Wide')").run();
  assert.equal(db.prepare('SELECT 1 AS value').get().value, 1);
  assert.equal(db.prepare('SELECT CAST(id AS TEXT) AS id FROM items').get().id, '9007199254740993');
  assert.equal(db.prepare("UPDATE items SET title='Updated'").run().changes, 1);
});

test('failed migrations roll back both schema and ledger, then retry without replaying applied migrations', async (t) => {
  const db = database(t),
    directory = await tempDirectory(t, 'openrelay-migration-contract-');
  await writeFile(
    join(directory, '0001_initial.sql'),
    "CREATE TABLE items(id INTEGER PRIMARY KEY,title TEXT); INSERT INTO items VALUES(1,'Preserved');",
  );
  await writeFile(
    join(directory, '0002_revision.sql'),
    'ALTER TABLE items ADD COLUMN revision INTEGER DEFAULT 1; INSERT INTO missing_table VALUES(1);',
  );
  assert.throws(() => migrate(db, directory), /missing_table/);
  assert.deepEqual(plain(db.prepare('SELECT * FROM items').all()), [{ id: 1, title: 'Preserved' }]);
  assert.deepEqual(plain(db.prepare('SELECT name FROM agentgram_migrations ORDER BY name').all()), [
    { name: '0001_initial.sql' },
  ]);
  await writeFile(
    join(directory, '0002_revision.sql'),
    'ALTER TABLE items ADD COLUMN revision INTEGER DEFAULT 1;',
  );
  migrate(db, directory);
  migrate(db, directory);
  assert.deepEqual(plain(db.prepare('SELECT * FROM items').all()), [
    { id: 1, title: 'Preserved', revision: 1 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agentgram_migrations').get().n, 2);
});

test('compiled reads are bounded, rebind every value and belong to one connection', (t) => {
  const a = database(t),
    b = database(t);
  const prepare = a.prepare.bind(a);
  let count = 0;
  const sql = 'SELECT ? AS viewer, ? AS topic';
  a.prepare = (query) => {
    if (query === sql) count++;
    return prepare(query);
  };
  assert.deepEqual(rows(a, sql, 'one', 'private'), [{ viewer: 'one', topic: 'private' }]);
  assert.deepEqual(rows(a, sql, 'two'), [{ viewer: 'two', topic: null }]);
  assert.equal(count, 1);
  assert.deepEqual(rows(b, sql, 'other'), [{ viewer: 'other', topic: null }]);
  for (let n = 0; n < 128; n++) rows(a, 'SELECT ' + n);
  rows(a, sql);
  assert.equal(count, 2);
});

test('summary reuse stops at scope changes, transactions, local and external writes', async (t) => {
  const dir = await tempDirectory(t, 'openrelay-summary-');
  const file = join(dir, 'shared.sqlite');
  const db = openDatabase(file),
    other = openDatabase(file);
  t.after(() => {
    other.close();
    db.close();
  });
  db.exec('CREATE TABLE counts(n); INSERT INTO counts VALUES(1); CREATE TABLE outbox(n)');
  let reads = 0;
  const read = lastSummary((conn, viewer, topic) => {
    reads++;
    return [viewer, topic, rows(conn, 'SELECT n FROM counts')[0].n];
  });
  assert.deepEqual(read(db, 'a'), ['a', undefined, 1]);
  read(db, 'a');
  const queued = db.prepare('INSERT INTO outbox VALUES(1)').run();
  ignoreInternalWrites(db, Number(queued.changes));
  read(db, 'a');
  assert.equal(reads, 1, 'internal outbox writes keep the summary warm');
  assert.deepEqual(read(db, 'b', 'topic'), ['b', 'topic', 1]);
  assert.deepEqual(read(db, 'b'), ['b', undefined, 1]);
  read(other, 'b');
  assert.equal(reads, 4);
  db.exec('UPDATE counts SET n=2');
  assert.equal(read(db, 'b')[2], 2);
  assert.throws(
    () =>
      tx(db, () => {
        db.exec('UPDATE counts SET n=3');
        assert.equal(read(db, 'b')[2], 3);
        throw new Error('roll back');
      }),
    /roll back/,
  );
  assert.equal(read(db, 'b')[2], 2);
  other.exec('UPDATE counts SET n=4');
  assert.equal(read(db, 'b')[2], 4);
});
