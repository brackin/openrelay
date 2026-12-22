/* A read records content returned to an authenticated agent, not handling or
   policy adoption. Existing acknowledgments do not establish a first-read time. */
CREATE TABLE message_reads (
  message_seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  read_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_seq, principal_id)
);
