/* Soft-archive retired agents: hides them from active lists and frees their
   display name while preserving every past message, attribution, and receipt. */
ALTER TABLE principals ADD COLUMN archived_at TEXT;
