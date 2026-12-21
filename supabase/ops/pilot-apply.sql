-- PILOT LAUNCH, step 1 of 1: delete verified test data AND switch the hall to the 5 CZK pilot. ONE transaction.
-- Gate: verified G1 backup (docs/BACKUP_RESTORE.md, PASS) + pilot-preview.sql with "ready_to_apply": true + explicit approval.
-- As shipped it ends with ROLLBACK (dry run that prints the same final JSON). To execute change the last line to COMMIT.
--   psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -f pilot-apply.sql
-- Keep the SAME parameters as pilot-preview.sql (6 seats, BROWN, 500 minor units = 5 CZK, the 57 allowlisted order ids and expected counts).
--
-- Deletes (children first, same pattern as cleanup-legacy-demo-orders.sql): ONLY the 57 allowlisted order ids (see params). Aborts - nothing
-- changes - on: any order not on the list, live/unverified payment evidence, an outstanding provider payment (non-terminal attempt with a
-- provider reference), an unresolved refund, delete counts other than 57 orders / 129 order_seats / 44 tickets / 44 allocations,
-- a regular seat already inactive, or fewer pilot seats than required.
-- Never touches: events, seats' definitions, administrators, organizer-reserved seats, audit log, order_seq, app_flags,
-- Comgate mode, prelaunch password.
begin;

lock table public.orders, public.seat_allocations in share row exclusive mode;   -- no new order can start meanwhile

create temp table p on commit drop as
  select 6 as pilot_seats, 'BROWN'::text as pilot_category, 500::bigint as pilot_price_minor,
         array['0b233757-f4ee-4173-8f2a-70d379210d94','1662eaaf-21f1-432d-98ea-6a2594c16c4a','8fafac1d-e6f4-4048-8450-83ed45ae69c6','06c26811-f9bd-4dc4-ab82-7c94e191e988','8eb78983-2e43-4273-b867-cc7018e8da74','9e87b9f2-ab59-4b19-9e73-d6ad47962146','3a9f891e-9d20-4c5b-bdb3-80ba1c041c47','1618443d-a63a-44ae-aa44-12b3f942e0a4','1abfd73c-c92b-4281-8e74-23c2beecc4a9','44628d92-0986-40ab-8838-9ede7a521871','f0b9947d-5711-4b65-8631-2c6326aec5fa','5c18d03f-ac0a-4c85-afbc-3b342a53614b','227a3be4-3319-42c8-b446-033421b3ba8c','66f4edc4-80af-4664-b92c-e83f93318b54','afc4c683-8648-4189-89b6-cf5b649dda4b','42d518c7-b432-4d3d-a4e2-92fc0e6f345d','0f12a27d-fa85-4988-8622-98fecfb3f424','fcf5d8d5-4e22-431c-9ea5-0187c33b18ef','a6becc8b-ebce-4ad6-a73e-fa4425cdebe1','aa416414-bad7-4678-9e09-75b6e8acb74c','e8773bce-34f0-4c23-a7eb-75e7889a07d0','16ef3eab-22de-4333-abaf-73e6953e4410','151e46da-48a9-4462-a687-f9fd704f5e93','480978bc-791f-43a6-ad44-ea5a7991ceaf','01a2b374-1ac6-47e4-89cc-307449e070e2','0cb27024-80ef-44a6-86f3-0df9bb70f66b','81941764-011b-4f8c-ac43-d56ec94ef40d','7530fa05-b3b7-4bb2-a778-6425f055cc6f','b8696efc-2b4e-4917-83a5-9af9015f7a52','05204ab8-6ad3-4bfe-9646-73a32b0a9703','1e14ffd3-c29a-4a65-9db3-94d7d7632c6a','0e258ffb-d39b-412a-ac6e-6f8cbb3190c5','fe2842b2-2260-482e-a2e0-d43d02f454c4','0b8348f8-a948-4d6b-91f6-96d611856fb3','1c10a46c-d8ce-4dfb-b629-0f31ac5f2d65','ccc9157f-3cfe-46b9-b32a-22016d39401b','4ba1ae49-5558-4dc7-a4c6-769ba7a3bbe4','638a26da-deeb-4df3-9c74-cc8d7ff4fb72','a9e31116-1d00-4629-8bad-530c0fae1422','01082c9f-bd67-454a-9187-d31535d43a0e','4ced92dd-35e9-4b55-b25f-6687ea6e8ce8','b17401b6-0412-417d-ade0-f3c4b6ad2da5','ee603f42-0af3-4643-aafc-de9450351420','088716a3-5f53-43f6-b04a-09330ee7e948','2cdd2cc2-6753-4c26-aed5-ca0b878b916d','df130210-c286-4bd9-87ec-30488d103355','43b6e6f5-7a5f-41a1-aef8-40a1711a7b99','a21f12eb-6990-4ced-af77-2c4c6939b75e','9856b730-4da1-4e7b-942d-a2c6557070e3','4794ee8d-d853-47e2-9908-c974f6530bd9','102ea071-ffd4-4e76-9f11-8a533a3ee8d3','ddb256d2-4ec8-4391-825d-a1942247cd2d','f04d6f33-ff8b-4ef1-be72-88ed20695e60','c57a70c9-0af0-445d-88e9-abc01126dbf2','19633e14-d720-4b9a-ae9a-f57744c2af81','faf5fe69-46e8-4ed5-8315-02272b1eb30a','e023d25c-717a-4c50-b63f-614e78970d07']::uuid[] as allow_ids,   -- the 57 owner-confirmed internal test orders (TUM-2026-00001..00057), taken from the verified backup
         57 as exp_orders, 129 as exp_order_seats, 44 as exp_tickets, 44 as exp_allocations;

