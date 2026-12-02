revoke execute on function public.cancel_pending_order(uuid, text) from public, anon, authenticated;
grant execute on function public.cancel_pending_order(uuid, text) to service_role;
