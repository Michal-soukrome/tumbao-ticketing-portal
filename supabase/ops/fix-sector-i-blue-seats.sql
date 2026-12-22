-- Sector I: row 1 seats 7-9 and row 2 seats 7-8 belong to the BLUE category (550 CZK), not GREEN.
-- Matches data/seats_from_xlsx.json. Run in the Supabase SQL editor; it is a single transaction.
-- Aborts if any of the 5 seats already has an allocation (held or sold), so no order changes price.
begin;

do $$
declare
  v_event constant uuid := '00000000-0000-4000-8000-000000000001';
  v_blue uuid;
  v_updated integer;
begin
  select id into v_blue from public.price_categories where event_id = v_event and name = 'BLUE';
  if v_blue is null then raise exception 'BLUE price category not found'; end if;

  if exists (
    select 1
    from public.seats s
    join public.seat_allocations a on a.seat_id = s.id
    where s.event_id = v_event and s.section = 'I'
      and ((s.row_label = '1' and s.seat_number in ('7','8','9')) or (s.row_label = '2' and s.seat_number in ('7','8')))
  ) then
    raise exception 'One of the Sector I seats is already held or sold; resolve manually';
  end if;

  update public.seats s set price_category_id = v_blue
  where s.event_id = v_event and s.section = 'I'
    and ((s.row_label = '1' and s.seat_number in ('7','8','9')) or (s.row_label = '2' and s.seat_number in ('7','8')));
  get diagnostics v_updated = row_count;
  if v_updated <> 5 then raise exception 'expected 5 seats updated, got %', v_updated; end if;
end $$;

commit;