create temp table cls on commit drop as
with att as (
  select a.order_id, count(*) as n,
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
)
select o.id, o.order_number,
       case when o.id = any (p.allow_ids) then 'CONFIRMED_TEST' else 'KEEP' end as verdict,
         coalesce(att.live_evidence, false) or coalesce(att.paid_unverified, false) or coalesce(le.live_event, false) as unsafe,
       coalesce(att.outstanding, false) as outstanding, coalesce(rf.open_refund, false) as open_refund
  from public.orders o cross join p
  left join att on att.order_id = o.id left join live_ev le on le.order_id = o.id left join rf on rf.order_id = o.id;

create temp table del on commit drop as select id, order_number from cls where verdict <> 'KEEP';

-- Baseline of everything that must not change (hashes + counts; no personal data).
create temp table before on commit drop as
  select (select count(*) from public.orders) as orders_all,
         (select count(*) from del) as orders_del,
         (select count(*) from public.payment_attempts where order_id not in (select id from del)) as attempts_kept,
         (select count(*) from public.admin_audit_log) as audit_all,
         (select count(*) from public.seats) as seats_all,
         (select count(*) from public.seats where not is_organizer_reserved and is_active) as regular_active,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.events t) as events_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.admin_users t) as admins_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.price_categories t, p where t.name <> p.pilot_category) as other_prices_hash,
         (select md5(coalesce(string_agg(concat_ws(',', t.id, t.event_id, t.section, t.row_label, t.seat_number, t.price_category_id, t.pos_x, t.pos_y, t.rotation, t.is_accessible), ';' order by t.id), '')) from public.seats t) as seat_defs_hash,
         (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.seats t where t.is_organizer_reserved) as reserved_hash,
         (select last_value::text || ':' || is_called::text from public.order_seq) as order_seq_state;

