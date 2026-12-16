# Temporary pre-launch access gate

Implemented locally, **not deployed**. Deploy in the planned window (G3 secret, G4 function) after G1 approval.

## What it does

While the Edge Secret `PRELAUNCH_PASSWORD` is set:

- The frontend shows a password screen before the application (`src/components/prelaunch-gate.tsx`).
- The password is checked only by the Edge Function `prelaunch-access`. On success it returns a signed token
  (`v1.<expiry>.<HMAC>`, valid 4 hours) that the browser keeps in `localStorage` (`tumbao:prelaunch-token`) and sends as
  `x-prelaunch-token` with every API call. The password itself is never stored client-side.
- The public customer APIs reject calls without a valid token (`401 PRELAUNCH_REQUIRED`): `get-seat-map`,
  `get-seat-availability`, `reserve-seats`, `update-order-customer`, `get-order-status`, `cancel-order`, `create-payment`.
  On that error the app drops the token and shows the password screen again.
- **Not gated:** staff functions (`get-admin-stats`, `list-orders`, `checkin-ticket`; they keep their Supabase Auth +
  role checks), `stripe-webhook`, `process-email-outbox`, `reap-stripe-sessions`. Staff open the same password screen first
  because the page itself is gated, then sign in as before.
- Wrong passwords: 400 ms delay; 5 failures per client address per 15 minutes, 60 globally, then `429` with `Retry-After`.
  The counters live in memory per Edge isolate (no table), so this is best-effort protection; use a long random password
  (16+ characters).
- The signing key is derived from the password and the service-role key: **changing the password revokes every token**.
- Logs contain only `prelaunch-password-rejected`; never the password, the token or addresses.

When the secret is unset the status endpoint answers `enabled:false`, the screen is skipped and the APIs are open,
with no frontend rebuild.

## Operation (needs approval of G3 / G4)

```powershell
# generate a password without printing it into a shared log, then set it (G3)
supabase secrets set PRELAUNCH_PASSWORD=<value>        # enable
supabase secrets unset PRELAUNCH_PASSWORD              # disable: normal public access resumes
supabase functions deploy prelaunch-access             # G4, together with all other functions
```

Edge secrets are picked up by new function invocations within about a minute. Never put the password in a `VITE_*`
variable, `.env.example`, Git or a chat. Remove the gate (and this function) from the launch checklist once sales open.

## Playwright against the hosted project

Use the same flow as a person. Keep the password in an environment variable of the test machine only:

```ts
await page.goto('/')
const gate = page.getByTestId('prelaunch-password')
if (await gate.isVisible({ timeout: 5000 }).catch(() => false)) {
  await gate.fill(process.env.PRELAUNCH_PASSWORD!)
  await page.getByTestId('prelaunch-submit').click()
}
await page.context().storageState({ path: 'prelaunch-auth.json' }) // reuse for the next tests; token lasts 4 h
```

Do not commit `prelaunch-auth.json`. The existing e2e suite runs in `VITE_TEST_MODE` with a mock service, where the gate is skipped.

## Known limits

- The seat-change realtime broadcast channel (`public:seat-state`) is not behind the gate; it only signals "something changed".
- In-memory rate limits reset when an isolate restarts.
- Tests: `tests/unit/prelaunch.test.ts` (token, expiry, tampering, limiter, gate on/off) and `tests/unit/prelaunch-gate.test.ts`
  (screen behaviour). Not yet verified on the hosted project; check it in G6 (locked without token, open with token, open after unset).