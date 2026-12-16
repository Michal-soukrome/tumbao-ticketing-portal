-- ONE-OFF cleanup of the eight legacy demo orders (owner-confirmed internal tests, no real customers,
-- no real payments, no refunds). Gate: needs a verified G1 backup AND a separate explicit approval.
--
-- Targets exactly the order numbers listed in legacy_params below and nothing else. As shipped the script
-- is a DRY RUN: it ends with ROLLBACK. To execute, change the last line to COMMIT after reading the output.
--
-- Aborts (nothing deleted) unless ALL of these hold, evaluated inside the transaction with the order rows locked:
--   * exactly 8 orders found, all PAID
--   * exactly 28 tickets, 12 of them CHECKED_IN, none VOID, and no tickets of those orders on other terms
--   * exactly 28 seat allocations for these orders, all SOLD (no HELD), and exactly 28 order_seats rows
--   * NO payment_attempts, payment_events, refunds or refund_tickets for these orders (any such record would
--     mean a provider was involved: stop and investigate instead of deleting)
--
-- Removes, children first: refund_tickets, refunds, payment_events (all expected empty), email_outbox,
-- tickets, then the orders (ON DELETE CASCADE removes order_seats, seat_allocations = the seats become
-- AVAILABLE again, and payment_attempts). It never touches events, price_categories, seats, admin_users,
-- auth users, app_flags, admin_audit_log or the order_seq sequence (next order number is unchanged).
--
-- After the deletes the script proves that configuration and unrelated records are unchanged (row hashes),
-- that exactly the expected rows disappeared, and that the freed seats have no allocation. Any mismatch raises
-- an exception, so a COMMIT run cannot commit a wrong result.
begin;

create temp table legacy_params on commit drop as
  select array['TUM-2026-00006','TUM-2026-00010','TUM-2026-00016','TUM-2026-00018',
               'TUM-2026-00025','TUM-2026-00026','TUM-2026-00027','TUM-2026-00028']::text[] as order_numbers,
         8 as expected_orders, 28 as expected_tickets, 12 as expected_checked_in, 28 as expected_sold;

-- Lock the target orders so nothing changes underneath us (lock order: orders first, as everywhere else).
create temp table legacy_orders on commit drop as
  select o.id, o.order_number, o.status
    from public.orders o, legacy_params p
   where o.order_number = any (p.order_numbers)
   order by o.id
     for update of o;

create temp table legacy_seats on commit drop as
  select os.seat_id from public.order_seats os where os.order_id in (select id from legacy_orders);

-- Baseline of everything that must not change (counts + content hashes; no personal data is output).
create temp table legacy_before on commit drop as
  select
    (select count(*) from public.orders)                                                        as orders_all,
    (select count(*) from public.tickets)                                                       as tickets_all,
    (select count(*) from public.tickets where status = 'CHECKED_IN')                           as checked_in_all,
    (select count(*) from public.order_seats)                                                   as order_seats_all,
    (select count(*) from public.seat_allocations where status = 'SOLD')                        as sold_all,
    (select count(*) from public.seat_allocations where status = 'HELD')                        as held_all,
    (select count(*) from public.payment_attempts)                                              as attempts_all,
    (select count(*) from public.payment_events)                                                as events_pay_all,
    (select count(*) from public.refunds)                                                       as refunds_all,
    (select count(*) from public.admin_audit_log)                                               as audit_all,
    (select count(*) from public.seats)                                                         as seats_all,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.events t)            as events_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.price_categories t)  as prices_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.seats t)             as seats_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.admin_users t)       as admins_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.orders t
       where t.id not in (select id from legacy_orders))                                        as other_orders_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.seat_id), '')) from public.seat_allocations t
       where t.order_id not in (select id from legacy_orders))                                  as other_alloc_hash,
    (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.tickets t
       where t.order_id not in (select id from legacy_orders))                                  as other_tickets_hash,
    (select last_value::text || ':' || is_called::text from public.order_seq)                   as order_seq_state;

-- Guards. Nothing has been changed yet.
do $$
declare
  p legacy_params%rowtype;
  v integer;
