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
      expect(stripe.lastParams.cancel_url).toBe(`https://tickets.example.test/checkout/${order.orderId}?payment=incomplete`)
    })
  })
})
