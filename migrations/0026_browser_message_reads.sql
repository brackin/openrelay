/* Human-visible unread state is separate from agent reads, delivery ACKs and
   topic context markers. Old markers cannot establish which bodies were seen. */
CREATE TABLE browser_message_reads (
  message_seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (message_seq, principal_id)
);
CREATE INDEX browser_message_reads_principal ON browser_message_reads(principal_id);
