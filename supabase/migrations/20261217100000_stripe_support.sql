-- Stripe support, and a tighter late-payment policy.
--
-- 1. finalize_payment(): an order the customer EXPLICITLY CANCELLED is never revived by a
--    late payment. It goes to reconciliation (reason ORDER_CANCELLED, refund requested) and
--    stays CANCELLED. An EXPIRED order is still honoured if every seat is free, because an
--    expiry is the system running out of time, not a decision by the customer.
--    (Body is the previous definition plus that one branch.)
-- 2. Read/maintenance helpers for a hosted-checkout adapter: get_payment_checkout_context(),
--    list_stale_payment_sessions(), record_payment_anomaly().
create or replace function public.finalize_payment(
  p_payment_attempt_id uuid,
  p_provider text,
  p_provider_ref text,
  p_provider_event_id text,
  p_verified_amount_minor bigint,
  p_verified_currency text,
  p_payload_hash text,
  p_paid_at timestamptz default null,
  p_metadata jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_currency char(3);
  v_order_id uuid;
  v_order public.orders%rowtype;
  v_attempt public.payment_attempts%rowtype;
  v_event_row_id uuid;
  v_existing_event public.payment_events%rowtype;
  v_seat_ids uuid[];
  v_seat_count integer;
  v_sellable_count integer;
  v_own_held integer := 0;
  v_own_sold integer := 0;
  v_foreign_live integer := 0;
  v_foreign_expired integer := 0;
  v_active_tickets integer := 0;
  v_outcome text;
  v_reason text;
  v_already boolean := false;
  v_late boolean := false;
  v_ready boolean := false;
  v_tickets integer := 0;
  v_email_queued boolean := false;
  v_seat_id uuid;
  v_try integer;
  v_detail jsonb;
  v_result jsonb;
begin
  if p_payment_attempt_id is null
     or nullif(btrim(p_provider), '') is null
     or nullif(btrim(p_provider_ref), '') is null
     or nullif(btrim(p_provider_event_id), '') is null
     or nullif(btrim(p_payload_hash), '') is null
     or p_verified_amount_minor is null or p_verified_amount_minor < 0
     or p_verified_currency is null or p_verified_currency !~ '^[A-Za-z]{3}$'
     or p_metadata is null or jsonb_typeof(p_metadata) <> 'object' or length(p_metadata::text) > 4096 then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  v_currency := upper(p_verified_currency);
  if p_provider = 'demo' and not public.demo_payments_enabled() then
    raise exception using errcode = 'P0001', message = 'DEMO_PAYMENTS_DISABLED';
  end if;

  -- Lock order: order, then attempt (see header).
  select order_id into v_order_id from public.payment_attempts where id = p_payment_attempt_id;
  if not found then
    raise exception using errcode = 'P0001', message = 'PAYMENT_ATTEMPT_NOT_FOUND';
  end if;
  select * into v_order from public.orders where id = v_order_id for update;
  select * into v_attempt from public.payment_attempts where id = p_payment_attempt_id for update;
  if v_attempt.provider <> p_provider then
    raise exception using errcode = 'P0001', message = 'PROVIDER_MISMATCH';
  end if;

  -- Duplicate webhook / re-delivery of the same provider fact: no side effects at all.
  insert into public.payment_events (provider, provider_event_id, payment_attempt_id, payload_hash)
  values (p_provider, p_provider_event_id, v_attempt.id, p_payload_hash)
  on conflict (provider, provider_event_id) do nothing
  returning id into v_event_row_id;
  if v_event_row_id is null then
    select * into v_existing_event from public.payment_events
     where provider = p_provider and provider_event_id = p_provider_event_id;
    if v_existing_event.payment_attempt_id is distinct from v_attempt.id then
      raise exception using errcode = 'P0001', message = 'PROVIDER_EVENT_ID_REUSED';
    end if;
    if v_existing_event.payload_hash <> p_payload_hash then
      insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
      values ('PAYMENT_EVENT_PAYLOAD_CONFLICT', 'payment_attempt', v_attempt.id::text,
              jsonb_build_object('provider_event_id', p_provider_event_id));
    end if;
    return jsonb_build_object(
      'outcome', 'DUPLICATE_EVENT',
      'original_outcome', v_existing_event.metadata ->> 'outcome',
      'order_id', v_order.id, 'order_number', v_order.order_number, 'order_status', v_order.status,
      'payment_attempt_id', v_attempt.id, 'payment_status', v_attempt.status,
      'needs_attention', v_attempt.status = 'RECONCILIATION_REQUIRED'
    );
  end if;

  -- Decide the outcome from the verified facts. Nothing is written until it is known.
  if v_attempt.status = 'PAID' then
    v_outcome := 'ALREADY_FINALIZED';
    if p_provider_ref <> coalesce(v_attempt.provider_ref, p_provider_ref)
       or p_verified_amount_minor <> v_attempt.amount_minor or v_currency <> v_attempt.currency then
      insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
      values ('PAYMENT_NOTIFICATION_INCONSISTENT', 'payment_attempt', v_attempt.id::text,
              jsonb_build_object('provider_event_id', p_provider_event_id,
                'verified_amount_minor', p_verified_amount_minor, 'verified_currency', v_currency,
                'expected_amount_minor', v_attempt.amount_minor, 'expected_currency', v_attempt.currency));
      v_reason := 'NOTIFICATION_INCONSISTENT';
    end if;
  elsif v_attempt.status = 'RECONCILIATION_REQUIRED' then
    v_outcome := 'RECONCILIATION_REQUIRED';
    v_reason := v_attempt.failure_code;
    v_already := true;
  elsif v_attempt.provider_ref is not null and v_attempt.provider_ref <> p_provider_ref then
    v_reason := 'PROVIDER_REF_MISMATCH';
  elsif p_verified_amount_minor <> v_attempt.amount_minor or p_verified_amount_minor <> v_order.total_minor then
    v_reason := 'AMOUNT_MISMATCH';
  elsif v_currency <> v_attempt.currency or v_currency <> v_order.currency then
    v_reason := 'CURRENCY_MISMATCH';
  elsif v_order.status = 'PAID' then
    v_reason := 'DUPLICATE_PAYMENT';
  elsif v_order.status = 'RECONCILIATION_REQUIRED' then
    v_reason := 'ORDER_IN_RECONCILIATION';
  elsif v_order.status = 'CANCELLED' then
    -- The customer explicitly cancelled this order. A payment that still arrives is never
    -- allowed to revive it, even if the seats happen to be free: it is refunded instead.
    v_reason := 'ORDER_CANCELLED';
  else
    -- PENDING or EXPIRED: honour the payment only if every seat is still
    -- this order's own hold or is free. A seat of another order is never touched.
    select array_agg(seat_id order by seat_id) into v_seat_ids
      from public.order_seats where order_id = v_order.id;
    v_seat_count := coalesce(cardinality(v_seat_ids), 0);
    if v_seat_count = 0 then
      v_reason := 'ORDER_HAS_NO_SEATS';
    else
      perform 1 from public.seats where id = any(v_seat_ids) order by id for update;
      perform 1 from public.seat_allocations where seat_id = any(v_seat_ids) order by seat_id for update;

      select count(*) into v_sellable_count from public.seats
       where id = any(v_seat_ids) and is_active and event_id = v_order.event_id;
      select count(*) into v_active_tickets from public.tickets
       where seat_id = any(v_seat_ids) and status in ('VALID', 'CHECKED_IN');
      select count(*) filter (where a.order_id = v_order.id and a.status = 'HELD'),
             count(*) filter (where a.order_id = v_order.id and a.status = 'SOLD'),
             count(*) filter (where a.order_id <> v_order.id
                              and (a.status = 'SOLD' or a.hold_expires_at > v_now)),
             count(*) filter (where a.order_id <> v_order.id
                              and a.status = 'HELD' and a.hold_expires_at <= v_now)
        into v_own_held, v_own_sold, v_foreign_live, v_foreign_expired
        from public.seat_allocations a where a.seat_id = any(v_seat_ids);

      if v_sellable_count <> v_seat_count then
        v_reason := 'SEAT_NOT_SELLABLE';
      elsif v_foreign_live > 0 or v_own_sold > 0 then
        v_reason := 'SEAT_CONFLICT';
      elsif v_active_tickets > 0 then
        v_reason := 'TICKET_CONFLICT';
      else
        v_ready := true;
        v_late := v_order.status <> 'PENDING' or v_own_held < v_seat_count or v_order.expires_at <= v_now;
      end if;
    end if;
  end if;

  if v_ready then
    -- Seats other orders held but let expire are reclaimed exactly as reserve_seats() does.
    if v_foreign_expired > 0 then
      delete from public.seat_allocations
       where seat_id = any(v_seat_ids) and order_id <> v_order.id
         and status = 'HELD' and hold_expires_at <= v_now;
    end if;
    update public.seat_allocations
       set status = 'SOLD', hold_expires_at = null, updated_at = v_now
     where order_id = v_order.id and seat_id = any(v_seat_ids) and status = 'HELD';
    insert into public.seat_allocations (seat_id, order_id, status)
    select s, v_order.id, 'SOLD' from unnest(v_seat_ids) as s
     where not exists (select 1 from public.seat_allocations a where a.seat_id = s);
    if (select count(*) from public.seat_allocations
         where order_id = v_order.id and status = 'SOLD' and seat_id = any(v_seat_ids)) <> v_seat_count then
      raise exception using errcode = 'XX000', message = 'INVENTORY_INVARIANT_VIOLATED';
    end if;

    update public.payment_attempts
       set status = 'PAID', provider_ref = p_provider_ref, provider_status = 'PAID',
           paid_at = coalesce(p_paid_at, v_now), failure_code = null, failure_message = null,
           updated_at = v_now
     where id = v_attempt.id;
    update public.orders
       set status = 'PAID', paid_at = v_now, cancelled_at = null
     where id = v_order.id;

    foreach v_seat_id in array v_seat_ids loop
      for v_try in 1..5 loop
        begin
          insert into public.tickets (order_id, seat_id, ticket_code, qr_token)
          values (v_order.id, v_seat_id, public.generate_ticket_code(), public.generate_qr_token());
          v_tickets := v_tickets + 1;
          exit;
        exception when unique_violation then
          if v_try = 5 then raise; end if;
        end;
      end loop;
    end loop;

    if nullif(btrim(v_order.customer_email), '') is not null then
      insert into public.email_outbox (kind, dedupe_key, order_id, recipient, payload)
      values ('order_confirmation', 'order-confirmation:' || v_order.id, v_order.id, v_order.customer_email,
              jsonb_build_object('order_id', v_order.id, 'order_number', v_order.order_number))
      on conflict (dedupe_key) do nothing;
      v_email_queued := found;
    else
      insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
      values ('CONFIRMATION_EMAIL_NOT_QUEUED', 'order', v_order.id::text,
              jsonb_build_object('reason', 'NO_RECIPIENT'));
    end if;
    if v_late then
      insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
      values ('PAYMENT_FINALIZED_LATE', 'order', v_order.id::text,
              jsonb_build_object('previous_order_status', v_order.status,
                'own_holds_remaining', v_own_held, 'seats', v_seat_count));
    end if;
    v_outcome := 'FINALIZED';
    v_order.status := 'PAID';
    v_attempt.status := 'PAID';
  elsif v_outcome is null or (v_outcome = 'RECONCILIATION_REQUIRED' and not v_already) then
    -- Money was received that cannot be turned into tickets: flag it, never drop it.
    v_outcome := case when v_reason = 'DUPLICATE_PAYMENT' then 'DUPLICATE_PAYMENT' else 'RECONCILIATION_REQUIRED' end;
    v_detail := jsonb_build_object(
      'provider_event_id', p_provider_event_id, 'provider_ref', p_provider_ref,
      'verified_amount_minor', p_verified_amount_minor, 'verified_currency', v_currency,
      'expected_amount_minor', v_order.total_minor, 'expected_currency', v_order.currency,
      'order_status', v_order.status, 'foreign_live_allocations', v_foreign_live,
      'own_sold_allocations', v_own_sold, 'active_tickets', v_active_tickets);
    update public.payment_attempts
       set status = 'RECONCILIATION_REQUIRED', provider_ref = coalesce(provider_ref, p_provider_ref),
           provider_status = 'PAID', paid_at = coalesce(p_paid_at, v_now),
           failure_code = v_reason, failure_message = left(v_detail::text, 500), updated_at = v_now
     where id = v_attempt.id;
    v_attempt.status := 'RECONCILIATION_REQUIRED';
    if v_reason in ('SEAT_CONFLICT', 'SEAT_NOT_SELLABLE', 'TICKET_CONFLICT', 'ORDER_HAS_NO_SEATS') then
      -- The order can no longer be completed automatically. Release only its own stale
      -- holds; allocations that belong to other orders are left exactly as they are.
      update public.orders set status = 'RECONCILIATION_REQUIRED' where id = v_order.id;
      delete from public.seat_allocations where order_id = v_order.id and status = 'HELD';
      v_order.status := 'RECONCILIATION_REQUIRED';
    end if;
    if p_verified_amount_minor > 0 then
      insert into public.refunds (order_id, payment_attempt_id, provider, provider_ref,
                                  amount_minor, currency, status, reason)
      values (v_order.id, v_attempt.id, v_attempt.provider, p_provider_ref,
              p_verified_amount_minor, v_currency, 'REQUESTED', 'AUTO_' || v_reason)
      on conflict do nothing;
    end if;
    insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
    values (case when v_reason = 'DUPLICATE_PAYMENT' then 'PAYMENT_DUPLICATE_DETECTED'
                 else 'PAYMENT_RECONCILIATION_REQUIRED' end,
            'payment_attempt', v_attempt.id::text,
            v_detail || jsonb_build_object('reason', v_reason, 'order_id', v_order.id));
  end if;

  select count(*) into v_tickets from public.tickets where order_id = v_order.id and status <> 'VOID';

  v_result := jsonb_build_object(
    'outcome', v_outcome,
    'reason', v_reason,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'order_status', v_order.status,
    'payment_attempt_id', v_attempt.id,
    'payment_status', v_attempt.status,
    'late', v_late,
    'tickets', case when v_outcome in ('FINALIZED', 'ALREADY_FINALIZED') then v_tickets else 0 end,
    'email_queued', v_email_queued,
    'needs_attention', v_outcome in ('DUPLICATE_PAYMENT', 'RECONCILIATION_REQUIRED') or v_reason is not null
  );

  update public.payment_events
     set processed_at = v_now,
         metadata = jsonb_build_object('outcome', v_outcome, 'reason', v_reason,
                      'provider_ref', p_provider_ref, 'verified_amount_minor', p_verified_amount_minor,
                      'verified_currency', v_currency, 'provider', p_metadata)
   where id = v_event_row_id;
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Everything a hosted-checkout adapter needs to build a session, read atomically.
-- Amounts and currency come from the database only.
-- ---------------------------------------------------------------------------
create function public.get_payment_checkout_context(p_payment_attempt_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_result jsonb;
begin
  select jsonb_build_object(
           'payment_attempt_id', a.id,
           'provider', a.provider,
           'provider_ref', a.provider_ref,
           'redirect_url', a.redirect_url,
           'attempt_status', a.status,
           'attempt_created_epoch', extract(epoch from a.created_at)::bigint,
           'idempotency_key', a.idempotency_key,
           'amount_minor', a.amount_minor,
           'currency', a.currency,
           'order_id', o.id,
           'order_number', o.order_number,
           'order_status', o.status,
           'order_expires_epoch', extract(epoch from o.expires_at)::bigint,
           'order_total_minor', o.total_minor,
           'order_currency', o.currency,
           'customer_email', o.customer_email,
           'event_name', e.name,
           'lines', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'seat_id', s.id, 'section', s.section, 'row_label', s.row_label,
                      'seat_number', s.seat_number, 'price_category_name', os.price_category_name,
                      'price_minor', os.price_minor, 'currency', os.currency)
                    order by s.section, s.row_label, s.seat_number)
               from public.order_seats os join public.seats s on s.id = os.seat_id
              where os.order_id = o.id), '[]'::jsonb)
         )
    into v_result
    from public.payment_attempts a
    join public.orders o on o.id = a.order_id
    join public.events e on e.id = o.event_id
   where a.id = p_payment_attempt_id;
  if v_result is null then
    raise exception using errcode = 'P0001', message = 'PAYMENT_ATTEMPT_NOT_FOUND';
  end if;
  return v_result;
