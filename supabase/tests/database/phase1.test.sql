begin;
select plan(11);

select has_table('public', 'seat_allocations', 'seat allocation authority exists');
select col_is_pk('public', 'seat_allocations', 'seat_id', 'one current allocation per seat is enforced by the primary key');
select has_function('public', 'reserve_seats', array['uuid', 'uuid[]', 'text', 'text'], 'reservation transaction exists');
select has_function('public', 'expire_stale_orders', array[]::text[], 'expiry transaction exists');
select has_function('public', 'get_public_seat_map', array['uuid'], 'sanitized read function exists');
select ok((select relrowsecurity from pg_catalog.pg_class where oid = 'public.orders'::regclass), 'orders RLS is enabled');
select ok((select relrowsecurity from pg_catalog.pg_class where oid = 'public.tickets'::regclass), 'tickets RLS is enabled');
select ok((select relrowsecurity from pg_catalog.pg_class where oid = 'public.seat_allocations'::regclass), 'allocations RLS is enabled');
select ok(not has_function_privilege('anon', 'public.cancel_pending_order(uuid,text)', 'EXECUTE'), 'anonymous users cannot directly cancel orders');
select ok(not has_function_privilege('authenticated', 'public.cancel_pending_order(uuid,text)', 'EXECUTE'), 'authenticated users cannot directly cancel orders');
select ok(has_function_privilege('service_role', 'public.cancel_pending_order(uuid,text)', 'EXECUTE'), 'service role can cancel orders through the edge function');

select * from finish();
rollback;
