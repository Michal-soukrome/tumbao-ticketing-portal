-- Transactional e-mail outbox worker support.
--
-- Job life cycle:
--   PENDING/FAILED --claim--> PROCESSING --complete--> SENT
--                                 |--fail(retryable)--> FAILED (next_attempt_at backoff)
--                                 |--fail(permanent / attempts exhausted)--> DEAD
--                                 |--cancel--> CANCELLED
--   PROCESSING with an expired lease (worker crashed) is claimed again by the next run.
--
-- Duplicate-send protection has two layers:
--   1. claim_token fences completion: a worker whose lease was taken over cannot mark
--      the job SENT or FAILED (complete/fail return CLAIM_LOST / false).
--   2. The mailer sends with an Idempotency-Key derived from (job id, send_generation).
--      send_generation changes ONLY after a definitive rejection, so a crash or timeout
--      (outcome unknown) is retried with the same key and the provider de-duplicates it.

alter table public.email_outbox
  add column claim_token uuid,
  add column locked_at timestamptz,
  add column lease_expires_at timestamptz,
  add column provider_message_id text,
  add column send_generation integer not null default 0 check (send_generation >= 0),
  add constraint email_outbox_processing_has_lease
    check (status <> 'PROCESSING' or (claim_token is not null and lease_expires_at is not null)),
  add constraint email_outbox_sent_has_timestamp
    check (status <> 'SENT' or sent_at is not null);

create index idx_outbox_lease on public.email_outbox (lease_expires_at) where status = 'PROCESSING';
create index idx_outbox_dead on public.email_outbox (updated_at) where status = 'DEAD';

-- Claims up to p_limit due jobs, including jobs whose previous worker vanished.
-- Returns a JSON array so the worker needs no column-name juggling.
create function public.claim_email_outbox(
  p_limit integer default 10,
  p_lease_seconds integer default 300,
  p_max_attempts integer default 8
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_jobs jsonb;
begin
  if p_limit not between 1 and 100 or p_lease_seconds not between 30 and 3600 or p_max_attempts < 1 then
    raise exception using errcode = '22023', message = 'VALIDATION_ERROR';
  end if;

  -- A job whose worker disappeared on its last allowed attempt may or may not have been
  -- delivered. Do not guess: park it for an operator instead of sending it again.
  update public.email_outbox
     set status = 'DEAD', claim_token = null, lease_expires_at = null,
         last_error = 'LEASE_EXPIRED_ON_FINAL_ATTEMPT', updated_at = v_now
   where status = 'PROCESSING' and lease_expires_at <= v_now and attempts >= p_max_attempts;

  with due as (
    select id, status as previous_status
      from public.email_outbox
     where attempts < p_max_attempts
       and ((status in ('PENDING', 'FAILED') and next_attempt_at <= v_now)
         or (status = 'PROCESSING' and lease_expires_at <= v_now))
     order by next_attempt_at, id
     limit p_limit
     for update skip locked
  ), claimed as (
    update public.email_outbox o
       set status = 'PROCESSING', attempts = o.attempts + 1, claim_token = gen_random_uuid(),
           locked_at = v_now, lease_expires_at = v_now + make_interval(secs => p_lease_seconds),
           updated_at = v_now
      from due
     where o.id = due.id
    returning o.id, o.kind, o.order_id, o.recipient, o.payload, o.attempts, o.claim_token,
              o.send_generation, due.previous_status
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', id, 'kind', kind, 'order_id', order_id, 'recipient', recipient, 'payload', payload,
           'attempts', attempts, 'claim_token', claim_token, 'send_generation', send_generation,
           'recovered', previous_status = 'PROCESSING')), '[]'::jsonb)
    into v_jobs from claimed;
  return v_jobs;
end;
$$;

