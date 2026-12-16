// Sandbox-only smoke test of the real Stripe API with the exact request our adapter builds.
// Uses synthetic data, touches no Supabase project and never prints the key.
//   npx vite-node scripts/stripe-sandbox-smoke.ts
// The key is read from STRIPE_SECRET_KEY, or from the line named "STRIPE SECRET KEY" in .env.local.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createStripeApi, DEFAULT_STRIPE_API_VERSION } from '../supabase/functions/_shared/stripe'
import { APP_MARKER, buildCheckoutSessionParams, type CheckoutContext } from '../supabase/functions/_shared/stripe-payments'

function readKey(): string {
  if (process.env.STRIPE_SECRET_KEY) return process.env.STRIPE_SECRET_KEY.trim()
  const line = readFileSync('.env.local', 'utf8').split(/\r?\n/).find((l) => /^\s*STRIPE[ _]SECRET[ _]KEY\s*[=:]/i.test(l))
  return line ? line.replace(/^[^=:]*[=:]/, '').trim().replace(/^["']|["']$/g, '') : ''
}

const key = readKey()
if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
  console.error('Refusing to run: no sandbox key (sk_test_/rk_test_) found.')
  process.exit(2)
}

// Diagnostics only in this script: Stripe's error message names the offending parameter and never echoes the key.
let announced = false
const loggingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init)
  if (!announced) { announced = true; console.log(`account API version (response header): ${response.headers.get('stripe-version') ?? 'n/a'}`) }
  if (!response.ok) {
    const body = (await response.clone().json().catch(() => null)) as { error?: { message?: string; param?: string } } | null
    console.error(`Stripe ${response.status}: ${body?.error?.message ?? '(no message)'}${body?.error?.param ? ` [param: ${body.error.param}]` : ''}`)
  }
  return response
}
const api = createStripeApi({ secretKey: key, fetchImpl: loggingFetch, apiVersion: process.env.STRIPE_API_VERSION || DEFAULT_STRIPE_API_VERSION })
const attemptId = randomUUID()
const orderId = randomUUID()
const created = Math.floor(Date.now() / 1000)
const context: CheckoutContext = {
  payment_attempt_id: attemptId, provider_ref: null, redirect_url: null, attempt_created_epoch: created,
  idempotency_key: `smoke-${attemptId}`, amount_minor: 150_000, currency: 'CZK', order_id: orderId, order_number: 'SMOKE-0001',
  order_expires_epoch: created + 600, order_total_minor: 150_000, order_currency: 'CZK', customer_email: 'smoke@example.com',
  event_name: 'Smoke test event',
  lines: [1, 2, 3].map((n) => ({ section: 'A', row_label: '1', seat_number: String(n), price_category_name: 'STD', price_minor: 50_000, currency: 'CZK' })),
}
const params = buildCheckoutSessionParams(context, 'https://example.com')

const checks: Array<[string, boolean]> = []
const check = (name: string, ok: boolean) => { checks.push([name, ok]); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`) }

try {
  const session = await api.createCheckoutSession(params, context.idempotency_key)
  check('session created, open, has a hosted URL', session.status === 'open' && Boolean(session.url?.startsWith('https://checkout.stripe.com/')))
  check('livemode is false (sandbox)', session.livemode === false)
  check('amount_total equals database amount', session.amount_total === 150_000)
  check('currency is czk', session.currency === 'czk')
  check('expires_at is the value we sent (35 min, above Stripe minimum of 30)', session.expires_at === created + 35 * 60)
  check('metadata and client_reference_id round-trip', session.metadata.app === APP_MARKER && session.metadata.payment_attempt_id === attemptId && session.client_reference_id === attemptId)
  check('unpaid at creation', session.payment_status === 'unpaid')

  const replay = await api.createCheckoutSession(params, context.idempotency_key)
  check('same idempotency key returns the same session', replay.id === session.id)

  const fetched = await api.retrieveCheckoutSession(session.id)
  check('retrieve returns the session', fetched.id === session.id && fetched.status === 'open')

  const expired = await api.expireCheckoutSession(session.id)
  check('expire closes an open session', expired.status === 'expired')
  const again = await api.expireCheckoutSession(session.id).then(() => 'ok', (e: { status: number; ambiguous: boolean }) => `${e.status}/${e.ambiguous}`)
  check('expiring twice is a definitive (non-ambiguous) 4xx', /^4\d\d\/false$/.test(again))
  const missing = await api.retrieveCheckoutSession('cs_test_doesnotexist').then(() => 'ok', (e: { status: number }) => e.status)
  check('unknown session is a 404', missing === 404)
} catch (error) {
  const e = error as { name?: string; message?: string }
  console.error(`FAIL request error: ${e.name} ${e.message}`)
  process.exit(1)
}
process.exit(checks.every(([, ok]) => ok) ? 0 : 1)
