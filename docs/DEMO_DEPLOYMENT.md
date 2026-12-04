# Pre-go-live deployment: demo payment and staff access

The hosted deployment runs **before a payment provider is integrated**. Checkout
works through an intentional demo "fake pay" path. This page explains how it is
enabled and, most importantly, how to remove it before real sales. See the
[production checklist](./PRODUCTION_CHECKLIST.md) for the full launch list.

## Demo fake pay

| Piece | Where | Purpose |
| --- | --- | --- |
| `create-payment` Edge Function | `supabase/functions/create-payment` | Without the flag it returns `503 PAYMENT_NOT_CONFIGURED`. With the flag it marks the order paid and issues tickets. |
| `DEMO_FAKE_PAYMENT=true` | **Supabase** secret (not Render) | Enables fake pay. Strict match: the value must be exactly `true`. |
| `public.demo_fake_pay()` | `supabase/migrations/20261204160000_demo_fake_pay.sql` | Atomically sets seats `SOLD`, creates tickets, sets the order `PAID`. Callable by `service_role` only. |
| `VITE_DEMO_PAYMENT=true` | **Render** build variable | Shows a "Demo platba" banner on every page. Baked in at build time; redeploy the frontend after changing it. |

What fake pay does **not** do: no `payment_attempts` row, no confirmation email,
no accounting reference. Orders created this way are test data.

Anyone can obtain free tickets while `DEMO_FAKE_PAYMENT=true`. Keep the demo
URL private and never enable it alongside real sales.

### Enable

```
npx supabase db push
npx supabase secrets set DEMO_FAKE_PAYMENT=true --project-ref <ref>
npx supabase functions deploy create-payment --project-ref <ref>
```

Set `VITE_DEMO_PAYMENT=true` in Render and redeploy. If the function still
returns `PAYMENT_NOT_CONFIGURED`, the secret is missing, misspelled or not
exactly `true`; set it again and redeploy the function.

## Staff access (production-grade, keep)

`/admin` and `/admin/scan` require Supabase Auth sign-in. The Edge Functions
`get-admin-stats` and `list-orders` (role `ADMIN`) and `checkin-ticket` (roles
`ADMIN` or `SCANNER`) verify the JWT against an active `admin_users` row via
`supabase/functions/_shared/staff.ts`; the browser is never trusted for roles.

Create a staff user:

1. Dashboard → Authentication → Users → Add user (password, auto-confirm).
2. Edit the e-mail in `supabase/snippets/create-admin.sql` and run it in the
   SQL editor. Use `SCANNER` for door staff.
3. Deactivate access with `update public.admin_users set is_active = false
   where id = '<user id>'`.

Deploy the staff functions with `npx supabase functions deploy <name>
--project-ref <ref>` for `get-admin-stats`, `list-orders` and `checkin-ticket`.

Known limits: `list-orders` returns the newest 200 orders without paging; the
available-seat count assumes a single event.

## Go-live: removing the demo path

Do these before opening real sales, in this order:

1. Implement the real provider flow (payment creation, verified webhook,
   `finalize_payment()`, `payment_attempts`, confirmation email) per
   [ARCHITECTURE.md](./ARCHITECTURE.md) sections 8 and 9, replacing the body of
   `create-payment`.
2. Add a migration that runs `drop function public.demo_fake_pay(uuid, text);`.
3. `npx supabase secrets unset DEMO_FAKE_PAYMENT --project-ref <ref>`.
4. Remove `VITE_DEMO_PAYMENT` from Render and redeploy; remove the banner code
   in `src/components/test-mode-banner.tsx` and the variable in
   `src/vite-env.d.ts`.
5. Delete all demo orders, tickets and seat allocations, or reset the
   inventory, so test sales never appear in revenue or admission.
6. Replace the dummy admin with named staff accounts and strong, unique
   passwords; review Supabase Auth rate limits and enable MFA where possible.
7. Confirm `VITE_TEST_MODE` is unset or `false` in the production build.
8. Verify in staging that `create-payment` can no longer mark an order paid
   without a verified provider payment.
