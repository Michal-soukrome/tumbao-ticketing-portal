-- READ-ONLY. Identifies the live pilot purchases (5 CZK seats) that must be refunded. No personal data (no names, e-mails, ticket codes, tokens).
--   PGOPTIONS="-c default_transaction_read_only=on" psql "$DATABASE_URL" -X -A -t -f pilot-refund-preview.sql
-- A pilot seat is identified ONLY by the immutable purchase snapshot in order_seats (price_category_name + price_minor at purchase time),
-- never by the seat's current category price (that is 350 CZK again). Regular purchases (35000) can never match.
-- Use "provider_ref" (Comgate transId) from this output to refund each payment in the Comgate portal; keep the JSON for pilot-refund-reconcile.sql.
begin transaction read only;

with params as (select 'BROWN'::text as pilot_category, 500::bigint as pilot_price_minor, 4 as expected_tickets,
  array['F5QR-W9BM-OTWF','R86T-OSYI-FCFG','6HIV-OMD3-6R8D','5I52-CNSI-CV87'] as expected_refs),   -- the 4 confirmed pilot transactions (TUM-2026-00060, 00062, 00063, 00064)
pilot_orders as (   -- orders that contain at least one seat sold at the pilot snapshot
  select distinct os.order_id
    from public.order_seats os join public.orders o on o.id = os.order_id and o.status = 'PAID', params p   -- unpaid EXPIRED / CANCELLED reservations are excluded
   where os.price_category_name = p.pilot_category and os.price_minor = p.pilot_price_minor
),
rows_ as (
  select o.order_number, o.id as order_id, o.status as order_status, o.total_minor as order_total_minor, o.paid_at,
         a.id as payment_attempt_id, a.provider, a.provider_ref, a.status as attempt_status, a.amount_minor as attempt_amount_minor,
         t.id as ticket_id, t.status as ticket_status, t.checked_in_at,
         s.id as seat_id, s.section, s.row_label, s.seat_number,
         os.price_minor as paid_price_minor, os.currency,
         al.status as allocation_status,
         pc.price_minor as current_price_minor,
         (select count(*) from public.order_seats x where x.order_id = o.id) as seats_in_order,
         (select count(*) from public.refunds r where r.order_id = o.id) as existing_refunds
    from pilot_orders po
    join public.orders o on o.id = po.order_id
    join public.order_seats os on os.order_id = o.id
    join public.seats s on s.id = os.seat_id
    join public.price_categories pc on pc.id = s.price_category_id
    left join public.payment_attempts a on a.order_id = o.id and a.status = 'PAID'
    left join public.tickets t on t.order_id = o.id and t.seat_id = s.id
    left join public.seat_allocations al on al.seat_id = s.id and al.order_id = o.id
   cross join params p
   where os.price_category_name = p.pilot_category and os.price_minor = p.pilot_price_minor
),
blockers as (
  select array_remove(array[
    case when (select count(*) from rows_) <> (select expected_tickets from params) then 'pilot seats found: ' || (select count(*) from rows_) || ', expected ' || (select expected_tickets from params) end,
    case when (select coalesce(array_agg(provider_ref order by provider_ref), '{}') from rows_) is distinct from (select array(select unnest(expected_refs) order by 1) from params) then 'transIds found differ from the 4 expected transactions' end,
    case when exists (select 1 from rows_ where order_status <> 'PAID') then 'a pilot order is not PAID' end,
    case when exists (select 1 from rows_ where payment_attempt_id is null or provider <> 'comgate' or provider_ref is null) then 'a pilot order has no PAID live Comgate attempt with a transId' end,
    case when exists (select 1 from rows_ where ticket_id is null or ticket_status <> 'VALID') then 'a pilot ticket is missing, void or checked in' end,
    case when exists (select 1 from rows_ where allocation_status is distinct from 'SOLD') then 'a pilot seat has no SOLD allocation of its own order' end,
    case when exists (select 1 from rows_ where seats_in_order <> 1 or order_total_minor <> paid_price_minor or attempt_amount_minor <> paid_price_minor) then 'an order is mixed or its total differs from the 5 CZK seat price (partial refund needed: stop)' end,
    case when exists (select 1 from rows_ where existing_refunds > 0) then 'a pilot order already has a refund row' end,
    case when exists (select 1 from rows_ where current_price_minor <> 35000) then 'a pilot seat category is not back at 35000' end
  ], null) as list
)
select jsonb_pretty(jsonb_build_object(
  'read_only', true,
  'ready_to_refund', cardinality((select list from blockers)) = 0,
  'blockers', to_jsonb((select list from blockers)),
  'pilot_purchases', coalesce((select jsonb_agg(to_jsonb(r) order by r.paid_at) from rows_ r), '[]'::jsonb),
  'total_to_refund_minor', (select coalesce(sum(paid_price_minor), 0) from rows_)
));

rollback;
