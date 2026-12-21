import { randomBytes } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { ComgateApiError, type ComgateApi, type ComgateCreateParams, type ComgateStatus } from '../../supabase/functions/_shared/comgate'
import { COMGATE_LIVE_PROVIDER, COMGATE_TEST_PROVIDER, type ComgateMode } from '../../supabase/functions/_shared/comgate-config'
import {
  comgateCancellationAdapter, handleComgatePush, reapStaleComgatePayments, startComgatePayment, type ComgateDeps,
} from '../../supabase/functions/_shared/comgate-payments'
import { cancelOrderWithProviders } from '../../supabase/functions/_shared/order-cancellation'
import { PaymentTransientError, type RpcClient } from '../../supabase/functions/_shared/payment-finalization'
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

interface FakePayment {
  transId: string; refId: string; test: boolean; price: number; curr: string; status: 'PENDING' | 'PAID' | 'CANCELLED'
}

// A stand-in for payments.comgate.cz that behaves like the parts of it we rely on, including its gaps:
// no idempotency key, no lookup by reference, cancel only while PENDING.
class FakeComgate implements ComgateApi {
  payments = new Map<string, FakePayment>()
  creates = 0
  createMode: 'ok' | 'reject' | 'lost' | 'down' = 'ok'
  cancelDown = false
  statusDown = false
  lastParams!: ComgateCreateParams
  cancelCalls = 0

  async createPayment(params: ComgateCreateParams) {
    this.lastParams = params
    if (this.createMode === 'reject') throw new ComgateApiError(200, 1309, false)
    if (this.createMode === 'down') throw new ComgateApiError(503, undefined, true)
    const hex = () => randomBytes(2).toString('hex').toUpperCase()
    const transId = `${hex()}-${hex()}-${hex()}`
    this.payments.set(transId, { transId, refId: params.refId, test: params.test, price: params.price, curr: params.curr, status: 'PENDING' })
    this.creates += 1
    if (this.createMode === 'lost') throw new ComgateApiError(0, undefined, true) // created, but the answer was lost
    return { transId, redirect: `https://payments.comgate.cz/client/instructions/index?id=${transId}` }
  }
  async getStatus(transId: string): Promise<ComgateStatus> {
    if (this.statusDown) throw new ComgateApiError(503, undefined, true)
    const payment = this.payments.get(transId)
    if (!payment) throw new ComgateApiError(200, 1400, false)
    return { transId, refId: payment.refId, test: String(payment.test), price: String(payment.price), curr: payment.curr, status: payment.status }
  }
  async cancelPayment(transId: string) {
    this.cancelCalls += 1
    if (this.cancelDown) throw new ComgateApiError(0, undefined, true)
    const payment = this.payments.get(transId)
    if (!payment || payment.status !== 'PENDING') throw new ComgateApiError(200, 1400, false)
    payment.status = 'CANCELLED'
  }
  // What the customer does on the hosted page.
  pay(transId: string, overrides: Partial<FakePayment> = {}) {
    Object.assign(this.payments.get(transId)!, { status: 'PAID' }, overrides)
  }
}

const AUTH = { merchantId: '527784', secret: 'x'.repeat(32) }
const idOf = (url: string) => url.split('id=').pop()!

function setup(mode: ComgateMode = 'test') {
  const comgate = new FakeComgate()
  const deps: ComgateDeps = {
    db, comgate, mode, appBaseUrl: 'https://vstupenky.tumbao.cz', readCustomerName: async () => 'Test Buyer',
  }
  return { comgate, deps }
}
async function newOrder(seatCount = 2) {
  const fixture = await makeEvent(seatCount, 50_000)
  const order = await reserve(fixture, fixture.seatIds)
  return { fixture, order }
}
const start = (deps: ComgateDeps, order: Order) => startComgatePayment(deps, { orderId: order.orderId, accessTokenHash: order.accessHash })
// What the comgate-callback function does after reading the body: the credentials in the body, then the handler.
const push = (deps: ComgateDeps, transId: string, body: Json = {}) =>
  handleComgatePush(deps, AUTH, { merchant: AUTH.merchantId, secret: AUTH.secret, transId, status: 'PAID', ...body })
