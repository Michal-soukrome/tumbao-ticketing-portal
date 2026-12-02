begin;
select plan(9);

insert into public.orders (id, event_id, order_number, session_id_hash, access_token_hash, currency, expires_at)
values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'TEST-REFUND-1', 'session', 'token', 'CZK', now() + interval '1 hour'),
  ('10000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'TEST-REFUND-2', 'session', 'token', 'CZK', now() + interval '1 hour');

insert into public.tickets (id, order_id, seat_id, ticket_code, qr_token)
select '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', id, 'TEST-REFUND-TICKET', 'TEST-REFUND-QR'
from public.seats order by id limit 1;

insert into public.payment_attempts (id, order_id, provider, amount_minor, currency)
values ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'gopay', 99000, 'CZK');

insert into public.refunds (id, order_id, payment_attempt_id, provider, amount_minor, currency)
values ('40000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'gopay', 99000, 'CZK');

insert into public.refunds (id, order_id, provider, amount_minor, currency)
values ('40000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', 'gopay', 99000, 'CZK');

select lives_ok(
  $$insert into public.refund_tickets values ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001')$$,
  'a refund can reference its own ticket'
);
select throws_ok(
  $$insert into public.refund_tickets values ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001')$$,
  '23505', null, 'the same ticket cannot be linked twice to one refund'
);
select throws_ok(
  $$insert into public.refund_tickets values ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002')$$,
  '23503', null, 'a refund cannot be linked to a different order'
);
select throws_ok(
  $$insert into public.refund_tickets values ('40000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002')$$,
  '23503', null, 'a refund cannot reference another order ticket'
);
select throws_ok(
  $$insert into public.refunds (order_id, payment_attempt_id, provider, amount_minor, currency) values ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000001', 'gopay', 99000, 'CZK')$$,
  '23503', null, 'a refund cannot reference another order payment'
);
select throws_ok(
  $$insert into public.refunds (order_id, payment_attempt_id, provider, amount_minor, currency) values ('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'comgate', 99000, 'CZK')$$,
  '23503', null, 'a refund cannot reference a different provider payment'
);
select is((select status::text from public.tickets where id = '20000000-0000-4000-8000-000000000001'), 'VALID', 'linking a requested refund does not void the ticket');
select ok((select relrowsecurity from pg_catalog.pg_class where oid = 'public.refund_tickets'::regclass), 'refund links have RLS enabled');
select ok(not has_table_privilege('anon', 'public.refund_tickets', 'SELECT') and not has_table_privilege('authenticated', 'public.refund_tickets', 'SELECT'), 'refund links are not readable by browser roles');

select * from finish();
rollback;
