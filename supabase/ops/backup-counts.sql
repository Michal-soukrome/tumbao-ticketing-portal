-- READ-ONLY. Content fingerprint of the data that must survive a backup/restore. One output line per
-- statement: name|row_count|md5-of-sorted-ids. Contains only counts and hashes - no personal data.
-- Run on the hosted database before and after the dump, and on the restored copy; the lines must match.
--   psql -X -A -t -f backup-counts.sql
-- (orders, allocations and statuses may legitimately change on a live project between runs; the
-- hashes below deliberately use ids and configuration only, not statuses.)
select format('%s|%s|%s', 'events', count(*), coalesce(md5(string_agg(concat_ws(',', id, name, event_date, venue, sales_open_at, sales_close_at), ';' order by id)), '')) from public.events;
select format('%s|%s|%s', 'price_categories', count(*), coalesce(md5(string_agg(concat_ws(',', id, event_id, name, price_minor, currency), ';' order by id)), '')) from public.price_categories;
select format('%s|%s|%s', 'seats', count(*), coalesce(md5(string_agg(concat_ws(',', id, event_id, section, row_label, seat_number, price_category_id, is_active), ';' order by id)), '')) from public.seats;
select format('%s|%s|%s', 'admin_users', count(*), coalesce(md5(string_agg(concat_ws(',', id, role, is_active), ';' order by id)), '')) from public.admin_users;
select format('%s|%s|%s', 'orders', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.orders;
select format('%s|%s|%s', 'order_seats', count(*), coalesce(md5(string_agg(concat_ws(',', order_id, seat_id, price_minor), ';' order by order_id, seat_id)), '')) from public.order_seats;
select format('%s|%s|%s', 'tickets', count(*), coalesce(md5(string_agg(concat_ws(',', id, order_id, seat_id, md5(ticket_code), md5(qr_token)), ';' order by id)), '')) from public.tickets;
select format('%s|%s|%s', 'payment_attempts', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.payment_attempts;
select format('%s|%s|%s', 'payment_events', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.payment_events;
select format('%s|%s|%s', 'refunds', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.refunds;
select format('%s|%s|%s', 'email_outbox', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.email_outbox;
select format('%s|%s|%s', 'admin_audit_log', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from public.admin_audit_log;
select format('%s|%s|%s', 'auth_users', count(*), coalesce(md5(string_agg(id::text, ',' order by id)), '')) from auth.users;
select format('%s|%s|%s', 'migration_history', count(*), coalesce(md5(string_agg(version, ',' order by version)), '')) from supabase_migrations.schema_migrations;
