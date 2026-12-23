import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDatabase, tx } from '../../../server/sqlite.mjs';

function database(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}
const plain = (rows) => rows.map((row) => ({ ...row }));

test('the connection enforces foreign keys', (t) => {
  const db = database(t);
  db.exec(
    'CREATE TABLE items(id INTEGER PRIMARY KEY); CREATE TABLE history(item_id INTEGER REFERENCES items(id));',
  );
  assert.throws(() => db.prepare('INSERT INTO history VALUES(999)').run(), /FOREIGN KEY/);
});

test('a transaction commits every write, including trigger changes, or none of them', (t) => {
  const db = database(t);
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, title TEXT UNIQUE);
    CREATE TABLE history(item_id INTEGER REFERENCES items(id), title TEXT);
    CREATE TRIGGER item_created AFTER INSERT ON items BEGIN INSERT INTO history VALUES(new.id,new.title); END;`);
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
    directory = await mkdtemp(join(tmpdir(), 'openrelay-migration-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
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
