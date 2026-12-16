-- Demo only: marks a pending order as paid and issues tickets without a payment provider.
-- Reachable only through the create-payment Edge Function when DEMO_FAKE_PAYMENT=true.
create or replace function public.demo_fake_pay(
  p_order_id uuid,
  p_access_token_hash text
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.orders%rowtype;
  v_seat_count integer;
  v_held_count integer;
begin
  select * into v_order
    from public.orders
   where id = p_order_id
     and access_token_hash = p_access_token_hash
   for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
  end if;
  if v_order.status = 'PAID' then
    return;
  end if;
  if v_order.status <> 'PENDING' or v_order.expires_at <= statement_timestamp() then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_PAYABLE';
  end if;
  if v_order.customer_email is null then
    raise exception using errcode = 'P0001', message = 'CUSTOMER_REQUIRED';
  end if;

  select count(*) into v_seat_count from public.order_seats where order_id = v_order.id;
  select count(*) into v_held_count
    from public.seat_allocations
   where order_id = v_order.id and status = 'HELD';
  if v_seat_count = 0 or v_seat_count <> v_held_count then
    raise exception using errcode = 'P0001', message = 'PAYMENT_RECONCILIATION_REQUIRED';
  end if;

  update public.seat_allocations
     set status = 'SOLD', hold_expires_at = null, updated_at = statement_timestamp()
   where order_id = v_order.id and status = 'HELD';

  insert into public.tickets (order_id, seat_id, ticket_code, qr_token)
  select v_order.id,
         os.seat_id,
         'TMB-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
         'tumbao_ticket_' || replace(gen_random_uuid()::text, '-', '')
    from public.order_seats os
   where os.order_id = v_order.id;

  update public.orders
     set status = 'PAID', paid_at = statement_timestamp()
   where id = v_order.id;
end;
$$;

revoke execute on function public.demo_fake_pay(uuid, text) from public, anon, authenticated;
grant execute on function public.demo_fake_pay(uuid, text) to service_role;
