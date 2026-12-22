/* The conversation list shows how many messages each member sent. Counting them walked every
   message the member ever sent; this index answers each count from one conversation's rows.
   The list now reads threads.message_count, which every new message increments, so recount it
   once here to be exact for older history too. */
CREATE INDEX messages_thread_sender ON messages(thread_id, sender_id);

UPDATE threads SET message_count = (SELECT COUNT(*) FROM messages m WHERE m.thread_id = threads.id);
