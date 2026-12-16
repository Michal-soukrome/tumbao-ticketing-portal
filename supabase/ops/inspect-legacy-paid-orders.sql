-- PRIVATE, READ-ONLY. Run this yourself in the Supabase SQL editor (or psql) to identify which of the
-- existing PAID orders are your own tests. THE RESULT CONTAINS PERSONAL DATA (names, e-mail
-- addresses): do not paste it into chat, tickets or the repository.
--
-- Deliberately NOT selected: ticket_code and qr_token (admission credentials), access/session hashes.
-- Nothing here writes; the transaction is read-only and rolled back.
begin transaction read only;

-- 1. One row per PAID order, oldest first.
select o.order_number,
       o.created_at,
       o.paid_at,
       round(extract(epoch from (o.paid_at - o.created_at))) as seconds_to_pay,
       o.total_minor / 100.0 as total_czk,
       (select count(*) from public.order_seats s where s.order_id = o.id) as seats,
       (select count(*) from public.tickets t where t.order_id = o.id) as tickets,
       (select count(*) from public.tickets t where t.order_id = o.id and t.status = 'CHECKED_IN') as checked_in,
       (select count(*) from public.payment_attempts a where a.order_id = o.id) as payment_attempts,
       o.customer_name,
       o.customer_email,
       o.customer_phone
  from public.orders o
 where o.status = 'PAID'
 order by o.created_at;

-- 2. The same orders grouped by customer account: which addresses are behind the eight orders.
select lower(o.customer_email) as customer_email,
       max(o.customer_name) as customer_name,
       count(*) as paid_orders,
       sum((select count(*) from public.tickets t where t.order_id = o.id)) as tickets,
       sum(o.total_minor) / 100.0 as total_czk,
       min(o.created_at) as first_order,
       max(o.created_at) as last_order
  from public.orders o
 where o.status = 'PAID'
 group by lower(o.customer_email)
 order by first_order;

-- 3. Who performed the check-ins (staff accounts, not customers) and when.
select t.checked_in_at,
       a.full_name as checked_in_by,
       a.role as staff_role,
       o.order_number
  from public.tickets t
  join public.orders o on o.id = t.order_id
  left join public.admin_users a on a.id = t.checked_in_by
 where o.status = 'PAID' and t.status = 'CHECKED_IN'
 order by t.checked_in_at;

-- 4. Which seats these orders hold (category and seat label only): the inventory that stays sold until you decide.
select pc.name as category, s.section, s.row_label, s.seat_number, o.order_number
  from public.orders o
  join public.order_seats os on os.order_id = o.id
  join public.seats s on s.id = os.seat_id
  join public.price_categories pc on pc.id = s.price_category_id
 where o.status = 'PAID'
 order by pc.sort_order, s.section, s.row_label, s.seat_number;

rollback;
