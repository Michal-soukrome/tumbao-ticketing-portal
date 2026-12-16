-- Order cancellation gate.
--
-- Cancelling an order with an open provider session is two steps that cannot share one transaction:
-- (1) settle/expire the session at the provider, (2) cancel the order and release the seats.
-- Between them nobody may start a NEW payment attempt, and if the provider cannot be reached the
-- seats must stay held. This migration adds the gate that makes that safe, and nothing else:
--   * orders.cancel_requested_at           - set under the order row lock by begin_order_cancellation
--   * create_payment_attempt()             - refuses (ORDER_NOT_PAYABLE) while the gate is set
--   * begin_order_cancellation()           - sets the gate, returns the open attempts to settle
--   * abort_order_cancellation()           - clears the gate again (provider unavailable / ambiguous)
-- A payment that completes while the gate is set is still finalized normally (finalize_payment does not
-- look at the gate), so a paid order can never be cancelled: cancel_pending_order() only accepts PENDING.
-- cancel_pending_order() itself is unchanged. No data is modified.

alter table public.orders add column cancel_requested_at timestamptz;

create or replace function public.create_payment_attempt(
  p_order_id uuid,
  p_access_token_hash text,
  p_provider text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_order public.orders%rowtype;
  v_attempt public.payment_attempts%rowtype;
  v_seat_count integer;
  v_held_count integer;
  v_reused boolean := false;
begin
  if p_order_id is null or nullif(p_access_token_hash, '') is null
     or p_provider is null or p_provider !~ '^[a-z][a-z0-9_]{1,31}$' then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  if p_provider = 'demo' and not public.demo_payments_enabled() then
    raise exception using errcode = 'P0001', message = 'DEMO_PAYMENTS_DISABLED';
  end if;

  select * into v_order from public.orders
   where id = p_order_id and access_token_hash = p_access_token_hash
   for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
  end if;
  if v_order.status <> 'PENDING' or v_order.expires_at <= v_now or v_order.cancel_requested_at is not null then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_PAYABLE';
  end if;
  if nullif(btrim(v_order.customer_email), '') is null then
    raise exception using errcode = 'P0001', message = 'CUSTOMER_REQUIRED';
  end if;

  select count(*) into v_seat_count from public.order_seats where order_id = v_order.id;
  select count(*) into v_held_count from public.seat_allocations
   where order_id = v_order.id and status = 'HELD' and hold_expires_at > v_now;
  if v_seat_count = 0 or v_seat_count <> v_held_count then
    raise exception using errcode = 'P0001', message = 'PAYMENT_RECONCILIATION_REQUIRED';
  end if;

  select * into v_attempt from public.payment_attempts
   where order_id = v_order.id and provider = p_provider and status in ('CREATED', 'PENDING')
     and amount_minor = v_order.total_minor and currency = v_order.currency
   order by created_at desc limit 1 for update;
  if found then
    v_reused := true;
  else
    insert into public.payment_attempts (order_id, provider, amount_minor, currency)
    values (v_order.id, p_provider, v_order.total_minor, v_order.currency)
    returning * into v_attempt;
  end if;

  return jsonb_build_object(
    'payment_attempt_id', v_attempt.id,
    'idempotency_key', v_attempt.idempotency_key,
    'provider', v_attempt.provider,
    'amount_minor', v_attempt.amount_minor,
    'currency', v_attempt.currency,
    'provider_ref', v_attempt.provider_ref,
    'redirect_url', v_attempt.redirect_url,
    'reused', v_reused
  );
end;
$$;

create function public.begin_order_cancellation(
  p_order_id uuid,
  p_access_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order from public.orders
   where id = p_order_id and access_token_hash = p_access_token_hash
   for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
  end if;
  if v_order.status <> 'PENDING' then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_CANCELLABLE';
  end if;

  update public.orders
     set cancel_requested_at = coalesce(cancel_requested_at, statement_timestamp())
   where id = v_order.id;

  return coalesce((
    select jsonb_agg(jsonb_build_object('id', a.id, 'provider', a.provider, 'provider_ref', a.provider_ref) order by a.created_at)
      from public.payment_attempts a
     where a.order_id = v_order.id and a.status in ('CREATED', 'PENDING')
  ), '[]'::jsonb);
end;
$$;

create function public.abort_order_cancellation(
  p_order_id uuid,
  p_access_token_hash text
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.orders
     set cancel_requested_at = null
   where id = p_order_id and access_token_hash = p_access_token_hash and status = 'PENDING';
end;
$$;

revoke execute on function public.begin_order_cancellation(uuid, text) from public, anon, authenticated;
revoke execute on function public.abort_order_cancellation(uuid, text) from public, anon, authenticated;
grant execute on function public.begin_order_cancellation(uuid, text) to service_role;
grant execute on function public.abort_order_cancellation(uuid, text) to service_role;
