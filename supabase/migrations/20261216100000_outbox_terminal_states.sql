-- Terminal outbox states. Kept in its own migration: a new enum value cannot be used
-- in the transaction that adds it.
--   DEAD      retries exhausted or permanently rejected; needs an operator.
--   CANCELLED nothing left to deliver (e.g. the order was refunded before the send).
alter type public.outbox_status add value if not exists 'DEAD';
alter type public.outbox_status add value if not exists 'CANCELLED';
