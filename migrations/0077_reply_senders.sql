-- Keep lookups by parent and let a claim seek the recipient's own replies
-- without loading every other sender's replies to the same message.
DROP INDEX messages_replies;
CREATE INDEX messages_replies ON messages(reply_to, sender_id) WHERE reply_to IS NOT NULL;
