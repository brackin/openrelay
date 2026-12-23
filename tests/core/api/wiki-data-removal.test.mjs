import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { openDatabase } from '../../../server/sqlite.mjs';

const wikiTables = [
  'workspace_page_sections',
  'workspace_page_access',
  'workspace_page_operations',
  'workspace_page_history',
  'workspace_page_changes',
  'workspace_page_reads',
];

test('removing the Wiki deletes its data, keeps tasks writable and leaves foreign keys intact', async () => {
  const db = openDatabase(':memory:');
  try {
    const migrations = (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort();
    const removal = '0036_remove_wiki_data.sql';
    assert.ok(migrations.includes(removal));
    for (const file of migrations.filter((f) => f < removal))
      db.exec(await readFile(`migrations/${file}`, 'utf8'));
    const now = '2026-12-01T00:00:00.000Z';
    db.exec(`INSERT INTO principals(id,name,kind) VALUES ('own','Owner','owner'),('agt','Agent','agent');
      INSERT INTO workspace_pages(id,title,created_by,updated_by,created_at,updated_at,revision) VALUES ('pg1','Plan','own','own','${now}','${now}',2);
      INSERT INTO workspace_pages(id,title,parent_id,created_by,updated_by,created_at,updated_at,revision) VALUES ('pg2','Child','pg1','own','own','${now}','${now}',1);
      INSERT INTO workspace_page_sections(page_id,id,position,heading,body) VALUES ('pg1','s1',0,'Goal','Text');
      INSERT INTO workspace_page_access(page_id,principal_id,role) VALUES ('pg1','agt','reader');
      INSERT INTO workspace_page_operations(id,actor_id,operation_key,request_hash,page_id,revision,changed,action,snapshot,created_at)
        VALUES ('op1','own','k1','h','pg1',2,1,'update','{}','${now}');
      INSERT INTO workspace_page_history(page_id,revision,operation_id,actor_id,action,snapshot,created_at) VALUES ('pg1',2,'op1','own','update','{}','${now}');
      INSERT INTO workspace_page_changes(page_id,unit_id,revision) VALUES ('pg1','s1',2);
      INSERT INTO workspace_page_reads(page_id,unit_id,principal_id,revision) VALUES ('pg1','s1','agt',2);
      INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by,page_id,section_id)
        VALUES ('tsk_linked','Linked','own',1,'${now}','${now}','own','pg1','s1'),('tsk_plain','Plain','own',1,'${now}','${now}','own',NULL,NULL);
      INSERT INTO workspace_task_access(task_id,principal_id) VALUES ('tsk_linked','agt');`);
    const before = db
      .prepare('SELECT id,title,requester_id,revision,status FROM workspace_tasks ORDER BY id')
      .all();

    db.exec(await readFile(`migrations/${removal}`, 'utf8'));

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name);
    for (const table of wikiTables) assert.ok(!tables.includes(table), `${table} was dropped`);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM workspace_pages').get().n, 0);
    assert.deepEqual(
      db
        .prepare('SELECT id,title,requester_id,revision,status FROM workspace_tasks ORDER BY id')
        .all(),
      before,
    );
    assert.deepEqual(
      {
        ...db.prepare("SELECT page_id,section_id FROM workspace_tasks WHERE id='tsk_linked'").get(),
      },
      { page_id: null, section_id: null },
    );
    assert.equal(db.prepare('SELECT COUNT(*) n FROM workspace_task_access').get().n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

    db.prepare(
      "INSERT INTO workspace_tasks(id,title,requester_id,revision,created_at,updated_at,updated_by) VALUES ('tsk_new','New','own',1,?,?,'own')",
    ).run(now, now);
    db.prepare("UPDATE workspace_tasks SET title='Renamed', revision=2 WHERE id='tsk_plain'").run();
    db.prepare(
      "INSERT INTO workspace_task_access(task_id,principal_id) VALUES ('tsk_new','agt')",
    ).run();
    db.prepare("DELETE FROM workspace_task_access WHERE task_id='tsk_new'").run();
    assert.throws(
      () => db.prepare("UPDATE workspace_tasks SET page_id='pg1' WHERE id='tsk_new'").run(),
      /FOREIGN KEY/,
    );
  } finally {
    db.close();
  }
});
