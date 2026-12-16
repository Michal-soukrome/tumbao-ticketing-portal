-- DEMO / STAGING ONLY. Never run this against a project that takes real money.
--
-- Demo "fake pay" is refused by the database unless this flag is on, in addition to the
-- DEMO_FAKE_PAYMENT Edge Function secret. It lives outside supabase/migrations on
-- purpose so `supabase db push` can never switch it on.
update public.app_flags set enabled = true, updated_at = now() where key = 'demo_payments';

-- Turn it off again (and do this before go-live):
--   update public.app_flags set enabled = false, updated_at = now() where key = 'demo_payments';
