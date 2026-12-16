-- Provider-independent payment finalization, ticket issuance and demo isolation.
--
-- LOCK ORDER (every transaction that takes more than one of these must follow it):
--   1. orders            (one row, FOR UPDATE)
--   2. payment_attempts  (one row, FOR UPDATE)
--   3. seats             (FOR UPDATE, ascending id)
--   4. seat_allocations  (FOR UPDATE, ascending seat_id)
--   5. everything else   (tickets, email_outbox, payment_events, refunds, audit log)
-- reserve_seats() locks only 3 -> 4 for new orders and 1 -> 3 -> 4 when it replaces a
-- cancelled order. cancel_pending_order() and expire_stale_orders() lock 1 -> 4.
-- expire_stale_orders() never waits for an order lock (SKIP LOCKED), so the sweeper
-- cannot sit in a cycle with a finalization.

-- ---------------------------------------------------------------------------
-- Provider-agnostic payment attempts
-- ---------------------------------------------------------------------------
alter table public.payment_attempts drop constraint if exists payment_attempts_provider_check;
alter table public.payment_attempts
  add constraint payment_attempts_provider_slug check (provider ~ '^[a-z][a-z0-9_]{1,31}$');

-- One automatic refund request per payment attempt, however often it is re-notified.
create unique index uq_refunds_auto_per_attempt on public.refunds (payment_attempt_id)
  where requested_by is null and reason like 'AUTO\_%';

-- ---------------------------------------------------------------------------
-- Demo isolation: demo payments are off unless this flag is switched on by hand
-- (supabase/demo/enable-demo-payments.sql). Production never runs that script.
-- ---------------------------------------------------------------------------
create table public.app_flags (
  key text primary key,
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.app_flags enable row level security;
revoke all on public.app_flags from public, anon, authenticated;
grant all on public.app_flags to service_role;
insert into public.app_flags (key, enabled) values ('demo_payments', false);
comment on table public.app_flags is 'Operational switches. demo_payments must stay false everywhere that takes real money.';

create function public.demo_payments_enabled()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce((select enabled from public.app_flags where key = 'demo_payments'), false);
$$;
revoke execute on function public.demo_payments_enabled() from public, anon, authenticated;
grant execute on function public.demo_payments_enabled() to service_role;

-- ---------------------------------------------------------------------------
-- Credential generation (CSPRNG: pgcrypto gen_random_bytes -> OS random source)
-- ---------------------------------------------------------------------------
-- 256-bit bearer token carried in the QR code.
create function public.generate_qr_token()
returns text
language sql
volatile
set search_path = pg_catalog, public
as $$
  select 'tumbao_ticket_' || translate(rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='), '+/', '-_');
$$;

-- Manual fallback code: 10 symbols of a 32-symbol alphabet (50 bits, no I/L/O/U).
-- The byte is masked with 31, so every symbol is equally likely (no modulo bias).
create function public.generate_ticket_code()
returns text
language plpgsql
volatile
set search_path = pg_catalog, public
as $$
declare
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_bytes bytea := extensions.gen_random_bytes(10);
  v_code text := '';
  v_index integer;
begin
  for v_index in 0..9 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, v_index) & 31) + 1, 1);
  end loop;
  return 'TMB-' || substr(v_code, 1, 5) || '-' || substr(v_code, 6, 5);
