-- READ-ONLY. One text line per schema object in `public`; run on any database and diff the output.
-- Used to compare the hosted project with what this repository's migrations produce.
-- Safe to run in the Supabase SQL editor or: psql "$URL" -X -A -t -f schema-fingerprint.sql
select line from (
  select 'column ' || c.table_name || '.' || c.column_name || ' ' || c.udt_name || ' nullable=' || c.is_nullable
         || ' default=' || coalesce(c.column_default, '') as line
    from information_schema.columns c
   where c.table_schema = 'public'
  union all
  select 'constraint ' || (select relname from pg_class where oid = conrelid) || ' ' || conname || ' ' || pg_get_constraintdef(oid)
    from pg_constraint where connamespace = 'public'::regnamespace
  union all
  select 'index ' || indexname || ' ' || indexdef from pg_indexes where schemaname = 'public'
  union all
  select 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' order by e.enumsortorder)
    from pg_type t join pg_enum e on e.enumtypid = t.oid
   where t.typnamespace = 'public'::regnamespace group by t.typname
  union all
  select 'rls ' || c.relname || ' enabled=' || c.relrowsecurity
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
  union all
  select 'policy ' || tablename || ' ' || policyname || ' ' || cmd || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '')
    from pg_policies where schemaname = 'public'
  union all
  select 'function public.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') md5=' || md5(pg_get_functiondef(p.oid))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
  union all
  select 'execute public.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') ' || coalesce(nullif(a.grantee::regrole::text, '-'), 'PUBLIC')
    from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
   where p.pronamespace = 'public'::regnamespace and a.privilege_type = 'EXECUTE' and p.prokind in ('f', 'p')
     -- owner/admin roles differ between hosted Supabase and a plain server; only API-facing roles matter
     and coalesce(nullif(a.grantee::regrole::text, '-'), 'PUBLIC') in ('PUBLIC', 'anon', 'authenticated', 'service_role')
  union all
  select 'trigger ' || (select relname from pg_class where oid = tgrelid) || ' ' || tgname from pg_trigger
   where not tgisinternal and tgrelid in (select oid from pg_class where relnamespace = 'public'::regnamespace)
) s
order by line;