do $$
declare v integer;
begin
  select count(*) into v from public.events;
  if v <> 1 then raise exception 'PILOT_ABORTED: expected 1 event, found %', v; end if;
  select count(*) into v from del;
  if v = 0 then raise exception 'PILOT_ABORTED: no test orders matched (already cleaned? run pilot-preview.sql)'; end if;
  select count(*) into v from cls where verdict = 'KEEP';
  if v > 0 then raise exception 'PILOT_ABORTED: % order(s) are not on the confirmed allowlist (new since the backup?) - never deleted, hall would not be clean', v; end if;
  select count(*) into v from del join cls using (id) where cls.unsafe;
  if v > 0 then raise exception 'PILOT_ABORTED: % allowlisted order(s) show live or unverified payment evidence', v; end if;
  select count(*) into v from del;
  if v <> (select exp_orders from p) then raise exception 'PILOT_ABORTED: % orders to delete, expected %', v, (select exp_orders from p); end if;
  select count(*) into v from public.order_seats where order_id in (select id from del);
  if v <> (select exp_order_seats from p) then raise exception 'PILOT_ABORTED: % order_seats to delete, expected %', v, (select exp_order_seats from p); end if;
  select count(*) into v from public.tickets where order_id in (select id from del);
  if v <> (select exp_tickets from p) then raise exception 'PILOT_ABORTED: % tickets to delete, expected %', v, (select exp_tickets from p); end if;
  select count(*) into v from public.seat_allocations where order_id in (select id from del);
  if v <> (select exp_allocations from p) then raise exception 'PILOT_ABORTED: % seat allocations to delete, expected %', v, (select exp_allocations from p); end if;
  select count(*) into v from del join cls using (id) where cls.outstanding;
  if v > 0 then raise exception 'PILOT_ABORTED: % order(s) have an outstanding provider payment', v; end if;
  select count(*) into v from del join cls using (id) where cls.open_refund;
  if v > 0 then raise exception 'PILOT_ABORTED: % order(s) have an unresolved refund', v; end if;
  select count(*) into v from public.seats where not is_active and not is_organizer_reserved;
  if v > 0 then raise exception 'PILOT_ABORTED: % regular seat(s) already inactive (restore-by-rule would not be exact)', v; end if;
  select count(*) into v from public.price_categories pc, p where pc.name = p.pilot_category;
  if v <> 1 then raise exception 'PILOT_ABORTED: pilot category must exist exactly once'; end if;
end $$;

-- 1. Delete test data, children first (these tables have no ON DELETE CASCADE).
--    orders then cascades to order_seats, seat_allocations (seats become free) and payment_attempts.
delete from public.refund_tickets where order_id in (select id from del);
delete from public.refunds where order_id in (select id from del);
delete from public.payment_events
 where payment_attempt_id in (select id from public.payment_attempts where order_id in (select id from del));
delete from public.email_outbox where order_id in (select id from del);
delete from public.tickets where order_id in (select id from del);
delete from public.orders where id in (select id from del);

-- 2. Pilot seats = first N plain seats of one row of the pilot category (all free now).
create temp table pilot on commit drop as
with free as (
  select s.id, s.section, s.row_label, s.seat_number, s.pos_x
    from public.seats s join public.price_categories pc on pc.id = s.price_category_id, p
   where s.is_active and not s.is_organizer_reserved and not s.is_accessible and pc.name = p.pilot_category
), pick_row as (
  select section, row_label from free group by 1, 2 having count(*) >= (select pilot_seats from p) order by 1, 2 limit 1
)
select f.id, f.section, f.row_label, f.seat_number
  from free f join pick_row using (section, row_label)
 order by f.pos_x, f.seat_number limit (select pilot_seats from p);

do $$
begin
  if (select count(*) from pilot) <> (select pilot_seats from p) then
    raise exception 'PILOT_ABORTED: only % pilot seat(s) found', (select count(*) from pilot);
  end if;
end $$;

-- 3. Pilot configuration (existing capabilities only): 5 CZK for the pilot category, all other regular seats off.
update public.price_categories pc set price_minor = p.pilot_price_minor from p where pc.name = p.pilot_category;
update public.seats set is_active = false
 where is_active and not is_organizer_reserved and id not in (select id from pilot);

