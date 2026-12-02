alter table public.seats
  add column is_organizer_reserved boolean not null default false,
  add constraint organizer_reserved_not_active check (not is_organizer_reserved or not is_active);

create or replace function public.get_public_seat_map(p_event_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  with selected_event as (
    select e.* from public.events e
     where e.id = coalesce(p_event_id, (select id from public.events order by event_date limit 1))
     limit 1
  ), seat_data as (
    select s.id, s.section, s.row_label, s.seat_number, pc.name as price_category,
           pc.price_minor, pc.currency, s.pos_x, s.pos_y, s.rotation, s.is_accessible,
           case when s.is_organizer_reserved then 'RESERVED'
                else coalesce(a.status::text, 'AVAILABLE') end as status,
           case when a.status = 'HELD' then a.hold_expires_at end as hold_expires_at
      from public.seats s
      join selected_event e on e.id = s.event_id
      join public.price_categories pc on pc.id = s.price_category_id
      left join public.seat_allocations a on a.seat_id = s.id
       and (a.status = 'SOLD' or a.hold_expires_at > statement_timestamp())
     where s.is_active or s.is_organizer_reserved
  )
  select jsonb_build_object(
    'event', jsonb_build_object(
      'id', e.id, 'name', e.name, 'event_date', e.event_date, 'venue', e.venue,
      'timezone', e.timezone, 'currency', coalesce((select currency from seat_data limit 1), 'CZK')
    ),
    'seats', coalesce((select jsonb_agg(to_jsonb(seat_data) order by section, row_label, seat_number) from seat_data), '[]'::jsonb),
    'server_time', statement_timestamp()
  ) from selected_event e;
$$;