begin
  select * into p from legacy_params;

  select count(*) into v from legacy_orders;
  if v <> p.expected_orders or v <> cardinality(p.order_numbers) then
    raise exception 'LEGACY_CLEANUP_ABORTED: found % orders, expected %', v, p.expected_orders;
  end if;
  select count(*) into v from legacy_orders where status <> 'PAID';
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % order(s) are not PAID', v; end if;

  select count(*) into v from public.payment_attempts where order_id in (select id from legacy_orders);
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % payment attempt(s) exist - a provider was involved', v; end if;
  select count(*) into v from public.payment_events
   where payment_attempt_id in (select id from public.payment_attempts where order_id in (select id from legacy_orders));
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % payment event(s) exist - a provider was involved', v; end if;
  select count(*) into v from public.refunds where order_id in (select id from legacy_orders);
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % refund record(s) exist', v; end if;
  select count(*) into v from public.refund_tickets where order_id in (select id from legacy_orders);
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % refund ticket link(s) exist', v; end if;

  select count(*) into v from public.tickets where order_id in (select id from legacy_orders);
  if v <> p.expected_tickets then raise exception 'LEGACY_CLEANUP_ABORTED: % tickets, expected %', v, p.expected_tickets; end if;
  select count(*) into v from public.tickets where order_id in (select id from legacy_orders) and status = 'CHECKED_IN';
  if v <> p.expected_checked_in then raise exception 'LEGACY_CLEANUP_ABORTED: % checked-in tickets, expected %', v, p.expected_checked_in; end if;
  select count(*) into v from public.tickets where order_id in (select id from legacy_orders) and status = 'VOID';
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % VOID ticket(s) found, unexpected', v; end if;

  select count(*) into v from public.seat_allocations where order_id in (select id from legacy_orders) and status = 'SOLD';
  if v <> p.expected_sold then raise exception 'LEGACY_CLEANUP_ABORTED: % SOLD allocations, expected %', v, p.expected_sold; end if;
  select count(*) into v from public.seat_allocations where order_id in (select id from legacy_orders) and status <> 'SOLD';
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: % non-SOLD allocation(s) on these orders', v; end if;
  select count(*) into v from legacy_seats;
  if v <> p.expected_sold then raise exception 'LEGACY_CLEANUP_ABORTED: % order_seats rows, expected %', v, p.expected_sold; end if;
  -- Every sold seat of these orders must be one of the order's own seats (no cross-order surprises).
  select count(*) into v from public.seat_allocations a
   where a.order_id in (select id from legacy_orders) and a.seat_id not in (select seat_id from legacy_seats);
  if v > 0 then raise exception 'LEGACY_CLEANUP_ABORTED: allocation(s) outside the orders'' own seats'; end if;
end $$;

-- What will be removed (counts only).
select (select count(*) from legacy_orders) as orders,
       (select count(*) from public.tickets where order_id in (select id from legacy_orders)) as tickets,
       (select count(*) from public.tickets where order_id in (select id from legacy_orders) and status = 'CHECKED_IN') as checked_in,
       (select count(*) from public.seat_allocations where order_id in (select id from legacy_orders) and status = 'SOLD') as sold_allocations,
       (select count(*) from public.email_outbox where order_id in (select id from legacy_orders)) as email_outbox_rows;

-- Children first (these tables have no ON DELETE CASCADE).
delete from public.refund_tickets where order_id in (select id from legacy_orders);
delete from public.refunds where order_id in (select id from legacy_orders);
delete from public.payment_events
 where payment_attempt_id in (select id from public.payment_attempts where order_id in (select id from legacy_orders));
delete from public.email_outbox where order_id in (select id from legacy_orders);
delete from public.tickets where order_id in (select id from legacy_orders);
-- Cascades to order_seats, seat_allocations (seats become AVAILABLE) and payment_attempts (none).
delete from public.orders where id in (select id from legacy_orders);

-- Post-conditions: raise (and so roll back / never commit) unless the inventory is exactly as expected.
do $$
declare
  b legacy_before%rowtype;
  p legacy_params%rowtype;
  v bigint;
