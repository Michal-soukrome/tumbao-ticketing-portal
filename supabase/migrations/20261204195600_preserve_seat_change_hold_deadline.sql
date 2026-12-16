create function public.reserve_seats(
  p_event_id uuid,
  p_seat_ids uuid[],
  p_session_id_hash text,
  p_access_token_hash text,
  p_previous_order_id uuid,
  p_previous_access_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_event public.events%rowtype;
  v_previous_order public.orders%rowtype;
  v_order_id uuid := gen_random_uuid();
  v_order_number text;
  v_expires_at timestamptz := statement_timestamp() + interval '10 minutes';
  v_seat_count integer;
  v_total_minor bigint;
  v_currency char(3);
  v_unavailable uuid[];
  v_seats jsonb;
begin
  if p_event_id is null or p_seat_ids is null or cardinality(p_seat_ids) not between 1 and 10 then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  if nullif(p_session_id_hash, '') is null or nullif(p_access_token_hash, '') is null then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  if (p_previous_order_id is null) <> (p_previous_access_token_hash is null) then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  if cardinality(p_seat_ids) <> (select count(distinct value) from unnest(p_seat_ids) as ids(value)) then
    raise exception using errcode = '22023', message = 'DUPLICATE_SEAT_IDS';
  end if;

  select * into v_event from public.events where id = p_event_id;
  if not found or (v_event.sales_open_at is not null and v_event.sales_open_at > statement_timestamp())
    or (v_event.sales_close_at is not null and v_event.sales_close_at <= statement_timestamp()) then
    raise exception using errcode = 'P0001', message = 'EVENT_NOT_ON_SALE';
  end if;

  if p_previous_order_id is not null then
    select * into v_previous_order
      from public.orders
     where id = p_previous_order_id
       and event_id = p_event_id
       and session_id_hash = p_session_id_hash
       and access_token_hash = p_previous_access_token_hash
     for update;
    if not found then
      raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
    end if;
    if v_previous_order.status <> 'CANCELLED' then
      raise exception using errcode = 'P0001', message = 'ORDER_NOT_CANCELLABLE';
    end if;
    if v_previous_order.expires_at <= statement_timestamp() then
      raise exception using errcode = 'P0001', message = 'HOLD_WINDOW_EXPIRED';
    end if;
    v_expires_at := v_previous_order.expires_at;
  end if;

  -- Stable row order makes overlapping multi-seat requests serialize without deadlocks.
  perform 1 from public.seats
   where id = any(p_seat_ids) and event_id = p_event_id and is_active
   order by id for update;

  select count(*) into v_seat_count from public.seats
   where id = any(p_seat_ids) and event_id = p_event_id and is_active;
  if v_seat_count <> cardinality(p_seat_ids) then
    raise exception using errcode = '22023', message = 'INVALID_SEAT';
  end if;

  delete from public.seat_allocations
   where seat_id = any(p_seat_ids) and status = 'HELD' and hold_expires_at <= statement_timestamp();

  select array_agg(seat_id order by seat_id) into v_unavailable
    from public.seat_allocations where seat_id = any(p_seat_ids);
  if cardinality(v_unavailable) > 0 then
    raise exception using errcode = 'P0001', message = 'SEAT_UNAVAILABLE', detail = array_to_string(v_unavailable, ',');
  end if;

  select sum(pc.price_minor), min(pc.currency),
         jsonb_agg(jsonb_build_object(
           'seat_id', s.id,
           'section', s.section,
           'row_label', s.row_label,
           'seat_number', s.seat_number,
           'price_category_name', pc.name,
           'price_minor', pc.price_minor,
           'currency', pc.currency
         ) order by s.section, s.row_label, s.seat_number)
    into v_total_minor, v_currency, v_seats
    from public.seats s join public.price_categories pc on pc.id = s.price_category_id
   where s.id = any(p_seat_ids);

  if (select count(distinct pc.currency) from public.seats s join public.price_categories pc on pc.id = s.price_category_id where s.id = any(p_seat_ids)) <> 1 then
    raise exception using errcode = 'P0001', message = 'MIXED_CURRENCY';
  end if;

  v_order_number := 'TUM-' || to_char(statement_timestamp(), 'YYYY') || '-' || lpad(nextval('public.order_seq')::text, 5, '0');
  insert into public.orders(id, event_id, order_number, session_id_hash, access_token_hash, total_minor, currency, expires_at)
  values (v_order_id, p_event_id, v_order_number, p_session_id_hash, p_access_token_hash, v_total_minor, v_currency, v_expires_at);

  insert into public.order_seats(order_id, seat_id, price_category_name, price_minor, currency)
  select v_order_id, s.id, pc.name, pc.price_minor, pc.currency
    from public.seats s join public.price_categories pc on pc.id = s.price_category_id
   where s.id = any(p_seat_ids);

  insert into public.seat_allocations(seat_id, order_id, status, hold_expires_at)
  select seat_id, v_order_id, 'HELD', v_expires_at from unnest(p_seat_ids) seat_id;

  return jsonb_build_object(
    'order_id', v_order_id,
    'order_number', v_order_number,
    'expires_at', v_expires_at,
    'total_minor', v_total_minor,
    'currency', v_currency,
    'seats', v_seats
  );
end;
$$;

create or replace function public.reserve_seats(
  p_event_id uuid,
  p_seat_ids uuid[],
  p_session_id_hash text,
  p_access_token_hash text
) returns jsonb
language sql
security definer
set search_path = pg_catalog, public
as $$
  select public.reserve_seats(
    p_event_id,
    p_seat_ids,
    p_session_id_hash,
    p_access_token_hash,
    null,
    null
  );
$$;

revoke execute on function public.reserve_seats(uuid, uuid[], text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_seats(uuid, uuid[], text, text, uuid, text) to service_role;
revoke execute on function public.reserve_seats(uuid, uuid[], text, text) from public, anon, authenticated;
grant execute on function public.reserve_seats(uuid, uuid[], text, text) to service_role;
