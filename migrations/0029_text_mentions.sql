/* Optional presentation metadata binds inline labels to stable identities.
   Existing message bodies, recipient lists, reply links and hashes stay intact. */
ALTER TABLE messages ADD COLUMN text_mentions TEXT NOT NULL DEFAULT '[]';