begin
  select * into b from legacy_before;
  select * into p from legacy_params;

  if (select count(*) from public.orders where order_number = any (p.order_numbers)) <> 0 then raise exception 'LEGACY_CLEANUP_VERIFY: target orders remain'; end if;
  if (select count(*) from public.orders) <> b.orders_all - p.expected_orders then raise exception 'LEGACY_CLEANUP_VERIFY: order count'; end if;
  if (select count(*) from public.tickets) <> b.tickets_all - p.expected_tickets then raise exception 'LEGACY_CLEANUP_VERIFY: ticket count'; end if;
  if (select count(*) from public.tickets where status = 'CHECKED_IN') <> b.checked_in_all - p.expected_checked_in then raise exception 'LEGACY_CLEANUP_VERIFY: checked-in count'; end if;
  if (select count(*) from public.order_seats) <> b.order_seats_all - p.expected_sold then raise exception 'LEGACY_CLEANUP_VERIFY: order_seats count'; end if;
  if (select count(*) from public.seat_allocations where status = 'SOLD') <> b.sold_all - p.expected_sold then raise exception 'LEGACY_CLEANUP_VERIFY: SOLD allocations'; end if;
  if (select count(*) from public.seat_allocations where status = 'HELD') <> b.held_all then raise exception 'LEGACY_CLEANUP_VERIFY: HELD allocations changed'; end if;
  select count(*) into v from public.seat_allocations where seat_id in (select seat_id from legacy_seats);
  if v <> 0 then raise exception 'LEGACY_CLEANUP_VERIFY: % freed seat(s) still allocated', v; end if;
  if (select count(*) from public.seats) <> b.seats_all then raise exception 'LEGACY_CLEANUP_VERIFY: seats count'; end if;

  if (select count(*) from public.payment_attempts) <> b.attempts_all
     or (select count(*) from public.payment_events) <> b.events_pay_all
     or (select count(*) from public.refunds) <> b.refunds_all
     or (select count(*) from public.admin_audit_log) <> b.audit_all then
    raise exception 'LEGACY_CLEANUP_VERIFY: payment/refund/audit tables changed';
  end if;

  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.events t) <> b.events_hash then raise exception 'LEGACY_CLEANUP_VERIFY: events changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.price_categories t) <> b.prices_hash then raise exception 'LEGACY_CLEANUP_VERIFY: price_categories changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.seats t) <> b.seats_hash then raise exception 'LEGACY_CLEANUP_VERIFY: seat definitions changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.admin_users t) <> b.admins_hash then raise exception 'LEGACY_CLEANUP_VERIFY: admin_users changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.orders t) <> b.other_orders_hash then raise exception 'LEGACY_CLEANUP_VERIFY: unrelated orders changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.seat_id), '')) from public.seat_allocations t) <> b.other_alloc_hash then raise exception 'LEGACY_CLEANUP_VERIFY: unrelated seat allocations changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.tickets t) <> b.other_tickets_hash then raise exception 'LEGACY_CLEANUP_VERIFY: unrelated tickets changed'; end if;
  if (select last_value::text || ':' || is_called::text from public.order_seq) <> b.order_seq_state then raise exception 'LEGACY_CLEANUP_VERIFY: order number sequence changed'; end if;
end $$;

-- Result as the operator sees it (inventory after cleanup).
select (select count(*) from public.orders o, legacy_params p where o.order_number = any (p.order_numbers)) as target_orders_left,
       (select count(*) from public.seat_allocations where status = 'SOLD') as sold_allocations_now,
       (select count(*) from public.seat_allocations where status = 'HELD') as held_allocations_now,
       (select count(*) from public.seats) as seats,
       (select count(*) from public.events) as events,
       (select count(*) from public.price_categories) as price_categories,
       (select count(*) from public.admin_users) as admin_users,
       (select count(*) from legacy_seats) as seats_released;

rollback;  -- DRY RUN. Execute only with a verified G1 backup and explicit approval: change this line to COMMIT.