end;
$$;

-- Open provider sessions whose order can no longer be paid on time (hold over, expired,
-- cancelled, reconciliation). The adapter expires them at the provider so the customer
-- cannot pay for something we have stopped holding.
create function public.list_stale_payment_sessions(p_provider text, p_limit integer default 50)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(row_to_json(t)::jsonb), '[]'::jsonb)
    from (
      select a.id as payment_attempt_id, a.provider_ref, o.id as order_id, o.status as order_status
        from public.payment_attempts a join public.orders o on o.id = a.order_id
       where a.provider = p_provider and a.status in ('CREATED', 'PENDING')
         and a.provider_ref is not null
         and (o.status <> 'PENDING' or o.expires_at <= statement_timestamp())
       order by a.created_at
       limit least(greatest(p_limit, 1), 200)
    ) t;
$$;

-- A provider reported money we cannot attribute to any attempt. Durable, searchable, never silent.
create function public.record_payment_anomaly(
  p_provider text,
  p_provider_ref text,
  p_reason text,
  p_details jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if nullif(btrim(p_provider), '') is null or nullif(btrim(p_reason), '') is null
     or p_details is null or jsonb_typeof(p_details) <> 'object' or length(p_details::text) > 4096 then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  insert into public.admin_audit_log (action, entity_type, entity_id, metadata)
  values ('PAYMENT_ANOMALY', 'payment_provider_object', left(p_provider_ref, 200),
          jsonb_build_object('provider', p_provider, 'reason', left(p_reason, 100), 'details', p_details));
end;
$$;

revoke execute on function public.get_payment_checkout_context(uuid) from public, anon, authenticated;
revoke execute on function public.list_stale_payment_sessions(text, integer) from public, anon, authenticated;
revoke execute on function public.record_payment_anomaly(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.get_payment_checkout_context(uuid) to service_role;
grant execute on function public.list_stale_payment_sessions(text, integer) to service_role;
grant execute on function public.record_payment_anomaly(text, text, text, jsonb) to service_role;
-- Attempt lookup for webhook handling (single RPC surface for the adapter).
create function public.get_payment_attempt(p_payment_attempt_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
           'id', a.id, 'order_id', a.order_id, 'provider', a.provider, 'provider_ref', a.provider_ref,
           'status', a.status, 'amount_minor', a.amount_minor, 'currency', a.currency)
    from public.payment_attempts a where a.id = p_payment_attempt_id;
$$;
revoke execute on function public.get_payment_attempt(uuid) from public, anon, authenticated;
grant execute on function public.get_payment_attempt(uuid) to service_role;
