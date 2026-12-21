-- PILOT ROLLBACK ("restore tomorrow"): put the hall back to its pre-pilot configuration. ONE transaction.
-- The three values below are the verified pre-pilot "restore_inputs" from pilot-preview.sql (run before pilot-apply.sql)
-- (keep that JSON with the backup). As shipped it ends with ROLLBACK (dry run); change the last line to COMMIT to execute.
--   psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -f pilot-restore.sql
--
-- Restoring is exact because pilot-apply.sql refuses to run if any regular seat was already inactive: the only seats the
-- pilot deactivated are "regular and inactive" now. The script then PROVES the result: the seat and price-category
-- fingerprints (same formulas as backup-counts.sql) must equal the pre-pilot values, otherwise it raises and nothing commits.
-- Orders created during the pilot are NOT touched (they keep their seats; those seats are active anyway).
begin;

create temp table p on commit drop as
  select 'BROWN'::text as pilot_category,
         35000::bigint as original_price_minor,                     -- verified original BROWN price
         '0c87023e95aa8d800d48df85464eee42'::text as seats_md5,   -- verified pre-pilot fingerprint (pilot-preview restore_inputs)
         'ae8fa1eb5d17cda82539b52132dca43d'::text as price_categories_md5; -- verified pre-pilot fingerprint

do $$
begin
  if (select seats_md5 from p) like 'PASTE%' or (select price_categories_md5 from p) like 'PASTE%' then
    raise exception 'RESTORE_ABORTED: fill in the fingerprints from the pre-pilot preview first';
  end if;
end $$;

update public.price_categories pc set price_minor = p.original_price_minor from p where pc.name = p.pilot_category;
update public.seats set is_active = true where not is_active and not is_organizer_reserved;

do $$
declare r p%rowtype;
begin
  select * into r from p;
  if (select coalesce(md5(string_agg(concat_ws(',', id, event_id, section, row_label, seat_number, price_category_id, is_active), ';' order by id)), '') from public.seats) <> r.seats_md5
    then raise exception 'RESTORE_VERIFY: seat configuration differs from the pre-pilot fingerprint'; end if;
  if (select coalesce(md5(string_agg(concat_ws(',', id, event_id, name, price_minor, currency), ';' order by id)), '') from public.price_categories) <> r.price_categories_md5
    then raise exception 'RESTORE_VERIFY: price categories differ from the pre-pilot fingerprint'; end if;
end $$;

-- The ONE result.
select jsonb_pretty(jsonb_build_object(
  'verification', 'PASS (seat and price-category fingerprints equal the pre-pilot values)',
  'active_regular_seats', (select count(*) from public.seats where is_active and not is_organizer_reserved),
  'inactive_regular_seats', (select count(*) from public.seats where not is_active and not is_organizer_reserved),
  'organizer_reserved_seats', (select count(*) from public.seats where is_organizer_reserved),
  'pilot_category_price_minor', (select price_minor from public.price_categories pc, p where pc.name = p.pilot_category),
  'orders_untouched', (select count(*) from public.orders)));

rollback;  -- DRY RUN. To execute change this line to COMMIT.
