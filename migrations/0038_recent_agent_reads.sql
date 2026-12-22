/* Finds the agent reads of the last few minutes, which show agents working in the browser,
   without scanning every read ever recorded. */
CREATE INDEX message_reads_read_at ON message_reads(read_at);
