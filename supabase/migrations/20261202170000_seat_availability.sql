create or replace function public.get_public_seat_availability(p_event_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'unavailable', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.seat_id,
        'status', a.status,
        'holdExpiresAt', case when a.status = 'HELD' then a.hold_expires_at end
      ) order by a.seat_id)
      from public.seat_allocations a
      join public.seats s on s.id = a.seat_id
      where s.event_id = e.id and s.is_active
        and (a.status = 'SOLD' or a.hold_expires_at > statement_timestamp())
    ), '[]'::jsonb)
  )
  from public.events e
  where e.id = p_event_id;
$$;

revoke execute on function public.get_public_seat_availability(uuid) from public, anon, authenticated;
grant execute on function public.get_public_seat_availability(uuid) to service_role;
