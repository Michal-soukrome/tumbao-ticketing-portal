-- Removes TEST orders and everything hanging off them. It never touches events, price_categories,
-- seats, admin_users, auth users or app_flags. Run it in a transaction; as shipped it ends with
-- ROLLBACK, so the first run is a dry run that only reports what WOULD be deleted.
--
-- A test order is one whose customer_email matches the pattern below AND that was created after the
-- given time. Use a dedicated test address with plus-tagging (for example name+tumbaotest@example.com)
-- for every test purchase, and nothing else will ever match.
--
-- Safety guards (the script aborts instead of deleting):
--   * no matching orders at all                    - probably a typo in the pattern
--   * more than 100 matching orders                - pattern too broad
--   * any matching order paid in Stripe LIVE mode  - a real payment: refund it in Stripe instead
--
-- Stripe side: sandbox data is separate and harmless. Audit rows in admin_audit_log are kept on purpose.
begin;

create temp table cleanup_params on commit drop as
  select '%+tumbaotest@%'::text as email_pattern,                 -- EDIT: your test address pattern
         timestamptz '2026-12-17 00:00:00+00' as created_after;    -- EDIT: start of the test period

create temp table cleanup_orders on commit drop as
  select o.id, o.order_number, o.status
    from public.orders o, cleanup_params p
   where o.customer_email ilike p.email_pattern and o.created_at >= p.created_after;

do $$
declare
  v_count integer;
  v_live integer;
begin
  select count(*) into v_count from cleanup_orders;
  if v_count = 0 then raise exception 'CLEANUP_ABORTED: no order matches the pattern'; end if;
  if v_count > 100 then raise exception 'CLEANUP_ABORTED: % orders match, pattern too broad', v_count; end if;
  select count(*) into v_live
    from public.payment_events e join public.payment_attempts a on a.id = e.payment_attempt_id
   where a.order_id in (select id from cleanup_orders) and e.metadata #>> '{provider,livemode}' = 'true';  -- finalize_payment stores the adapter metadata under "provider"
  if v_live > 0 then raise exception 'CLEANUP_ABORTED: % payment event(s) were made in LIVE mode', v_live; end if;
end $$;

-- What would be removed.
select status, count(*) as orders from cleanup_orders group by 1 order by 1;
select (select count(*) from public.tickets where order_id in (select id from cleanup_orders)) as tickets,
       (select count(*) from public.seat_allocations where order_id in (select id from cleanup_orders)) as seat_allocations,
       (select count(*) from public.payment_attempts where order_id in (select id from cleanup_orders)) as payment_attempts,
       (select count(*) from public.refunds where order_id in (select id from cleanup_orders)) as refunds,
       (select count(*) from public.email_outbox where order_id in (select id from cleanup_orders)) as email_outbox;

-- Children first (these tables have no ON DELETE CASCADE); orders then cascades to
-- order_seats, seat_allocations and payment_attempts, which frees the seats again.
delete from public.refund_tickets where order_id in (select id from cleanup_orders);
delete from public.refunds where order_id in (select id from cleanup_orders);
delete from public.payment_events
 where payment_attempt_id in (select id from public.payment_attempts where order_id in (select id from cleanup_orders));
delete from public.email_outbox where order_id in (select id from cleanup_orders);
delete from public.tickets where order_id in (select id from cleanup_orders);
delete from public.orders where id in (select id from cleanup_orders);

-- Proof that configuration is intact and nothing of the test remains.
select (select count(*) from public.orders where id in (select id from cleanup_orders)) as test_orders_left,
       (select count(*) from public.events) as events,
       (select count(*) from public.price_categories) as price_categories,
       (select count(*) from public.seats) as seats,
       (select count(*) from public.admin_users) as admin_users;

rollback;  -- DRY RUN. After reading the output above, change this line to COMMIT and run it again.
