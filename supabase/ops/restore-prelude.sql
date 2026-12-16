-- Prepares an EMPTY throw-away PostgreSQL 17 container so a logical dump of the hosted project
-- (schemas public, auth, supabase_migrations; restored with --no-owner --no-privileges) can be loaded.
-- Idempotent. Never run this against the hosted project.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_auth_admin', 'supabase_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
