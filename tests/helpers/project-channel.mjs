// Opt into a second room only for tests that exercise separate conversations.
// A fixed custom channel ID lets fixtures also seed large histories with SQL.
export function seedProjectChannel(db) {
  db.exec(`
    INSERT INTO threads(id,title,created_by,kind)
      SELECT 'thr_channel_projects','Projects',id,'group' FROM principals WHERE kind='owner';
    INSERT INTO custom_channels(thread_id,name_key,creation_key,request_hash)
      VALUES('thr_channel_projects','projects','fixture-channel','fixture');
    INSERT INTO thread_members(thread_id,principal_id)
      SELECT 'thr_channel_projects',id FROM principals WHERE active=1;
  `);
}