async function started(deps: ComgateDeps, order: Order) {
  const result = await start(deps, order)
  if (result.kind !== 'redirect') throw new Error(`start failed: ${JSON.stringify(result)}`)
  return idOf(result.url)
}
async function refundsOf(orderId: string) {
  return await sql<{ reason: string; status: string; provider: string; provider_ref: string }[]>`
    select reason, status, provider, provider_ref from public.refunds where order_id = ${orderId}::uuid order by created_at`
}
async function attemptsOf(orderId: string) {
  return await sql<{ id: string; provider: string; status: string; provider_ref: string | null; failure_code: string | null }[]>`
    select id, provider, status, provider_ref, failure_code from public.payment_attempts where order_id = ${orderId}::uuid order by created_at`
}
async function anomalies(transId: string) {
  return await sql<{ metadata: Json }[]>`select metadata from public.admin_audit_log where action = 'PAYMENT_ANOMALY' and entity_id = ${transId}`
}
const expiresAt = async (orderId: string) => (await sql<{ e: string }[]>`select expires_at::text as e from public.orders where id = ${orderId}::uuid`)[0]!.e

describeDatabase('Comgate hosted payment, end to end (fake Comgate, real Postgres)', () => {
  afterAll(async () => { await sql.end() })

  it('creates the payment from database amounts as a test payment, with ALL methods, a 30 minute lifetime and Czech return routes', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    expect(comgate.lastParams).toMatchObject({
      test: true, price: order.total, curr: 'CZK', method: 'ALL', country: 'CZ', lang: 'cs', expirationTime: '30m',
      email: 'buyer@example.test', fullName: 'Test Buyer',
      url_paid: `https://vstupenky.tumbao.cz/objednavka/${order.orderId}`,
      url_cancelled: `https://vstupenky.tumbao.cz/pokladna/${order.orderId}?payment=incomplete`,
    })
    const [attempt] = await attemptsOf(order.orderId)
    expect(attempt).toMatchObject({ provider: COMGATE_TEST_PROVIDER, status: 'PENDING', provider_ref: transId })
    expect(comgate.lastParams.refId).toBe(attempt!.id)
    // The customer is back on the return URL: no push yet, so nothing may change.
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
  })

  it('issues tickets and queues the e-mail only from the verified status, and deduplicates redeliveries', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    comgate.pay(transId)
    expect(await push(deps, transId)).toMatchObject({ action: 'finalized', result: { outcome: 'FINALIZED', orderStatus: 'PAID', tickets: 2, emailQueued: true } })
    const tickets = await ticketsOf(order.orderId)
    expect(tickets).toHaveLength(2)
    for (let i = 0; i < 3; i++) {
      const again = await push(deps, transId)
      expect(again).toMatchObject({ action: 'finalized' })
      expect((again as { result: { needsAttention: boolean } }).result.needsAttention).toBe(false)
    }
    expect(await ticketsOf(order.orderId)).toEqual(tickets)
    expect(await outboxOf(order.orderId)).toHaveLength(1)
    expect(await refundsOf(order.orderId)).toHaveLength(0)
    // Test payments are labelled so the clean-up script and an operator can tell them from real money.
    const [event] = await sql<{ metadata: Json }[]>`
      select e.metadata from public.payment_events e join public.payment_attempts a on a.id = e.payment_attempt_id where a.order_id = ${order.orderId}::uuid`
    expect(event!.metadata.provider).toMatchObject({ livemode: false, test: true })
  })

  it('a push claiming PAID does not matter: only the status read from Comgate counts', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    expect(await push(deps, transId, { status: 'PAID', price: '1', curr: 'CZK' })).toEqual({ action: 'awaiting_payment' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    // ... and a stale/out-of-order "CANCELLED" push does not undo a payment Comgate reports as paid.
    comgate.pay(transId)
    expect(await push(deps, transId, { status: 'CANCELLED' })).toMatchObject({ action: 'finalized', result: { outcome: 'FINALIZED' } })
  })

  it('rejects forged notifications without calling Comgate or touching anything', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    comgate.pay(transId)
    let calls = 0
    const spy: ComgateApi = {
      createPayment: (params) => comgate.createPayment(params),
      cancelPayment: (id) => comgate.cancelPayment(id),
      getStatus: async (id) => { calls += 1; return comgate.getStatus(id) },
    }
    const spied = { ...deps, comgate: spy }
    const forged: Json[] = [
      { secret: 'y'.repeat(32) }, { secret: '' }, { secret: undefined }, { merchant: '1' }, { merchant: undefined },
      { transId: '../../v2.0/config' }, { transId: '' }, { transId: undefined },
    ]
    for (const override of forged) {
      expect(await push(spied, transId, override), JSON.stringify(override)).toMatchObject({ action: 'rejected' })
    }
    expect(calls).toBe(0)
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
  })

  it('ignores a notification for a transaction Comgate does not know', async () => {
    const { deps } = setup()
    expect(await push(deps, 'AAAA-BBBB-CCCC')).toEqual({ action: 'ignored', reason: 'UNKNOWN_TRANSACTION' })
  })

  it('marks a cancelled payment, leaves the reservation to its own deadline, and lets the customer pay again', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const first = await started(deps, order)
    comgate.payments.get(first)!.status = 'CANCELLED'
    expect(await push(deps, first, { status: 'CANCELLED' })).toEqual({ action: 'marked', status: 'CANCELLED' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    const attempts = await attemptsOf(order.orderId)
    expect(attempts[0]).toMatchObject({ status: 'CANCELLED', failure_code: 'COMGATE_CANCELLED' })
    const second = await started(deps, order)
    expect(second).not.toBe(first)
    comgate.pay(second)
    expect(await push(deps, second)).toMatchObject({ result: { outcome: 'FINALIZED' } })
  })

  it('records a paid payment with the wrong amount or currency for reconciliation and issues nothing', async () => {
    const { comgate, deps } = setup()
    const wrongAmount = (await newOrder()).order
    const a = await started(deps, wrongAmount)
    comgate.pay(a, { price: wrongAmount.total - 1 })
    expect(await push(deps, a)).toMatchObject({ action: 'finalized', result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'AMOUNT_MISMATCH', needsAttention: true } })
    expect(await ticketsOf(wrongAmount.orderId)).toHaveLength(0)
    expect(await outboxOf(wrongAmount.orderId)).toHaveLength(0)
    expect(await refundsOf(wrongAmount.orderId)).toEqual([{ reason: 'AUTO_AMOUNT_MISMATCH', status: 'REQUESTED', provider: COMGATE_TEST_PROVIDER, provider_ref: a }])
    await push(deps, a)
    expect(await refundsOf(wrongAmount.orderId)).toHaveLength(1)

    const wrongCurrency = (await newOrder()).order
    const b = await started(deps, wrongCurrency)
    comgate.pay(b, { curr: 'EUR' })
    expect(await push(deps, b)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'CURRENCY_MISMATCH' } })
    expect(await ticketsOf(wrongCurrency.orderId)).toHaveLength(0)
  })

  it('never finalizes a payment whose reference is not one of our attempts', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    comgate.pay(transId, { refId: '99999999-9999-4999-8999-999999999999' })
    expect(await push(deps, transId)).toEqual({ action: 'anomaly', reason: 'ATTEMPT_NOT_FOUND' })
    comgate.pay(transId, { refId: 'order-445566' })
    expect(await push(deps, transId)).toEqual({ action: 'anomaly', reason: 'ATTEMPT_ID_MISSING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect(await anomalies(transId)).toHaveLength(2)
    // Details recorded for the operator carry no payer data.
    expect(JSON.stringify((await anomalies(transId))[0]!.metadata)).not.toContain('example.test')
  })

  it('refuses to mix test and live: the status flag must agree with the attempt, and test never buys tickets live', async () => {
    const { comgate, deps } = setup('test')
    const { order } = await newOrder()
    const transId = await started(deps, order)
    comgate.pay(transId, { test: false }) // a "real" payment appears under a test attempt
    expect(await push(deps, transId)).toEqual({ action: 'anomaly', reason: 'TEST_LIVE_MISMATCH' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)

    const second = (await newOrder()).order
    const t2 = await started(deps, second)
    comgate.pay(t2) // genuine test payment...
    const live = { ...deps, mode: 'live' as const } // ...arriving after the server was switched to live
    expect(await push(live, t2)).toEqual({ action: 'anomaly', reason: 'TEST_PAYMENT_IN_LIVE_MODE' })
    expect(await ticketsOf(second.orderId)).toHaveLength(0)
    expect(await orderRow(second.orderId)).toMatchObject({ status: 'PENDING' })
  })

  it('live mode creates test:false payments under the live provider slug, which are honoured whatever mode is configured later', async () => {
    const live = setup('live')
    const { order } = await newOrder()
    const transId = await started(live.deps, order)
    expect(live.comgate.lastParams.test).toBe(false)
    expect((await attemptsOf(order.orderId))[0]!.provider).toBe(COMGATE_LIVE_PROVIDER)
    live.comgate.pay(transId)
    // Real money must never be dropped, even if the server is (mis)configured back to test.
    expect(await push({ ...live.deps, mode: 'test' }, transId)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    const [event] = await sql<{ metadata: Json }[]>`
      select e.metadata from public.payment_events e join public.payment_attempts a on a.id = e.payment_attempt_id where a.order_id = ${order.orderId}::uuid`
    expect(event!.metadata.provider).toMatchObject({ livemode: true })
  })

  it('does not reuse an attempt created under the other mode', async () => {
    const { comgate, deps } = setup('test')
    const { order } = await newOrder()
    await started(deps, order)
    await started({ ...deps, mode: 'live' }, order)
    expect(comgate.creates).toBe(2)
    expect((await attemptsOf(order.orderId)).map((a) => a.provider).sort()).toEqual([COMGATE_LIVE_PROVIDER, COMGATE_TEST_PROVIDER])
  })

  it('reuses the open payment instead of creating a second charge, and the return never extends the hold', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const before = await expiresAt(order.orderId)
    const a = await start(deps, order)
    const b = await start(deps, order)
    expect(b).toEqual(a)
    expect(comgate.creates).toBe(1)
    expect(await expiresAt(order.orderId)).toBe(before)
  })

  it('a retry finds the payment already paid (lost push) and finalizes it instead of charging again', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    comgate.pay(transId)
    expect(await start(deps, order)).toEqual({ kind: 'redirect', url: `https://vstupenky.tumbao.cz/objednavka/${order.orderId}` })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
    expect(comgate.creates).toBe(1)
  })

  it('a definitive refusal fails the attempt so the customer can retry', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    comgate.createMode = 'reject'
    expect(await start(deps, order)).toMatchObject({ kind: 'error', status: 502, code: 'PAYMENT_PROVIDER_ERROR' })
    expect((await attemptsOf(order.orderId))[0]).toMatchObject({ status: 'FAILED', failure_code: 'COMGATE_1309' })
    comgate.createMode = 'ok'
    expect((await start(deps, order)).kind).toBe('redirect')
  })

  it('an unknown creation outcome is not repeated blindly, and a payment that did exist is still honoured when paid', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    comgate.createMode = 'lost' // Comgate created the payment; we never learned its id
    expect(await start(deps, order)).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    expect(comgate.creates).toBe(1)
    const [lostAttempt] = await attemptsOf(order.orderId)
    expect(lostAttempt).toMatchObject({ status: 'FAILED', provider_ref: null, failure_code: 'COMGATE_CREATE_UNKNOWN_OUTCOME' })
    // The attempt is never reused for a second create...
    comgate.createMode = 'ok'
    // ...the customer's explicit retry starts a new attempt (Comgate offers no way to find the first payment)...
    const second = await started(deps, order)
    expect(comgate.creates).toBe(2)
    const orphan = [...comgate.payments.values()].find((p) => p.refId === lostAttempt!.id)!
    // ...an orphan cancelled at Comgate must not cancel the live attempt...
    comgate.payments.get(orphan.transId)!.status = 'CANCELLED'
    expect(await push(deps, orphan.transId, { status: 'CANCELLED' })).toEqual({ action: 'ignored', reason: 'FOREIGN_TRANSACTION' })
    expect((await attemptsOf(order.orderId))[1]).toMatchObject({ status: 'PENDING', provider_ref: second })
    // ...and one that is PAID is bound to its attempt by the reference and finalized, once.
    comgate.payments.get(orphan.transId)!.status = 'PAID'
    expect(await push(deps, orphan.transId)).toMatchObject({ action: 'finalized', result: { outcome: 'FINALIZED', orderStatus: 'PAID' } })
    // The second payment, if also paid, is flagged as a duplicate and refunded - never a second set of tickets.
    comgate.pay(second)
    expect(await push(deps, second)).toMatchObject({ result: { outcome: 'DUPLICATE_PAYMENT', needsAttention: true } })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
    expect((await refundsOf(order.orderId)).map((r) => r.reason)).toEqual(['AUTO_DUPLICATE_PAYMENT'])
  })

  it('an unknown outcome with no retry: the orphan paid later is finalized through its reference', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    comgate.createMode = 'down'
    expect(await start(deps, order)).toMatchObject({ kind: 'error', status: 503 })
    expect(comgate.creates).toBe(0)
    comgate.createMode = 'lost'
    await start(deps, order)
    const [orphan] = [...comgate.payments.values()]
    comgate.pay(orphan!.transId)
    expect(await push(deps, orphan!.transId)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)
  })

  it('a second payment sharing an attempt reference but not its transaction is reconciled, not issued', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    const [attempt] = await attemptsOf(order.orderId)
    comgate.payments.set('ZZZZ-ZZZZ-ZZZZ', { transId: 'ZZZZ-ZZZZ-ZZZZ', refId: attempt!.id, test: true, price: order.total, curr: 'CZK', status: 'PAID' })
    expect(await push(deps, 'ZZZZ-ZZZZ-ZZZZ')).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'PROVIDER_REF_MISMATCH' } })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect((await refundsOf(order.orderId))[0]).toMatchObject({ reason: 'AUTO_PROVIDER_REF_MISMATCH', provider_ref: 'ZZZZ-ZZZZ-ZZZZ' })
    expect(transId).toBeTruthy()
  })

  it('refuses to start a payment when the hold is about to end, or for a lapsed or cancelled order', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const late = { ...deps, now: () => Math.floor(Date.now() / 1000) + 9 * 60 + 10 }
    expect(await start(late, order)).toMatchObject({ kind: 'error', status: 409, code: 'HOLD_EXPIRING' })
    const lapsed = (await newOrder()).order
    await lapseHold(lapsed.orderId)
    expect(await start(deps, lapsed)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_PAYABLE' })
    const cancelled = (await newOrder()).order
    await sql`select public.cancel_pending_order(${cancelled.orderId}::uuid, ${cancelled.accessHash})`
    expect(await start(deps, cancelled)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_PAYABLE' })
    expect(comgate.creates).toBe(0)
  })

  describe('late payments (the 10 minute hold is shorter than the 30 minute payment)', () => {
    it('honours a payment that lands after the hold expired if the original seats are still free', async () => {
      const { comgate, deps } = setup()
      const { fixture, order } = await newOrder()
      const transId = await started(deps, order)
      await lapseHold(order.orderId)
      await sql`select public.expire_stale_orders()`
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' })
      expect(await allocations(fixture.seatIds)).toHaveLength(0)
      comgate.pay(transId)
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'FINALIZED', late: true, orderStatus: 'PAID' } })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
    })

    it('does not issue tickets for a late payment when somebody else has the seats; a refund is requested, not made', async () => {
      const { comgate, deps } = setup()
      const { fixture, order } = await newOrder()
      const transId = await started(deps, order)
      await lapseHold(order.orderId)
      await sql`select public.expire_stale_orders()`
      const other = await reserve(fixture, fixture.seatIds)
      comgate.pay(transId)
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT' } })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
      expect(await orderRow(other.orderId)).toMatchObject({ status: 'PENDING' })
      expect((await allocations(fixture.seatIds)).every((a) => a.order_id === other.orderId)).toBe(true)
      expect(await refundsOf(order.orderId)).toEqual([{ reason: 'AUTO_SEAT_CONFLICT', status: 'REQUESTED', provider: COMGATE_TEST_PROVIDER, provider_ref: transId }])
    })

    it('never revives an explicitly cancelled order', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      await sql`select public.cancel_pending_order(${order.orderId}::uuid, ${order.accessHash})`
      comgate.pay(transId)
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'RECONCILIATION_REQUIRED', reason: 'ORDER_CANCELLED' } })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
    })

    it('the reaper cancels the payments of lapsed orders, so they cannot be paid afterwards', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      await lapseHold(order.orderId)
      const summary = await reapStaleComgatePayments(deps)
      expect(summary.examined).toBeGreaterThanOrEqual(1)
      expect(comgate.payments.get(transId)!.status).toBe('CANCELLED')
      expect((await attemptsOf(order.orderId))[0]).toMatchObject({ status: 'CANCELLED', failure_code: 'COMGATE_CANCELLED' })
      // Comgate itself no longer lets the customer pay it.
      expect(await push(deps, transId, { status: 'CANCELLED' })).toEqual({ action: 'marked', status: 'CANCELLED' })
    })

    it('the reaper finalizes (late) when the customer had paid just before it ran, and a failing cancel call is retried next run', async () => {
      const { comgate, deps } = setup()
      const paid = (await newOrder()).order
      const paidId = await started(deps, paid)
      const stuck = (await newOrder()).order
      const stuckId = await started(deps, stuck)
      await lapseHold(paid.orderId)
      await lapseHold(stuck.orderId)
      comgate.pay(paidId)
      comgate.cancelDown = true
      const first = await reapStaleComgatePayments(deps)
      expect(first.finalized).toBeGreaterThanOrEqual(1)
      expect(first.failed).toBeGreaterThanOrEqual(1)
      expect(await ticketsOf(paid.orderId)).toHaveLength(2)
      expect(comgate.payments.get(stuckId)!.status).toBe('PENDING')
      expect((await attemptsOf(stuck.orderId))[0]!.status).toBe('PENDING')
      comgate.cancelDown = false
      await reapStaleComgatePayments(deps)
      expect(comgate.payments.get(stuckId)!.status).toBe('CANCELLED')
    })
  })

  describe('cancelling an order through the shared cancellation gate', () => {
    const adapters = (deps: ComgateDeps) => {
      const adapter = comgateCancellationAdapter(deps)
      return { [COMGATE_TEST_PROVIDER]: adapter, [COMGATE_LIVE_PROVIDER]: adapter }
    }
    const cancel = (deps: ComgateDeps, order: Order) =>
      cancelOrderWithProviders(db, adapters(deps), { orderId: order.orderId, accessTokenHash: order.accessHash })

    it('cancels the pending payment at Comgate before it releases the seats', async () => {
      const { comgate, deps } = setup()
      const { fixture, order } = await newOrder()
      const transId = await started(deps, order)
      expect(await cancel(deps, order)).toEqual({ kind: 'cancelled' })
      expect(comgate.payments.get(transId)!.status).toBe('CANCELLED')
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
      expect(await allocations(fixture.seatIds)).toHaveLength(0)
      expect((await attemptsOf(order.orderId))[0]!.status).toBe('CANCELLED')
    })

    it('a payment that won the race is finalized, never cancelled', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      comgate.pay(transId)
      expect(await cancel(deps, order)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_CANCELLABLE' })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
    })

    it('keeps the seats held when Comgate cannot be reached or cannot confirm the cancellation', async () => {
      const { comgate, deps } = setup()
      const { fixture, order } = await newOrder()
      const transId = await started(deps, order)
      comgate.cancelDown = true
      expect(await cancel(deps, order)).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
      expect(await allocations(fixture.seatIds)).toHaveLength(2)
      comgate.cancelDown = false
      comgate.statusDown = true
      expect(await cancel(deps, order)).toMatchObject({ kind: 'error', status: 503 })
      comgate.statusDown = false
      // The gate was reopened each time: the customer can still pay, or cancel once Comgate answers.
      comgate.pay(transId)
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    })
  })

  describe('transient failures stay recoverable', () => {
    it('a database failure during finalization records nothing; the redelivered notification then succeeds', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      comgate.pay(transId)
      let failures = 1
      const flaky: RpcClient = {
        rpc: async (name, args) => {
          if (name === 'finalize_payment' && failures-- > 0) return { data: null, error: { message: 'deadlock detected' } }
          return db.rpc(name, args)
        },
      }
      await expect(push({ ...deps, db: flaky }, transId)).rejects.toBeInstanceOf(PaymentTransientError) // the callback answers 503
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    })

    it('an unreachable Comgate status API surfaces as an error (callback answers 503), never as "handled"', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      comgate.pay(transId)
      comgate.statusDown = true
      await expect(push(deps, transId)).rejects.toBeInstanceOf(ComgateApiError)
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
      comgate.statusDown = false
      expect(await push(deps, transId)).toMatchObject({ result: { outcome: 'FINALIZED' } })
    })

    it('the reaper settles a paid payment whose push never arrived', async () => {
      const { comgate, deps } = setup()
      const { order } = await newOrder()
      const transId = await started(deps, order)
      comgate.pay(transId)
      await lapseHold(order.orderId)
      await reapStaleComgatePayments(deps)
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
      expect(await auditActions(order.orderId)).toContain('PAYMENT_FINALIZED_LATE')
    })
  })

  it('records an AUTHORIZED payment as an anomaly and issues nothing (we never request a pre-authorization)', async () => {
    const { comgate, deps } = setup()
    const { order } = await newOrder()
    const transId = await started(deps, order)
    ;(comgate.payments.get(transId) as { status: string }).status = 'AUTHORIZED'
    expect(await push(deps, transId, { status: 'AUTHORIZED' })).toEqual({ action: 'anomaly', reason: 'UNEXPECTED_PREAUTH' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect(await attemptRow((await attemptsOf(order.orderId))[0]!.id)).toMatchObject({ status: 'PENDING' })
  })
})
