import { createHmac, randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { renderConfirmationEmail } from '../../supabase/functions/_shared/confirmation-email'
import {
  processOutboxBatch, type ClaimedJob, type ConfirmationSource, type OutboxStore,
} from '../../supabase/functions/_shared/outbox-worker'
import { cancelOrderWithProviders } from '../../supabase/functions/_shared/order-cancellation'
import type { RpcClient } from '../../supabase/functions/_shared/payment-finalization'
import { StripeApiError, verifyStripeSignature, type StripeApi, type StripeSession } from '../../supabase/functions/_shared/stripe'
import {
  APP_MARKER, handleStripeEvent, reapStaleSessions, startStripePayment, stripeCancellationAdapter, type PaymentDeps, type StripeEvent,
} from '../../supabase/functions/_shared/stripe-payments'
import {
  allocations, attemptRow, auditActions, describeDatabase, lapseHold, makeEvent, orderRow, outboxOf, reserve, sql, ticketsOf,
  type Json, type Order,
} from './support'

// The adapter's only database access: named-argument calls of the same functions the Edge Functions use.
const db: RpcClient = {
  async rpc(name, args) {
    const keys = Object.keys(args)
    const text = `select public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(', ')}) as data`
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rows = await sql.unsafe(text, keys.map((key) => args[key]) as any[])
      return { data: (rows[0] as Json | undefined)?.data ?? null, error: null }
    } catch (error) {
      return { data: null, error: { message: (error as Error).message } }
    }
  },
}

// A stand-in for api.stripe.com that behaves like the parts of it we rely on.
class FakeStripe implements StripeApi {
  sessions = new Map<string, StripeSession>()
  creates = 0
  byKey = new Map<string, { params: string; id: string }>()
  mode: 'ok' | 'reject' | 'lost' = 'ok'
  lastParams: Json = {}
  lastKey = ''

  async createCheckoutSession(params: Record<string, unknown>, key: string) {
    this.lastParams = params
    this.lastKey = key
    const serialised = JSON.stringify(params)
    const seen = this.byKey.get(key)
    if (seen) {
      if (seen.params !== serialised) throw new StripeApiError(400, 'idempotency_error', false)
      return this.sessions.get(seen.id)!
    }
    if (this.mode === 'reject') throw new StripeApiError(400, 'parameter_invalid_integer', false)
    const lines = params.line_items as Array<{ price_data: { unit_amount: number } }>
    const id = `cs_test_${randomUUID().replaceAll('-', '')}`
    const session: StripeSession = {
      id, object: 'checkout.session', status: 'open', payment_status: 'unpaid',
      amount_total: lines.reduce((sum, line) => sum + line.price_data.unit_amount, 0),
      currency: String(params.currency ?? (lines[0] as Json).price_data.currency),
      client_reference_id: params.client_reference_id as string, metadata: params.metadata as Record<string, string>,
      payment_intent: null, livemode: false, url: `https://checkout.stripe.test/${id}`, expires_at: params.expires_at as number,
    }
    this.creates += 1
    this.sessions.set(id, session)
    this.byKey.set(key, { params: serialised, id })
    if (this.mode === 'lost') throw new StripeApiError(0, undefined, true) // applied, but the answer was lost
    return session
  }
  async retrieveCheckoutSession(id: string) {
    const session = this.sessions.get(id)
    if (!session) throw new StripeApiError(404, 'resource_missing', false)
    return { ...session }
  }
  async expireCheckoutSession(id: string) {
    const session = this.sessions.get(id)
    if (!session) throw new StripeApiError(404, 'resource_missing', false)
    if (session.status !== 'open') throw new StripeApiError(400, 'resource_invalid', false)
    session.status = 'expired'
    return { ...session }
  }
  // What the customer does on the hosted page.
  pay(id: string, overrides: Partial<StripeSession> = {}) {
    Object.assign(this.sessions.get(id)!, { status: 'complete', payment_status: 'paid', payment_intent: `pi_${randomUUID()}` }, overrides)
  }
}

