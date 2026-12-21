-- READ-ONLY. ONE consolidated JSON preview for the limited pilot launch (no personal data: no names, e-mails,
-- ticket codes or tokens). Shows what pilot-apply.sql would delete and the proposed pilot configuration.
--   PGOPTIONS="-c default_transaction_read_only=on" psql "$DATABASE_URL" -X -A -t -f pilot-preview.sql
-- (or paste into the Supabase SQL editor: it is a single statement and returns one value).
--
-- Order verdicts:
--   LEGACY_DEMO   one of the 8 owner-confirmed demo orders, no provider involved at all
--   TEST_VERIFIED every payment attempt is demo / comgate_test / Stripe session cs_test_..., and no event says livemode=true
--                 (a PAID comgate_test attempt must also carry a livemode=false event)
--   KEEP          anything else (live provider, unknown provider, no payment evidence): NEVER deleted
-- Pilot pricing needs no new feature: the app only knows the seat-map colours of existing category names, so the
-- pilot reuses the cheapest category (BROWN): its price is set to 5 CZK, a few BROWN seats stay active and every
-- other regular seat is deactivated (is_active=false). Organizer-reserved seats are never touched.
begin transaction read only;

with params as (
  select 6 as pilot_seats, 'BROWN'::text as pilot_category, 500::bigint as pilot_price_minor,
         array['0b233757-f4ee-4173-8f2a-70d379210d94','1662eaaf-21f1-432d-98ea-6a2594c16c4a','8fafac1d-e6f4-4048-8450-83ed45ae69c6','06c26811-f9bd-4dc4-ab82-7c94e191e988','8eb78983-2e43-4273-b867-cc7018e8da74','9e87b9f2-ab59-4b19-9e73-d6ad47962146','3a9f891e-9d20-4c5b-bdb3-80ba1c041c47','1618443d-a63a-44ae-aa44-12b3f942e0a4','1abfd73c-c92b-4281-8e74-23c2beecc4a9','44628d92-0986-40ab-8838-9ede7a521871','f0b9947d-5711-4b65-8631-2c6326aec5fa','5c18d03f-ac0a-4c85-afbc-3b342a53614b','227a3be4-3319-42c8-b446-033421b3ba8c','66f4edc4-80af-4664-b92c-e83f93318b54','afc4c683-8648-4189-89b6-cf5b649dda4b','42d518c7-b432-4d3d-a4e2-92fc0e6f345d','0f12a27d-fa85-4988-8622-98fecfb3f424','fcf5d8d5-4e22-431c-9ea5-0187c33b18ef','a6becc8b-ebce-4ad6-a73e-fa4425cdebe1','aa416414-bad7-4678-9e09-75b6e8acb74c','e8773bce-34f0-4c23-a7eb-75e7889a07d0','16ef3eab-22de-4333-abaf-73e6953e4410','151e46da-48a9-4462-a687-f9fd704f5e93','480978bc-791f-43a6-ad44-ea5a7991ceaf','01a2b374-1ac6-47e4-89cc-307449e070e2','0cb27024-80ef-44a6-86f3-0df9bb70f66b','81941764-011b-4f8c-ac43-d56ec94ef40d','7530fa05-b3b7-4bb2-a778-6425f055cc6f','b8696efc-2b4e-4917-83a5-9af9015f7a52','05204ab8-6ad3-4bfe-9646-73a32b0a9703','1e14ffd3-c29a-4a65-9db3-94d7d7632c6a','0e258ffb-d39b-412a-ac6e-6f8cbb3190c5','fe2842b2-2260-482e-a2e0-d43d02f454c4','0b8348f8-a948-4d6b-91f6-96d611856fb3','1c10a46c-d8ce-4dfb-b629-0f31ac5f2d65','ccc9157f-3cfe-46b9-b32a-22016d39401b','4ba1ae49-5558-4dc7-a4c6-769ba7a3bbe4','638a26da-deeb-4df3-9c74-cc8d7ff4fb72','a9e31116-1d00-4629-8bad-530c0fae1422','01082c9f-bd67-454a-9187-d31535d43a0e','4ced92dd-35e9-4b55-b25f-6687ea6e8ce8','b17401b6-0412-417d-ade0-f3c4b6ad2da5','ee603f42-0af3-4643-aafc-de9450351420','088716a3-5f53-43f6-b04a-09330ee7e948','2cdd2cc2-6753-4c26-aed5-ca0b878b916d','df130210-c286-4bd9-87ec-30488d103355','43b6e6f5-7a5f-41a1-aef8-40a1711a7b99','a21f12eb-6990-4ced-af77-2c4c6939b75e','9856b730-4da1-4e7b-942d-a2c6557070e3','4794ee8d-d853-47e2-9908-c974f6530bd9','102ea071-ffd4-4e76-9f11-8a533a3ee8d3','ddb256d2-4ec8-4391-825d-a1942247cd2d','f04d6f33-ff8b-4ef1-be72-88ed20695e60','c57a70c9-0af0-445d-88e9-abc01126dbf2','19633e14-d720-4b9a-ae9a-f57744c2af81','faf5fe69-46e8-4ed5-8315-02272b1eb30a','e023d25c-717a-4c50-b63f-614e78970d07']::uuid[] as allow_ids,   -- the 57 owner-confirmed internal test orders (TUM-2026-00001..00057), taken from the verified backup
         57 as exp_orders, 129 as exp_order_seats, 44 as exp_tickets, 44 as exp_allocations
), att as (
  select a.order_id, count(*) as n,
         jsonb_agg(jsonb_build_object('provider', a.provider, 'status', a.status,
           'ref', case when a.provider_ref is null then 'none' when a.provider_ref like 'cs\_test\_%' then 'stripe_test'
                       when a.provider_ref like 'cs\_live\_%' then 'stripe_live' else 'other' end) order by a.created_at) as attempts,
         bool_or(a.status in ('CREATED', 'PENDING', 'RECONCILIATION_REQUIRED') and a.provider_ref is not null) as outstanding,   -- no provider reference = no external transaction exists
         bool_or(a.provider not in ('demo', 'stripe', 'comgate_test')
                 or (a.provider = 'stripe' and a.provider_ref is not null and a.provider_ref not like 'cs\_test\_%')) as live_evidence,
         bool_or(a.provider = 'comgate_test' and a.status = 'PAID' and not exists (
           select 1 from public.payment_events e
            where e.payment_attempt_id = a.id and e.metadata #>> '{provider,livemode}' = 'false')) as paid_unverified
    from public.payment_attempts a group by a.order_id
), live_ev as (
  select a.order_id, bool_or(e.metadata #>> '{provider,livemode}' = 'true') as live_event
    from public.payment_events e join public.payment_attempts a on a.id = e.payment_attempt_id group by a.order_id
), rf as (
  select r.order_id, count(*) as n, bool_or(r.status in ('REQUESTED', 'PENDING', 'FAILED')) as open_refund
    from public.refunds r group by r.order_id
), cls as (
  select o.id, o.order_number, o.status, o.created_at,
         case when o.id = any (p.allow_ids) then 'CONFIRMED_TEST' else 'KEEP' end as verdict,
         coalesce(att.live_evidence, false) or coalesce(att.paid_unverified, false) or coalesce(le.live_event, false) as unsafe,
         coalesce(att.outstanding, false) as outstanding, coalesce(rf.open_refund, false) as open_refund,
         coalesce(att.attempts, '[]'::jsonb) as attempts, coalesce(rf.n, 0) as refunds
    from public.orders o cross join params p
    left join att on att.order_id = o.id left join live_ev le on le.order_id = o.id left join rf on rf.order_id = o.id
), del as (select * from cls where verdict <> 'KEEP'),
free as (   -- pilot candidates: regular, active, plain BROWN seats that are free once the test orders are gone
  select s.id, s.section, s.row_label, s.seat_number, s.pos_x
    from public.seats s join public.price_categories pc on pc.id = s.price_category_id cross join params p
   where s.is_active and not s.is_organizer_reserved and not s.is_accessible and pc.name = p.pilot_category
     and not exists (select 1 from public.seat_allocations a where a.seat_id = s.id and a.order_id not in (select id from del))
), pick_row as (
  select section, row_label from free group by 1, 2 having count(*) >= (select pilot_seats from params) order by 1, 2 limit 1
), pilot as (
  select f.id, f.section, f.row_label, f.seat_number,
         row_number() over (order by f.pos_x, f.seat_number) as rn
    from free f join pick_row r using (section, row_label)
), pilot_final as (select * from pilot where rn <= (select pilot_seats from params)),
nums as (
  select (select count(*) from public.events) as events,
         (select count(*) from public.price_categories pc where pc.name = (select pilot_category from params)) as pilot_cat_rows,
         (select price_minor from public.price_categories where name = (select pilot_category from params) limit 1) as pilot_cat_price,
         (select count(*) from public.seats where not is_active and not is_organizer_reserved) as inactive_regular,
         (select count(*) from public.seats where is_active and not is_organizer_reserved) as regular_active,
         (select count(*) from public.seats where is_organizer_reserved) as reserved,
         (select count(*) from public.seats) as seats
), blockers as (
  select array_remove(array[
    case when n.events <> 1 then 'expected exactly 1 event, found ' || n.events end,
    case when (select count(*) from del where outstanding) > 0 then (select count(*) from del where outstanding) || ' order(s) to delete have an OUTSTANDING provider payment (CREATED/PENDING/RECONCILIATION_REQUIRED): wait or settle them first' end,
    case when (select count(*) from del where open_refund) > 0 then (select count(*) from del where open_refund) || ' order(s) to delete have an UNRESOLVED refund' end,
        case when (select count(*) from cls where verdict = 'KEEP') > 0 then (select count(*) from cls where verdict = 'KEEP') || ' order(s) are NOT on the confirmed allowlist (created since the backup?) and stay: the hall will not be clean' end,
    case when (select count(*) from del where unsafe) > 0 then (select count(*) from del where unsafe) || ' allowlisted order(s) show LIVE / unverified payment evidence: never deleted' end,
    case when (select count(*) from del) <> (select exp_orders from params) then 'allowlisted orders found: ' || (select count(*) from del) || ', expected ' || (select exp_orders from params) end,
    case when (select count(*) from public.order_seats where order_id in (select id from del)) <> (select exp_order_seats from params) then 'order_seats to delete differ from the expected count' end,
    case when (select count(*) from public.tickets where order_id in (select id from del)) <> (select exp_tickets from params) then 'tickets to delete differ from the expected count' end,
    case when (select count(*) from public.seat_allocations where order_id in (select id from del)) <> (select exp_allocations from params) then 'seat allocations to delete differ from the expected count' end,
    case when n.inactive_regular > 0 then n.inactive_regular || ' regular seat(s) are already inactive: restore-by-rule would not be exact' end,
    case when n.pilot_cat_rows <> 1 then 'pilot category not found exactly once' end,
    case when (select count(*) from pilot_final) < (select pilot_seats from params) then 'fewer than the required free pilot seats in one row' end
  ], null) as list from nums n
)
select jsonb_pretty(jsonb_build_object(
  'read_only', true,
  'ready_to_apply', cardinality((select list from blockers)) = 0,
  'blockers', to_jsonb((select list from blockers)),
  'orders_total', (select count(*) from cls),
  'verdicts', coalesce((select jsonb_object_agg(verdict, c) from (select verdict, count(*) c from cls group by 1) v), '{}'::jsonb),
  'orders', coalesce((select jsonb_agg(jsonb_build_object(
      'order_number', c.order_number, 'status', c.status, 'verdict', c.verdict, 'created_at', c.created_at,
      'seats', (select count(*) from public.order_seats os where os.order_id = c.id),
      'tickets', (select count(*) from public.tickets t where t.order_id = c.id),
      'checked_in', (select count(*) from public.tickets t where t.order_id = c.id and t.status = 'CHECKED_IN'),
      'allocations', (select count(*) from public.seat_allocations a where a.order_id = c.id),
      'attempts', c.attempts, 'refunds', c.refunds, 'outstanding_payment', c.outstanding, 'open_refund', c.open_refund
    ) order by c.created_at) from cls c), '[]'::jsonb),
  'would_delete', jsonb_build_object(
    'orders', (select count(*) from del),
    'order_seats', (select count(*) from public.order_seats where order_id in (select id from del)),
    'tickets', (select count(*) from public.tickets where order_id in (select id from del)),
    'seat_allocations', (select count(*) from public.seat_allocations where order_id in (select id from del)),
    'payment_attempts', (select count(*) from public.payment_attempts where order_id in (select id from del)),
    'payment_events', (select count(*) from public.payment_events where payment_attempt_id in (select id from public.payment_attempts where order_id in (select id from del))),
    'refunds', (select count(*) from public.refunds where order_id in (select id from del)),
    'refund_tickets', (select count(*) from public.refund_tickets where order_id in (select id from del)),
    'email_outbox', (select count(*) from public.email_outbox where order_id in (select id from del))),
  'preserved', jsonb_build_object(
    'order_seq', (select last_value::text || ':' || is_called::text from public.order_seq),
    'events', n.events, 'price_categories', (select count(*) from public.price_categories),
    'seats', n.seats, 'organizer_reserved_seats', n.reserved,
    'admin_users', (select count(*) from public.admin_users),
    'audit_log_rows', (select count(*) from public.admin_audit_log)),
  'pilot', jsonb_build_object(
    'category', (select pilot_category from params), 'price_now_minor', n.pilot_cat_price,
    'price_pilot_minor', (select pilot_price_minor from params),
    'seats_kept_active', (select jsonb_agg(jsonb_build_object('section', section, 'row', row_label, 'seat', seat_number) order by rn) from pilot_final),
    'regular_seats_to_deactivate', n.regular_active - (select count(*) from pilot_final)),
  'restore_inputs', jsonb_build_object(   -- paste these into pilot-restore.sql; same formulas as backup-counts.sql
    'original_pilot_category_price_minor', n.pilot_cat_price,
    'seats_md5', (select coalesce(md5(string_agg(concat_ws(',', id, event_id, section, row_label, seat_number, price_category_id, is_active), ';' order by id)), '') from public.seats),
    'price_categories_md5', (select coalesce(md5(string_agg(concat_ws(',', id, event_id, name, price_minor, currency), ';' order by id)), '') from public.price_categories))
)) as pilot_preview
from nums n;

rollback;
