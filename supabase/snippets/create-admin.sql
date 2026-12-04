-- Run once in the Supabase SQL editor AFTER creating the user in
-- Dashboard -> Authentication -> Users (Add user, "Auto confirm user" on).
-- Replace the e-mail; use role 'SCANNER' for door staff.
insert into public.admin_users (id, full_name, role)
select id, 'Admin', 'ADMIN'
  from auth.users
 where email = 'jirak5@seznam.cz'
on conflict (id) do update set role = excluded.role, is_active = true;