-- Marks a claimed job SENT. Returns false when the claim was lost (lease taken over).
create function public.complete_email_outbox(
  p_id uuid,
  p_claim_token uuid,
  p_provider_message_id text default null
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.email_outbox
     set status = 'SENT', sent_at = statement_timestamp(), provider_message_id = left(p_provider_message_id, 200),
         claim_token = null, lease_expires_at = null, last_error = null, updated_at = statement_timestamp()
   where id = p_id and claim_token = p_claim_token and status = 'PROCESSING';
  return found;
end;
$$;

-- Records a failed send. p_retryable=false (or exhausted attempts) parks the job as DEAD.
-- p_definitive=true means the provider certainly did not send it, so a fresh idempotency
-- key is used next time; leave it false when the outcome is unknown (timeout, 5xx).
-- Returns the new status, or CLAIM_LOST.
create function public.fail_email_outbox(
  p_id uuid,
  p_claim_token uuid,
  p_error text,
  p_retryable boolean default true,
  p_definitive boolean default false,
  p_max_attempts integer default 8
) returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := statement_timestamp();
  v_job public.email_outbox%rowtype;
  v_status public.outbox_status;
  v_delay interval;
begin
  select * into v_job from public.email_outbox
   where id = p_id and claim_token = p_claim_token and status = 'PROCESSING'
   for update;
  if not found then
    return 'CLAIM_LOST';
  end if;

  if p_retryable and v_job.attempts < p_max_attempts then
    v_status := 'FAILED';
    -- 30s, 60s, 120s ... capped at 1h, plus up to 10% jitter.
    v_delay := least(interval '1 hour', interval '30 seconds' * power(2, greatest(v_job.attempts - 1, 0)))
               * (1 + random() * 0.1);
  else
    v_status := 'DEAD';
    v_delay := interval '0';
  end if;

  update public.email_outbox
     set status = v_status,
         next_attempt_at = v_now + v_delay,
         send_generation = send_generation + case when p_definitive then 1 else 0 end,
         last_error = left(coalesce(p_error, 'UNKNOWN'), 500),
         claim_token = null, lease_expires_at = null, updated_at = v_now
   where id = v_job.id;
  return v_status::text;
end;
$$;

-- Gives up on a claimed job that has nothing left to deliver (e.g. refunded before sending).
create function public.cancel_email_outbox(
  p_id uuid,
  p_claim_token uuid,
  p_reason text
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  update public.email_outbox
     set status = 'CANCELLED', last_error = left(coalesce(p_reason, 'CANCELLED'), 500),
         claim_token = null, lease_expires_at = null, updated_at = statement_timestamp()
   where id = p_id and claim_token = p_claim_token and status = 'PROCESSING';
  return found;
end;
$$;

-- Operational view for alerting: stuck or dead jobs. service_role only.
create function public.email_outbox_health()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select jsonb_build_object(
    'dead', (select count(*) from public.email_outbox where status = 'DEAD'),
    'overdue', (select count(*) from public.email_outbox
                 where status in ('PENDING', 'FAILED') and next_attempt_at < statement_timestamp() - interval '10 minutes'),
    'stuck_processing', (select count(*) from public.email_outbox
                          where status = 'PROCESSING' and lease_expires_at < statement_timestamp()),
    'oldest_unsent_age_seconds', (select extract(epoch from statement_timestamp() - min(created_at))::bigint
                                    from public.email_outbox where status in ('PENDING', 'FAILED', 'PROCESSING'))
  );
$$;

revoke execute on function public.claim_email_outbox(integer, integer, integer) from public, anon, authenticated;
revoke execute on function public.complete_email_outbox(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.fail_email_outbox(uuid, uuid, text, boolean, boolean, integer) from public, anon, authenticated;
revoke execute on function public.cancel_email_outbox(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.email_outbox_health() from public, anon, authenticated;
grant execute on function public.claim_email_outbox(integer, integer, integer) to service_role;
grant execute on function public.complete_email_outbox(uuid, uuid, text) to service_role;
grant execute on function public.fail_email_outbox(uuid, uuid, text, boolean, boolean, integer) to service_role;
grant execute on function public.cancel_email_outbox(uuid, uuid, text) to service_role;
grant execute on function public.email_outbox_health() to service_role;