const WEBHOOK_SECRET = 'whsec_test_flow'
// What the stripe-webhook function does, minus HTTP: verify the signature over the raw body, then handle.
async function deliver(deps: PaymentDeps, type: string, sessionId: string) {
  const rawBody = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object: { id: sessionId, object: 'checkout.session' } } })
  const t = Math.floor(Date.now() / 1000)
  const header = `t=${t},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody}`).digest('hex')}`
  expect(await verifyStripeSignature(rawBody, header, [WEBHOOK_SECRET], t)).toBe(true)
  return handleStripeEvent(deps, JSON.parse(rawBody) as StripeEvent)
}

function setup(seatCount = 2) {
  const stripe = new FakeStripe()
  const deps: PaymentDeps = { db, stripe, appBaseUrl: 'https://tickets.example.test' }
  return { stripe, deps, order: async () => reserve(await makeEvent(seatCount, 50_000), []) }
}
async function newOrder(seatCount = 2) {
  const fixture = await makeEvent(seatCount, 50_000)
  const order = await reserve(fixture, fixture.seatIds)
  return { fixture, order }
}
const start = (deps: PaymentDeps, order: Order) => startStripePayment(deps, { orderId: order.orderId, accessTokenHash: order.accessHash })
const sessionIdOf = (url: string) => url.split('/').pop()!
async function refundsOf(orderId: string) {
  return await sql<{ reason: string; status: string }[]>`select reason, status from public.refunds where order_id = ${orderId}::uuid order by created_at`
}

describeDatabase('Stripe Hosted Checkout, end to end (fake Stripe, real Postgres)', () => {
  afterAll(async () => { await sql.end() })

  it('creates the session from database amounts, card only, and a redirect alone never issues tickets', async () => {
    const { stripe, deps } = setup()
    const { fixture, order } = await newOrder()
    const started = await start(deps, order)
    expect(started.kind).toBe('redirect')
    expect(stripe.lastParams).toMatchObject({ mode: 'payment', allowed_payment_method_types: ['card'] })
    expect(stripe.lastParams.payment_method_types).toBeUndefined() // removed from the API
    const lines = stripe.lastParams.line_items as Array<{ price_data: { unit_amount: number; currency: string } }>
    expect(lines).toHaveLength(2)
    expect(lines.reduce((sum, line) => sum + line.price_data.unit_amount, 0)).toBe(order.total)
    expect(lines.every((line) => line.price_data.unit_amount === fixture.priceMinor && line.price_data.currency === 'czk')).toBe(true)
    expect(stripe.lastParams.metadata).toMatchObject({ app: APP_MARKER, order_id: order.orderId })
    const attempt = await sql<{ id: string; status: string; provider_ref: string; idempotency_key: string }[]>`
      select id, status, provider_ref, idempotency_key from public.payment_attempts where order_id = ${order.orderId}::uuid`
    expect(attempt).toHaveLength(1)
    expect(attempt[0]).toMatchObject({ status: 'PENDING' })
    expect(stripe.lastKey).toBe(attempt[0]!.idempotency_key)
    // The customer returns from Stripe to the success URL: no webhook yet, so nothing may change.
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
  })

  it('issues tickets and queues the e-mail only from the verified session, and deduplicates redeliveries', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const started = await start(deps, order)
    const id = sessionIdOf((started as { url: string }).url)
    stripe.pay(id)

    const first = await deliver(deps, 'checkout.session.completed', id)
    expect(first).toMatchObject({ action: 'finalized', result: { outcome: 'FINALIZED', orderStatus: 'PAID', tickets: 2, emailQueued: true } })
    const tickets = await ticketsOf(order.orderId)
    expect(tickets).toHaveLength(2)

    // Stripe sends both events for one payment and may redeliver either.
    for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.completed']) {
      const again = await deliver(deps, type, id)
      expect(again).toMatchObject({ action: 'finalized' })
      expect((again as { result: { outcome: string; needsAttention: boolean } }).result.needsAttention).toBe(false)
    }
    expect(await ticketsOf(order.orderId)).toEqual(tickets)
    expect(await outboxOf(order.orderId)).toHaveLength(1)
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
    expect(await refundsOf(order.orderId)).toHaveLength(0)
  })

  it('reuses the open session instead of creating a second charge', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const a = await start(deps, order)
    const b = await start(deps, order)
    expect(b).toEqual(a)
    expect(stripe.creates).toBe(1)
  })

  it('waits for a delayed payment and finalizes only when it succeeds', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    stripe.pay(id, { payment_status: 'unpaid' })
    expect(await deliver(deps, 'checkout.session.completed', id)).toEqual({ action: 'awaiting_payment' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    stripe.pay(id)
    expect(await deliver(deps, 'checkout.session.async_payment_succeeded', id)).toMatchObject({ result: { outcome: 'FINALIZED' } })
  })

  it('a failed delayed payment fails the attempt and leaves the reservation to expire normally', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    stripe.pay(id, { payment_status: 'unpaid' })
    expect(await deliver(deps, 'checkout.session.async_payment_failed', id)).toMatchObject({ action: 'marked', status: 'FAILED' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
  })

  it('records a paid session with the wrong amount for reconciliation and issues nothing', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const started = await start(deps, order)
    const id = sessionIdOf((started as { url: string }).url)
    stripe.pay(id, { amount_total: order.total - 1 })
    expect(await deliver(deps, 'checkout.session.completed', id)).toMatchObject({
      action: 'finalized', result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'AMOUNT_MISMATCH', needsAttention: true },
    })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect(await outboxOf(order.orderId)).toHaveLength(0)
    expect(await refundsOf(order.orderId)).toEqual([{ reason: 'AUTO_AMOUNT_MISMATCH', status: 'REQUESTED' }])
    // Redelivery does not create a second refund request.
    await deliver(deps, 'checkout.session.completed', id)
    expect(await refundsOf(order.orderId)).toHaveLength(1)
  })

  it('records a currency mismatch the same way', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    stripe.pay(id, { currency: 'eur' })
    expect(await deliver(deps, 'checkout.session.completed', id)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'CURRENCY_MISMATCH' } })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
  })

  it('handles two paid sessions for one order: one set of tickets, the second payment is flagged', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const first = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    // Stripe-side the first session expired just as the customer paid: the race this guards against.
    stripe.sessions.get(first)!.status = 'expired'
    const second = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    expect(second).not.toBe(first)
    stripe.pay(second)
    expect(await deliver(deps, 'checkout.session.completed', second)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    stripe.pay(first)
    const dup = await deliver(deps, 'checkout.session.completed', first)
    expect(dup).toMatchObject({ action: 'finalized', result: { outcome: 'DUPLICATE_PAYMENT', needsAttention: true } })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
    expect(await outboxOf(order.orderId)).toHaveLength(1)
    expect((await refundsOf(order.orderId)).map((r) => r.reason)).toEqual(['AUTO_DUPLICATE_PAYMENT'])
  })

  it('honours a payment that lands after the hold expired if the seats are still free', async () => {
    const { stripe, deps } = setup()
    const { fixture, order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    await lapseHold(order.orderId)
    await sql`select public.expire_stale_orders()`
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' })
    expect(await allocations(fixture.seatIds)).toHaveLength(0)
    stripe.pay(id)
    expect(await deliver(deps, 'checkout.session.completed', id)).toMatchObject({ result: { outcome: 'FINALIZED', late: true, orderStatus: 'PAID' } })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
  })

  it('does not issue tickets for a late payment when somebody else has the seats', async () => {
    const { stripe, deps } = setup()
    const { fixture, order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    await lapseHold(order.orderId)
    await sql`select public.expire_stale_orders()`
    const other = await reserve(fixture, fixture.seatIds)
    stripe.pay(id)
    expect(await deliver(deps, 'checkout.session.completed', id)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT' } })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect(await orderRow(other.orderId)).toMatchObject({ status: 'PENDING' })
    expect((await refundsOf(order.orderId))[0]).toMatchObject({ reason: 'AUTO_SEAT_CONFLICT' })
  })

  it('never revives an explicitly cancelled order, even though its seats are free', async () => {
    const { stripe, deps } = setup()
    const { fixture, order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    await sql`select public.cancel_pending_order(${order.orderId}::uuid, ${order.accessHash})`
    stripe.pay(id)
    expect(await deliver(deps, 'checkout.session.completed', id)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'ORDER_CANCELLED' } })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
    expect(await allocations(fixture.seatIds)).toHaveLength(0)
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect((await refundsOf(order.orderId))[0]).toMatchObject({ reason: 'AUTO_ORDER_CANCELLED' })
  })

  it('refuses to start a payment when the hold is about to end', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const late = { ...deps, now: () => Math.floor(Date.now() / 1000) + 9 * 60 + 10 }
    expect(await start(late, order)).toMatchObject({ kind: 'error', status: 409, code: 'HOLD_EXPIRING' })
    expect(stripe.creates).toBe(0)
  })

  it('refuses to start a payment for a lapsed or cancelled order', async () => {
    const { stripe, deps } = setup()
    const lapsed = (await newOrder()).order
    await lapseHold(lapsed.orderId)
    expect(await start(deps, lapsed)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_PAYABLE' })
    const cancelled = (await newOrder()).order
    await sql`select public.cancel_pending_order(${cancelled.orderId}::uuid, ${cancelled.accessHash})`
    expect(await start(deps, cancelled)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_PAYABLE' })
    expect(await start(deps, { ...cancelled, accessHash: 'wrong' })).toMatchObject({ kind: 'error', code: 'ORDER_NOT_FOUND' })
    expect(stripe.creates).toBe(0)
  })

  it('a definitive Stripe refusal fails the attempt; an unknown outcome keeps it and the retry finds the same session', async () => {
    const { stripe, deps } = setup()
    const rejected = (await newOrder()).order
    stripe.mode = 'reject'
    expect(await start(deps, rejected)).toMatchObject({ kind: 'error', status: 502, code: 'PAYMENT_PROVIDER_ERROR' })
    const [failed] = await sql<{ status: string }[]>`select status from public.payment_attempts where order_id = ${rejected.orderId}::uuid`
    expect(failed!.status).toBe('FAILED')

    const unknown = (await newOrder()).order
    stripe.mode = 'lost'
    expect(await start(deps, unknown)).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    const [kept] = await sql<{ id: string; status: string }[]>`select id, status from public.payment_attempts where order_id = ${unknown.orderId}::uuid`
    expect(kept!.status).toBe('CREATED')
    const before = stripe.creates
    stripe.mode = 'ok'
    const retry = await start(deps, unknown)
    expect(retry.kind).toBe('redirect')
    expect(stripe.creates).toBe(before) // same idempotency key: Stripe handed back the session it had already made
    expect((await attemptRow(kept!.id)).provider_ref).toMatch(/^cs_test_/)
  })

  it('the reaper expires sessions of lapsed orders, so they cannot be paid afterwards', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    await lapseHold(order.orderId)
    const summary = await reapStaleSessions(deps)
    expect(summary.examined).toBeGreaterThanOrEqual(1)
    expect(stripe.sessions.get(id)!.status).toBe('expired')
    const [attempt] = await sql<{ status: string; failure_code: string }[]>`select status, failure_code from public.payment_attempts where order_id = ${order.orderId}::uuid`
    expect(attempt).toMatchObject({ status: 'CANCELLED', failure_code: 'SESSION_EXPIRED' })
  })

  it('the reaper finalizes (late) when the customer had already paid just before it ran', async () => {
    const { stripe, deps } = setup()
    const { order } = await newOrder()
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    await lapseHold(order.orderId)
    stripe.pay(id) // webhook not delivered yet
    const summary = await reapStaleSessions(deps)
    expect(summary.finalized).toBeGreaterThanOrEqual(1)
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
  })

  it('records a paid session it cannot tie to an attempt as an anomaly, and ignores foreign sessions', async () => {
    const { stripe, deps } = setup()
    const ghost = `cs_test_${randomUUID().replaceAll('-', '')}`
    stripe.sessions.set(ghost, {
      id: ghost, object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: 1000, currency: 'czk',
      client_reference_id: null, metadata: { app: APP_MARKER, payment_attempt_id: randomUUID() }, payment_intent: 'pi_x',
      livemode: false, url: null, expires_at: 0,
    })
    expect(await deliver(deps, 'checkout.session.completed', ghost)).toMatchObject({ action: 'anomaly', reason: 'ATTEMPT_NOT_FOUND' })
    expect(await auditActions(ghost)).toEqual(['PAYMENT_ANOMALY'])

    const foreign = `cs_test_${randomUUID().replaceAll('-', '')}`
    stripe.sessions.set(foreign, { ...stripe.sessions.get(ghost)!, id: foreign, metadata: { app: 'someone-else' } })
    expect(await deliver(deps, 'checkout.session.completed', foreign)).toEqual({ action: 'ignored', reason: 'FOREIGN_SESSION' })
    expect(await auditActions(foreign)).toEqual([])
  })

  it('refuses a session whose metadata points at a different order than its attempt', async () => {
    const { stripe, deps } = setup()
    const a = (await newOrder()).order
    const b = (await newOrder()).order
    const idA = sessionIdOf(((await start(deps, a)) as { url: string }).url)
    stripe.pay(idA, { metadata: { ...stripe.sessions.get(idA)!.metadata, order_id: b.orderId } })
    expect(await deliver(deps, 'checkout.session.completed', idA)).toMatchObject({ action: 'anomaly', reason: 'ORDER_ASSOCIATION_MISMATCH' })
    expect(await ticketsOf(a.orderId)).toHaveLength(0)
    expect(await ticketsOf(b.orderId)).toHaveLength(0)
  })

  it('ignores event types it does not handle and sessions that no longer exist', async () => {
    const { deps } = setup()
    expect(await handleStripeEvent(deps, { id: 'e', type: 'charge.refunded', data: { object: { id: 'ch_1' } } })).toEqual({ action: 'ignored', reason: 'UNHANDLED_EVENT' })
    expect(await deliver(deps, 'checkout.session.completed', 'cs_test_missing')).toEqual({ action: 'ignored', reason: 'SESSION_NOT_FOUND' })
  })

  it('e-mail retries always send the originally issued tickets', async () => {
    const { stripe, deps } = setup(3)
    const { order } = await newOrder(3)
    const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
    stripe.pay(id)
    await deliver(deps, 'checkout.session.completed', id)
    const issued = await ticketsOf(order.orderId)
    expect(issued).toHaveLength(3)
    const [outbox] = await outboxOf(order.orderId)
    expect(JSON.stringify(outbox!.payload)).not.toMatch(/tumbao_ticket_|TMB-/) // the job carries no credentials

    const store: OutboxStore = {
      async claim(limit, lease, max) {
        const [row] = await sql<{ r: Json[] }[]>`select public.claim_email_outbox(${limit}, ${lease}, ${max}) as r`
        return row!.r.filter((job) => job.id === outbox!.id).map((job): ClaimedJob => ({
          id: job.id, kind: job.kind, orderId: job.order_id, recipient: job.recipient, attempts: job.attempts,
          claimToken: job.claim_token, sendGeneration: job.send_generation, recovered: job.recovered,
        }))
      },
      async complete(jobId, token, messageId) {
        return (await sql<{ r: boolean }[]>`select public.complete_email_outbox(${jobId}::uuid, ${token}::uuid, ${messageId}) as r`)[0]!.r
      },
      async fail(jobId, token, error, retryable, definitive, max) {
        return (await sql<{ r: string }[]>`select public.fail_email_outbox(${jobId}::uuid, ${token}::uuid, ${error}, ${retryable}, ${definitive}, ${max}) as r`)[0]!.r
      },
      async cancel(jobId, token, reason) {
        return (await sql<{ r: boolean }[]>`select public.cancel_email_outbox(${jobId}::uuid, ${token}::uuid, ${reason}) as r`)[0]!.r
      },
      async loadConfirmation(orderId): Promise<ConfirmationSource | null> {
        const [o] = await sql<Json[]>`
          select o.status, o.order_number, o.customer_name, o.total_minor::int as total_minor, o.currency, e.name, e.event_date, e.timezone, e.venue
            from public.orders o join public.events e on e.id = o.event_id where o.id = ${orderId}::uuid`
        const rows = await sql<Json[]>`
          select t.status, t.ticket_code, t.qr_token, s.section, s.row_label, s.seat_number
            from public.tickets t join public.seats s on s.id = t.seat_id where t.order_id = ${orderId}::uuid order by s.seat_number`
        return {
          orderStatus: o!.status, orderNumber: o!.order_number, customerName: o!.customer_name, totalMinor: o!.total_minor, currency: o!.currency,
          event: { name: o!.name, eventDate: String(o!.event_date), timezone: o!.timezone, venue: o!.venue },
          tickets: rows.map((t) => ({ status: t.status, ticketCode: t.ticket_code, qrToken: t.qr_token, seat: { section: t.section, rowLabel: t.row_label, seatNumber: t.seat_number } })),
        }
      },
    }
    // claim_email_outbox() is global: park jobs other tests left queued so this test's own job is always claimed.
    await sql`update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null
               where status in ('PENDING', 'FAILED', 'PROCESSING') and id <> ${outbox!.id}::uuid`
    const sent: string[] = []
    const keys: string[] = []
    let outcomes: Array<'unknown' | 'sent'> = ['unknown', 'unknown', 'sent']
    const run = () => processOutboxBatch({
      store, from: 'Tumbao <tickets@example.test>',
      renderQrPng: async (token) => Buffer.from(token).toString('base64'),
      renderEmail: (data) => ({ ...renderConfirmationEmail({ ...data, tickets: data.tickets }), attachments: [] }),
      send: async (email, key) => {
        sent.push(email.html + email.text)
        keys.push(key)
        return outcomes.shift() === 'sent' ? { status: 'sent', messageId: 'msg_1' } : { status: 'unknown', detail: 'timeout' }
      },
    })
    // Attempt 1 and 2 fail with an unknown outcome; make the job due again between runs.
    for (let i = 0; i < 3; i++) {
      await sql`update public.email_outbox set next_attempt_at = now() - interval '1 second' where id = ${outbox!.id}::uuid and status in ('PENDING','FAILED')`
      await run()
    }
    expect(sent).toHaveLength(3)
    for (const body of sent) for (const ticket of issued) expect(body).toContain(ticket.ticket_code)
    expect(new Set(keys).size).toBe(1) // an unknown outcome is retried under the same provider idempotency key
    expect(await ticketsOf(order.orderId)).toEqual(issued) // same rows, same credentials: nothing was reissued
    expect((await outboxOf(order.orderId))[0]!.status).toBe('SENT')
    outcomes = []
  })

  describe('customer cancels while a Stripe session is open', () => {
    const cancelNow = (deps: PaymentDeps, order: Order) =>
      cancelOrderWithProviders(db, { stripe: stripeCancellationAdapter(deps) }, { orderId: order.orderId, accessTokenHash: order.accessHash })

    it('expires the session at Stripe, then cancels and releases the seats; the old session can no longer be paid', async () => {
      const { stripe, deps } = setup()
      const { fixture, order } = await newOrder()
      const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
      expect(await cancelNow(deps, order)).toEqual({ kind: 'cancelled' })
      expect(stripe.sessions.get(id)!.status).toBe('expired')
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
      expect(await allocations(fixture.seatIds)).toHaveLength(0)
      expect(await attemptRow((await sql<{ id: string }[]>`select id from public.payment_attempts where order_id = ${order.orderId}::uuid`)[0]!.id)).toMatchObject({ status: 'CANCELLED' })
    })

    it('the customer already paid (webhook not yet delivered): tickets are issued and the order is NOT cancelled', async () => {
      const { stripe, deps } = setup()
      const { order } = await newOrder()
      const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
      stripe.pay(id)
      expect(await cancelNow(deps, order)).toMatchObject({ kind: 'error', status: 409, code: 'ORDER_NOT_CANCELLABLE' })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
    })

    it('Stripe outage: the cancellation is reported as failed, seats stay held, and a retry payment still works', async () => {
      const { stripe, deps } = setup()
      const { fixture, order } = await newOrder()
      await start(deps, order)
      const original = stripe.expireCheckoutSession.bind(stripe)
      stripe.expireCheckoutSession = async () => { throw new StripeApiError(0, undefined, true) }
      expect(await cancelNow(deps, order)).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
      stripe.expireCheckoutSession = original
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
      expect((await allocations(fixture.seatIds)).map((row) => row.status)).toEqual(['HELD', 'HELD'])
      const again = await start(deps, order) // the open session is reused: payment is still possible
      expect(again.kind).toBe('redirect')
      expect(stripe.creates).toBe(1)
    })

    it('returning from the hosted page and paying again reuses the same open session (no second charge)', async () => {
      const { stripe, deps } = setup()
      const { order } = await newOrder()
      const first = (await start(deps, order)) as { url: string }
      const second = (await start(deps, order)) as { url: string }
      expect(second.url).toBe(first.url)
      expect(stripe.creates).toBe(1)
      expect(stripe.lastParams.cancel_url).toBe(`https://tickets.example.test/pokladna/${order.orderId}?payment=incomplete`)
    })
  })

  // ---------------------------------------------------------------------------------------------
  // G6 simulations T6, T7, T8. Provider-independent evidence: FAKE Stripe, REAL Postgres, the real
  // webhook / reaper / cancellation code. This is NOT evidence about the hosted project or about
  // real Stripe behaviour; see docs/STAGING_RUNBOOK.md ("G6 evidence classes").
  // ---------------------------------------------------------------------------------------------
  describe('G6 simulations T6-T8 (late and post-cancel payments)', () => {
    const plain = (rows: readonly object[]) => rows.map((row) => ({ ...row }))

    // Everything a late or post-cancel payment could touch, for before/after comparisons.
    async function ledgerOf(orderIds: string[], seatIds: string[]) {
      return {
        allocations: await allocations(seatIds),
        orders: plain(await sql`select id, status, paid_at from public.orders where id = any(${orderIds}::uuid[]) order by id`),
        tickets: plain(await sql`select id, order_id, seat_id, ticket_code, qr_token, status from public.tickets where order_id = any(${orderIds}::uuid[]) order by id`),
        outbox: plain(await sql`select id, order_id, status, dedupe_key, attempts from public.email_outbox where order_id = any(${orderIds}::uuid[]) order by id`),
        refunds: plain(await sql`select id, order_id, payment_attempt_id, reason, status, amount_minor, currency from public.refunds where order_id = any(${orderIds}::uuid[]) order by id`),
        attempts: plain(await sql`select id, order_id, status, failure_code, provider_ref from public.payment_attempts where order_id = any(${orderIds}::uuid[]) order by id`),
      }
    }

    // Cross-table rules that must hold for one event after ANY payment scenario.
    async function expectEventInvariants(eventId: string) {
      const rows = await sql<{ problem: string; n: number }[]>`
        select 'SOLD seat without an active ticket of the owning order' as problem, count(*)::int as n
          from public.seat_allocations a join public.seats s on s.id = a.seat_id
         where s.event_id = ${eventId}::uuid and a.status = 'SOLD'
           and not exists (select 1 from public.tickets t where t.seat_id = a.seat_id and t.order_id = a.order_id and t.status <> 'VOID')
        union all
        select 'active ticket whose seat is not SOLD to the ticket order', count(*)::int
          from public.tickets t join public.seats s on s.id = t.seat_id
         where s.event_id = ${eventId}::uuid and t.status <> 'VOID'
           and not exists (select 1 from public.seat_allocations a where a.seat_id = t.seat_id and a.order_id = t.order_id and a.status = 'SOLD')
        union all
        select 'seat with more than one active ticket', count(*)::int from (
          select t.seat_id from public.tickets t join public.seats s on s.id = t.seat_id
           where s.event_id = ${eventId}::uuid and t.status <> 'VOID' group by t.seat_id having count(*) > 1) x
        union all
        select 'active ticket on an order that is not PAID', count(*)::int
          from public.tickets t join public.orders o on o.id = t.order_id
         where o.event_id = ${eventId}::uuid and t.status <> 'VOID' and o.status <> 'PAID'
        union all
        select 'PAID order whose active tickets differ from its seats', count(*)::int
          from public.orders o
         where o.event_id = ${eventId}::uuid and o.status = 'PAID'
           and (select count(*) from public.tickets t where t.order_id = o.id and t.status <> 'VOID') <> (select count(*) from public.order_seats os where os.order_id = o.id)
        union all
        select 'confirmation e-mail job for an order that is not PAID', count(*)::int
          from public.email_outbox e join public.orders o on o.id = e.order_id
         where o.event_id = ${eventId}::uuid and o.status <> 'PAID'
        union all
        select 'order with more than one e-mail job', count(*)::int from (
          select e.order_id from public.email_outbox e join public.orders o on o.id = e.order_id
           where o.event_id = ${eventId}::uuid group by e.order_id having count(*) > 1) y
        union all
        select 'more than one refund request for one payment attempt', count(*)::int from (
          select r.payment_attempt_id from public.refunds r join public.orders o on o.id = r.order_id
           where o.event_id = ${eventId}::uuid group by r.payment_attempt_id having count(*) > 1) z
        union all
        select 'refund for an order that holds tickets and is not a duplicate-payment case', count(*)::int
          from public.refunds r join public.orders o on o.id = r.order_id
         where o.event_id = ${eventId}::uuid and r.reason <> 'AUTO_DUPLICATE_PAYMENT'
           and exists (select 1 from public.tickets t where t.order_id = o.id and t.status <> 'VOID')`
      expect(rows.filter((row) => row.n > 0)).toEqual([])
    }

    // The same webhook event delivered again with the SAME provider event id (what a Stripe retry does).
    const redeliver = (deps: PaymentDeps, sessionId: string, eventId: string, type = 'checkout.session.completed') =>
      handleStripeEvent(deps, { id: eventId, type, data: { object: { id: sessionId, object: 'checkout.session' } } } as StripeEvent)
    const attemptIdOf = async (orderId: string) => (await sql<{ id: string }[]>`select id from public.payment_attempts where order_id = ${orderId}::uuid`)[0]!.id

    it('the invariant checker itself flags a violation (so the checks in T6-T8 are not vacuous)', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, [fixture.seatIds[0]!]) // PENDING, seat only HELD
      await expectEventInvariants(fixture.eventId)
      await sql`insert into public.tickets (order_id, seat_id, ticket_code, qr_token) values (${order.orderId}::uuid, ${fixture.seatIds[0]!}::uuid, 'TMB-ROGUE-1', 'rogue-token-1')`
      await expect(expectEventInvariants(fixture.eventId)).rejects.toThrow()
    })

    describe('T6 late verified payment, all original seats still available', () => {
      it.each([
        ['the sweeper has already expired the order', true],
        ['the hold lapsed but nothing has swept it yet', false],
      ])('is honoured when %s', async (_label, swept) => {
        const { stripe, deps } = setup()
        const { fixture, order } = await newOrder()
        const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
        await lapseHold(order.orderId)
        if (swept) {
          await sql`select public.expire_stale_orders()`
          expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' })
          expect(await allocations(fixture.seatIds)).toHaveLength(0)
        }
        stripe.pay(id) // the reaper is simply never run: this is the "reaper disabled" condition of the hosted T6

        expect(await redeliver(deps, id, 'evt_t6_first')).toMatchObject({ action: 'finalized', result: { outcome: 'FINALIZED', late: true, orderStatus: 'PAID', tickets: 2, emailQueued: true, needsAttention: false } })

        const attemptId = await attemptIdOf(order.orderId)
        expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
        expect(await attemptRow(attemptId)).toMatchObject({ status: 'PAID', failure_code: null })
        expect(await allocations(fixture.seatIds)).toEqual(fixture.seatIds.map((seatId) => expect.objectContaining({ seat_id: seatId, order_id: order.orderId, status: 'SOLD', hold_expires_at: null })))
        const tickets = await ticketsOf(order.orderId)
        expect(tickets.map((t) => t.seat_id)).toEqual(fixture.seatIds)
        expect(tickets.every((t) => t.status === 'VALID')).toBe(true)
        expect(new Set(tickets.map((t) => t.ticket_code)).size).toBe(2)
        expect(await outboxOf(order.orderId)).toEqual([expect.objectContaining({ status: 'PENDING', dedupe_key: `order-confirmation:${order.orderId}` })])
        expect(await refundsOf(order.orderId)).toEqual([])
        expect(await auditActions(order.orderId)).toContain('PAYMENT_FINALIZED_LATE')
        expect(await sql`select 1 from public.admin_audit_log where action in ('PAYMENT_ANOMALY','PAYMENT_RECONCILIATION_REQUIRED') and entity_id in (${order.orderId}, ${attemptId})`).toHaveLength(0)
        await expectEventInvariants(fixture.eventId)

        // Stripe redelivers the same event, sends the sibling event, and the reaper runs: nothing may change.
        const settled = await ledgerOf([order.orderId], fixture.seatIds)
        await redeliver(deps, id, 'evt_t6_first')
        await redeliver(deps, id, 'evt_t6_second', 'checkout.session.async_payment_succeeded')
        await reapStaleSessions(deps)
        expect(await ledgerOf([order.orderId], fixture.seatIds)).toEqual(settled)
        await expectEventInvariants(fixture.eventId)
      })
    })

    describe('T7 late verified payment after another customer acquired the original seats', () => {
      it('holds back: no tickets, newcomer untouched, one refund request, and the newcomer can still pay', async () => {
        const { stripe, deps } = setup()
        const { fixture, order: late } = await newOrder()
        const id = sessionIdOf(((await start(deps, late)) as { url: string }).url)
        await lapseHold(late.orderId)
        await sql`select public.expire_stale_orders()`
        const newcomer = await reserve(fixture, fixture.seatIds)
        const newcomerHolds = await allocations(fixture.seatIds)
        expect(newcomerHolds.every((row) => row.order_id === newcomer.orderId && row.status === 'HELD')).toBe(true)
        stripe.pay(id)

        expect(await redeliver(deps, id, 'evt_t7_first')).toMatchObject({ action: 'finalized', result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT', orderStatus: 'RECONCILIATION_REQUIRED', tickets: 0, needsAttention: true } })

        const attemptId = await attemptIdOf(late.orderId)
        expect(await orderRow(late.orderId)).toMatchObject({ status: 'RECONCILIATION_REQUIRED', paid_at: null })
        expect(await attemptRow(attemptId)).toMatchObject({ status: 'RECONCILIATION_REQUIRED' })
        expect(await allocations(fixture.seatIds)).toEqual(newcomerHolds) // the other customer's holds are byte-for-byte unchanged
        expect(await orderRow(newcomer.orderId)).toMatchObject({ status: 'PENDING' })
        expect(await ticketsOf(late.orderId)).toEqual([])
        expect(await outboxOf(late.orderId)).toEqual([])
        expect(await sql`select status, reason, amount_minor::int as amount, currency, order_id::text as order_id from public.refunds where payment_attempt_id = ${attemptId}::uuid`)
          .toEqual([{ status: 'REQUESTED', reason: 'AUTO_SEAT_CONFLICT', amount: late.total, currency: 'CZK', order_id: late.orderId }])
        expect(await auditActions(attemptId)).toContain('PAYMENT_RECONCILIATION_REQUIRED')
        await expectEventInvariants(fixture.eventId)

        // Redelivery (same id, a new id, the sibling event) and the reaper change nothing and never refund twice.
        const settled = await ledgerOf([late.orderId, newcomer.orderId], fixture.seatIds)
        for (const [eventId, type] of [['evt_t7_first', 'checkout.session.completed'], ['evt_t7_again', 'checkout.session.completed'], ['evt_t7_sibling', 'checkout.session.async_payment_succeeded']] as const) {
          const again = await redeliver(deps, id, eventId, type)
          expect(again).toMatchObject({ action: 'finalized' })
          expect((again as { result: { outcome: string } }).result.outcome).not.toBe('FINALIZED')
        }
        await reapStaleSessions(deps)
        expect(await ledgerOf([late.orderId, newcomer.orderId], fixture.seatIds)).toEqual(settled)

        // The newcomer pays for the same seats afterwards and is the only ticket holder.
        const sessionB = sessionIdOf(((await start(deps, newcomer)) as { url: string }).url)
        stripe.pay(sessionB)
        expect(await deliver(deps, 'checkout.session.completed', sessionB)).toMatchObject({ result: { outcome: 'FINALIZED', tickets: 2 } })
        expect((await ticketsOf(newcomer.orderId)).map((t) => t.seat_id)).toEqual(fixture.seatIds)
        expect(await ticketsOf(late.orderId)).toEqual([])
        expect(await outboxOf(newcomer.orderId)).toHaveLength(1)
        expect(await outboxOf(late.orderId)).toHaveLength(0)
        expect(await refundsOf(late.orderId)).toHaveLength(1)
        await expectEventInvariants(fixture.eventId)
      })

      it('holds back when the newcomer has already PAID, and takes none of the seats that are still free', async () => {
        const { stripe, deps } = setup(3)
        const { fixture, order: late } = await newOrder(3) // late order holds all three seats
        const id = sessionIdOf(((await start(deps, late)) as { url: string }).url)
        await lapseHold(late.orderId)
        await sql`select public.expire_stale_orders()`
        const winner = await reserve(fixture, [fixture.seatIds[1]!]) // only the middle seat is taken
        const winnerSession = sessionIdOf(((await start(deps, winner)) as { url: string }).url)
        stripe.pay(winnerSession)
        await deliver(deps, 'checkout.session.completed', winnerSession)
        const winnerTickets = await ticketsOf(winner.orderId)
        expect(winnerTickets).toHaveLength(1)

        stripe.pay(id)
        expect(await redeliver(deps, id, 'evt_t7b')).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT', tickets: 0 } })
        // All-or-nothing: the two seats nobody took are NOT quietly given to the late order.
        expect(await allocations(fixture.seatIds)).toEqual([expect.objectContaining({ seat_id: fixture.seatIds[1], order_id: winner.orderId, status: 'SOLD' })])
        expect(await ticketsOf(winner.orderId)).toEqual(winnerTickets)
        expect(await ticketsOf(late.orderId)).toEqual([])
        expect(await outboxOf(late.orderId)).toEqual([])
        expect((await refundsOf(late.orderId)).map((r) => r.reason)).toEqual(['AUTO_SEAT_CONFLICT'])
        await expectEventInvariants(fixture.eventId)
      })

      it('is also resolved safely when the reaper (not the webhook) is the one that discovers the late payment', async () => {
        const { stripe, deps } = setup()
        const { fixture, order: late } = await newOrder()
        const id = sessionIdOf(((await start(deps, late)) as { url: string }).url)
        await lapseHold(late.orderId)
        await sql`select public.expire_stale_orders()`
        const newcomer = await reserve(fixture, fixture.seatIds)
        stripe.pay(id) // webhook never delivered
        const before = await allocations(fixture.seatIds)
        await reapStaleSessions(deps)
        expect(await orderRow(late.orderId)).toMatchObject({ status: 'RECONCILIATION_REQUIRED' })
        expect(await ticketsOf(late.orderId)).toEqual([])
        expect(await allocations(fixture.seatIds)).toEqual(before)
        expect(await orderRow(newcomer.orderId)).toMatchObject({ status: 'PENDING' })
        expect((await refundsOf(late.orderId)).map((r) => r.reason)).toEqual(['AUTO_SEAT_CONFLICT'])
        await expectEventInvariants(fixture.eventId)
      })
    })

    describe('T8 verified payment arriving after explicit order cancellation', () => {
      const cancelNow = (deps: PaymentDeps, order: Order) =>
        cancelOrderWithProviders(db, { stripe: stripeCancellationAdapter(deps) }, { orderId: order.orderId, accessTokenHash: order.accessHash })

      it('through the real cancel flow: a straggler payment on the expired session is refunded, never ticketed, and never touches the freed seats', async () => {
        const { stripe, deps } = setup()
        const { fixture, order } = await newOrder()
        const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
        expect(await cancelNow(deps, order)).toEqual({ kind: 'cancelled' })
        expect(stripe.sessions.get(id)!.status).toBe('expired')
        // Real Stripe cannot complete an expired session. This simulates the defensive case only: a paid
        // notification for a session of a cancelled order, whatever the cause (the hosted T8 cannot produce it either).
        stripe.pay(id)

        expect(await redeliver(deps, id, 'evt_t8_first')).toMatchObject({ action: 'finalized', result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'ORDER_CANCELLED', orderStatus: 'CANCELLED', tickets: 0, needsAttention: true } })

        const attemptId = await attemptIdOf(order.orderId)
        expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED', paid_at: null })
        expect(await allocations(fixture.seatIds)).toEqual([])
        expect(await ticketsOf(order.orderId)).toEqual([])
        expect(await outboxOf(order.orderId)).toEqual([])
        expect(await sql`select status, reason, amount_minor::int as amount from public.refunds where order_id = ${order.orderId}::uuid`)
          .toEqual([{ status: 'REQUESTED', reason: 'AUTO_ORDER_CANCELLED', amount: order.total }])
        expect(await auditActions(attemptId)).toContain('PAYMENT_RECONCILIATION_REQUIRED')
        await expectEventInvariants(fixture.eventId)

        // Another customer takes the freed seats; a redelivery must leave them alone.
        const other = await reserve(fixture, fixture.seatIds)
        const settled = await ledgerOf([order.orderId, other.orderId], fixture.seatIds)
        await redeliver(deps, id, 'evt_t8_first')
        await redeliver(deps, id, 'evt_t8_again')
        await reapStaleSessions(deps)
        expect(await ledgerOf([order.orderId, other.orderId], fixture.seatIds)).toEqual(settled)
        expect(await orderRow(other.orderId)).toMatchObject({ status: 'PENDING' })
        await expectEventInvariants(fixture.eventId)
      })

      it('with the cancel done in the database only (session left open), the reaper settles the paid session as refund-only', async () => {
        const { stripe, deps } = setup()
        const { fixture, order } = await newOrder()
        const id = sessionIdOf(((await start(deps, order)) as { url: string }).url)
        await sql`select public.cancel_pending_order(${order.orderId}::uuid, ${order.accessHash})`
        stripe.pay(id) // the customer paid in the still-open Stripe tab; the webhook is not delivered

        const summary = await reapStaleSessions(deps)
        expect(summary.examined).toBeGreaterThanOrEqual(1)
        expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
        expect(await attemptRow(await attemptIdOf(order.orderId))).toMatchObject({ status: 'RECONCILIATION_REQUIRED' })
        expect(await allocations(fixture.seatIds)).toEqual([])
        expect(await ticketsOf(order.orderId)).toEqual([])
        expect(await outboxOf(order.orderId)).toEqual([])
        expect((await refundsOf(order.orderId)).map((r) => r.reason)).toEqual(['AUTO_ORDER_CANCELLED'])

        const settled = await ledgerOf([order.orderId], fixture.seatIds)
        await redeliver(deps, id, 'evt_t8_late_webhook')
        await reapStaleSessions(deps)
        expect(await ledgerOf([order.orderId], fixture.seatIds)).toEqual(settled)
        await expectEventInvariants(fixture.eventId)
      })
    })
  })
})