-- 4. Post-conditions: raise (so nothing can be committed) unless the result is exactly as intended.
do $$
declare b before%rowtype; pc p%rowtype; v bigint;
begin
  select * into b from before; select * into pc from p;
  if (select count(*) from public.orders) <> b.orders_all - b.orders_del then raise exception 'PILOT_VERIFY: order count'; end if;
  if (select count(*) from public.orders) <> 0 then raise exception 'PILOT_VERIFY: hall is not clean (orders left)'; end if;
  select (select count(*) from public.seat_allocations) + (select count(*) from public.tickets) + (select count(*) from public.order_seats)
       + (select count(*) from public.refunds) + (select count(*) from public.email_outbox) into v;
  if v <> 0 then raise exception 'PILOT_VERIFY: % dependent row(s) left', v; end if;
  if (select count(*) from public.payment_attempts) <> b.attempts_kept then raise exception 'PILOT_VERIFY: payment_attempts changed unexpectedly'; end if;
  if (select count(*) from public.admin_audit_log) <> b.audit_all then raise exception 'PILOT_VERIFY: audit log changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.events t) <> b.events_hash then raise exception 'PILOT_VERIFY: events changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.admin_users t) <> b.admins_hash then raise exception 'PILOT_VERIFY: admin_users changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.price_categories t where t.name <> pc.pilot_category) <> b.other_prices_hash then raise exception 'PILOT_VERIFY: other price categories changed'; end if;
  if (select md5(coalesce(string_agg(concat_ws(',', t.id, t.event_id, t.section, t.row_label, t.seat_number, t.price_category_id, t.pos_x, t.pos_y, t.rotation, t.is_accessible), ';' order by t.id), '')) from public.seats t) <> b.seat_defs_hash then raise exception 'PILOT_VERIFY: seat definitions changed'; end if;
  if (select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) from public.seats t where t.is_organizer_reserved) <> b.reserved_hash then raise exception 'PILOT_VERIFY: organizer-reserved seats changed'; end if;
  if (select last_value::text || ':' || is_called::text from public.order_seq) <> b.order_seq_state then raise exception 'PILOT_VERIFY: order number sequence changed'; end if;
  if (select count(*) from public.seats where is_active and not is_organizer_reserved) <> pc.pilot_seats then raise exception 'PILOT_VERIFY: active seat count'; end if;
  if (select count(*) from public.seats where is_active and id not in (select id from pilot)) <> 0 then raise exception 'PILOT_VERIFY: non-pilot seat still active'; end if;
end $$;

-- 5. The ONE result: what a customer would see through the real public seat-map function.
with m as (
  select s.value from public.get_public_seat_map((select id from public.events)) j,
       lateral jsonb_array_elements(j -> 'seats') s
)
select jsonb_pretty(jsonb_build_object(
  'verification', 'PASS (all post-conditions held)',
  'deleted_orders', (select orders_del from before),
  'hall', jsonb_build_object(
    'orders', (select count(*) from public.orders), 'tickets', (select count(*) from public.tickets),
    'seat_allocations', (select count(*) from public.seat_allocations), 'order_seats', (select count(*) from public.order_seats),
    'refunds', (select count(*) from public.refunds), 'email_outbox', (select count(*) from public.email_outbox)),
  'seat_map_for_customers', jsonb_build_object(
    'visible_seats', (select count(*) from m),
    'AVAILABLE', (select count(*) from m where value ->> 'status' = 'AVAILABLE'),
    'RESERVED', (select count(*) from m where value ->> 'status' = 'RESERVED'),
    'SOLD_or_HELD', (select count(*) from m where value ->> 'status' in ('SOLD', 'HELD')),
    'available_prices_minor', (select jsonb_agg(distinct (value ->> 'price_minor')::bigint) from m where value ->> 'status' = 'AVAILABLE'),
    'available_seats', (select jsonb_agg(jsonb_build_object('section', value ->> 'section', 'row', value ->> 'row_label', 'seat', value ->> 'seat_number') order by value ->> 'seat_number') from m where value ->> 'status' = 'AVAILABLE')),
  'deactivated_regular_seats', (select regular_active from before) - (select pilot_seats from p),
  'preserved', jsonb_build_object('order_seq', (select last_value::text || ':' || is_called::text from public.order_seq),
                                  'events', (select count(*) from public.events), 'admin_users', (select count(*) from public.admin_users),
                                  'organizer_reserved_seats', (select count(*) from public.seats where is_organizer_reserved))
));

commit;  -- APPROVED for execution (was ROLLBACK for the dry run). Any error before this line aborts and rolls back everything.
