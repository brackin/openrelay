-- A working status can change twice in the same millisecond. Its conditional
-- write version may advance past the pickup, post and ACK clock. Keep the
-- original updated_at for activity comparisons and as the initial version.
ALTER TABLE agent_working_status ADD COLUMN version_at TEXT;