end;
$$;
revoke execute on function public.generate_qr_token() from public, anon, authenticated, service_role;
revoke execute on function public.generate_ticket_code() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Payment attempt lifecycle (called by a provider adapter through an Edge Function)
-- ---------------------------------------------------------------------------
-- Creates, or reuses, a payment attempt. The amount and currency come from the order;
-- nothing is accepted from the browser.
create function public.create_payment_attempt(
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
  if v_order.status <> 'PENDING' or v_order.expires_at <= v_now then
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

-- Stores the provider's reference and hosted-page URL after the adapter created the session.
create function public.attach_provider_session(
  p_payment_attempt_id uuid,
  p_provider text,
  p_provider_ref text,
  p_redirect_url text default null,
  p_provider_status text default null
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_attempt public.payment_attempts%rowtype;
begin
  if p_payment_attempt_id is null or nullif(btrim(p_provider_ref), '') is null then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  select * into v_attempt from public.payment_attempts where id = p_payment_attempt_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'PAYMENT_ATTEMPT_NOT_FOUND';
  end if;
  if v_attempt.provider <> p_provider then
    raise exception using errcode = 'P0001', message = 'PROVIDER_MISMATCH';
  end if;
  if v_attempt.status not in ('CREATED', 'PENDING') then
    raise exception using errcode = 'P0001', message = 'PAYMENT_ATTEMPT_NOT_OPEN';
  end if;
  if v_attempt.provider_ref is not null and v_attempt.provider_ref <> p_provider_ref then
    raise exception using errcode = 'P0001', message = 'PROVIDER_REF_CONFLICT';
  end if;
  begin
    update public.payment_attempts
       set provider_ref = p_provider_ref,
           redirect_url = coalesce(p_redirect_url, redirect_url),
           provider_status = coalesce(p_provider_status, provider_status),
           status = 'PENDING',
           updated_at = statement_timestamp()
     where id = v_attempt.id;
  exception when unique_violation then
    raise exception using errcode = 'P0001', message = 'PROVIDER_REF_CONFLICT';
  end;
end;
$$;

-- Records a provider-reported failure or cancellation. Never touches an order or its
-- seats, and never overwrites a PAID / RECONCILIATION_REQUIRED attempt.
create function public.mark_payment_attempt_failed(
  p_payment_attempt_id uuid,
  p_provider text,
  p_status text,
  p_failure_code text default null,
  p_failure_message text default null
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_attempt public.payment_attempts%rowtype;
begin
  if p_status not in ('FAILED', 'CANCELLED') then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;
  select * into v_attempt from public.payment_attempts where id = p_payment_attempt_id for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'PAYMENT_ATTEMPT_NOT_FOUND';
  end if;
  if v_attempt.provider <> p_provider then
    raise exception using errcode = 'P0001', message = 'PROVIDER_MISMATCH';
  end if;
  if v_attempt.status in ('CREATED', 'PENDING') then
    update public.payment_attempts
       set status = p_status::public.payment_status,
           failure_code = left(p_failure_code, 100),
           failure_message = left(p_failure_message, 500),
           updated_at = statement_timestamp()
     where id = v_attempt.id
     returning * into v_attempt;
  end if;
  return jsonb_build_object('payment_attempt_id', v_attempt.id, 'payment_status', v_attempt.status);
end;
$$;

-- ---------------------------------------------------------------------------
-- finalize_payment(): the single entry point for "the provider says this is paid".
--
-- CONTRACT for provider adapters (GoPay, Stripe, bank transfer, ...):
--   The adapter authenticates the callback and independently confirms the payment
--   with the provider BEFORE calling this function, then passes only verified facts:
--     p_payment_attempt_id    local attempt created by create_payment_attempt()
--     p_provider              adapter slug; must equal the attempt's provider
--     p_provider_ref          provider transaction id (bank transfer: bank transaction id)
--     p_provider_event_id     unique, DETERMINISTIC id of this provider fact (e.g. Stripe
--                             event id, or '<payment id>:PAID' for providers without one)
--     p_verified_amount_minor amount actually paid, converted by the adapter to the same
--                             minor units as orders.total_minor
--     p_verified_currency     ISO 4217 code actually paid
--     p_payload_hash          hash of the verified provider response (audit/dedupe)
--   It never raises for business outcomes, so that the outcome is recorded durably:
--     FINALIZED                paid; seats SOLD, tickets issued, confirmation e-mail queued
--     ALREADY_FINALIZED        this attempt was already finalized (idempotent)
--     DUPLICATE_EVENT          this provider event id was already processed (idempotent)
--     DUPLICATE_PAYMENT        order already paid by another attempt; second charge is
--                              flagged RECONCILIATION_REQUIRED and a refund is requested
--     RECONCILIATION_REQUIRED  money received but the order cannot be honoured (amount or
--                              currency mismatch, seat taken by someone else, ...)
--   It raises only for contract violations (bad input, unknown attempt, provider mismatch,
--   reused event id). `needs_attention` in the result is true whenever a human must act.
-- ---------------------------------------------------------------------------
create function public.finalize_payment(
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
  else
    -- PENDING, EXPIRED or CANCELLED: honour the payment only if every seat is still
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

revoke execute on function public.create_payment_attempt(uuid, text, text) from public, anon, authenticated;
revoke execute on function public.attach_provider_session(uuid, text, text, text, text) from public, anon, authenticated;
revoke execute on function public.mark_payment_attempt_failed(uuid, text, text, text, text) from public, anon, authenticated;
revoke execute on function public.finalize_payment(uuid, text, text, text, bigint, text, text, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.create_payment_attempt(uuid, text, text) to service_role;
grant execute on function public.attach_provider_session(uuid, text, text, text, text) to service_role;
grant execute on function public.mark_payment_attempt_failed(uuid, text, text, text, text) to service_role;
grant execute on function public.finalize_payment(uuid, text, text, text, bigint, text, text, timestamptz, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Lock-order review fixes (behaviour unchanged, only how locks are taken)
-- ---------------------------------------------------------------------------
-- Sweeper: never waits for an order that a payment/cancel is working on (SKIP LOCKED) and
-- takes allocation locks in ascending seat_id like every other transaction.
create or replace function public.expire_stale_orders()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare v_count integer;
begin
  with candidates as (
    select id from public.orders
     where status = 'PENDING' and expires_at <= statement_timestamp()
     order by id
     for update skip locked
  ), expired as (
    update public.orders o set status = 'EXPIRED'
      from candidates c where o.id = c.id
    returning o.id
  ), locked as (
    select a.seat_id from public.seat_allocations a
     where a.order_id in (select id from candidates) and a.status = 'HELD'
     order by a.seat_id
     for update
  ), released as (
    delete from public.seat_allocations a
     where a.seat_id in (select seat_id from locked) and a.status = 'HELD'
    returning a.seat_id
  )
  select count(*) into v_count from expired;
  return v_count;
end;
$$;

-- Same behaviour as before; allocation rows are now locked in ascending seat_id.
create or replace function public.cancel_pending_order(
  p_order_id uuid,
  p_access_token_hash text
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order
    from public.orders
   where id = p_order_id
     and access_token_hash = p_access_token_hash
   for update;

  if not found then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
  end if;
  if v_order.status <> 'PENDING' then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_CANCELLABLE';
  end if;

  update public.orders
     set status = 'CANCELLED', cancelled_at = statement_timestamp()
   where id = v_order.id;

  perform 1 from public.seat_allocations
   where order_id = v_order.id and status = 'HELD'
   order by seat_id for update;
  delete from public.seat_allocations
   where order_id = v_order.id and status = 'HELD';
end;
$$;

-- ---------------------------------------------------------------------------
-- Demo fake pay now goes through the real finalization path and is off by default.
-- ---------------------------------------------------------------------------
create or replace function public.demo_fake_pay(
  p_order_id uuid,
  p_access_token_hash text
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_status public.order_status;
  v_attempt jsonb;
  v_result jsonb;
begin
  if not public.demo_payments_enabled() then
    raise exception using errcode = 'P0001', message = 'DEMO_PAYMENTS_DISABLED';
  end if;

  select status into v_status from public.orders
   where id = p_order_id and access_token_hash = p_access_token_hash;
  if not found then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_FOUND';
  end if;
  if v_status = 'PAID' then
    return;
  end if;

  v_attempt := public.create_payment_attempt(p_order_id, p_access_token_hash, 'demo');
  v_result := public.finalize_payment(
    (v_attempt ->> 'payment_attempt_id')::uuid, 'demo',
    'demo-' || (v_attempt ->> 'payment_attempt_id'),
    'demo-event-' || (v_attempt ->> 'payment_attempt_id'),
    (v_attempt ->> 'amount_minor')::bigint, v_attempt ->> 'currency', 'demo', null, '{}'::jsonb);
  if v_result ->> 'outcome' not in ('FINALIZED', 'ALREADY_FINALIZED') then
    raise exception using errcode = 'P0001', message = 'PAYMENT_RECONCILIATION_REQUIRED';
  end if;
end;
$$;
