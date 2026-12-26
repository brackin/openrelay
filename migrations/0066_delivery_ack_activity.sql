-- Seek the last agent ACK without walking newer automatic settlements.
-- Keep mailbox totals covered. Pending deliveries have their own index from 0001.
DROP INDEX deliveries_recipient_ack;
CREATE INDEX deliveries_recipient_settled_ack ON deliveries(recipient_id, settled, acked_at);
