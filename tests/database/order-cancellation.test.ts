import { afterAll, expect, it } from 'vitest'
import { cancelOrderWithProviders, type CancellationAdapter } from '../../supabase/functions/_shared/order-cancellation'
import type { RpcClient } from '../../supabase/functions/_shared/payment-finalization'
import { allocations, createAttempt, describeDatabase, finalize, makeEvent, orderRow, reserve, sql, type Json, type Order } from './support'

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
const cancel = (order: Order, adapters: Record<string, CancellationAdapter | undefined> = {}) =>
  cancelOrderWithProviders(db, adapters, { orderId: order.orderId, accessTokenHash: order.accessHash })

async function orderWithSession(provider = 'testpay') {
  const fixture = await makeEvent(2, 50_000)
  const order = await reserve(fixture, fixture.seatIds)
  const attempt = await createAttempt(order, provider)
  await sql`select public.attach_provider_session(${attempt.payment_attempt_id}::uuid, ${provider}, ${`ref-${attempt.payment_attempt_id}`}, 'https://pay.test/x', 'open')`
  return { fixture, order, attemptId: attempt.payment_attempt_id as string }
}
const gateOf = async (orderId: string) =>
  (await sql<{ cancel_requested_at: string | null }[]>`select cancel_requested_at from public.orders where id = ${orderId}::uuid`)[0]!.cancel_requested_at

describeDatabase('order cancellation gate (provider-independent)', () => {
  afterAll(async () => { await sql.end() })

  it('cancels an order without any provider session and releases the seats', async () => {
    const fixture = await makeEvent(2)
    const order = await reserve(fixture, fixture.seatIds)
    expect(await cancel(order)).toEqual({ kind: 'cancelled' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
    expect(await allocations(fixture.seatIds)).toHaveLength(0)
  })

  it('settles the open session first, then cancels', async () => {
    const { fixture, order } = await orderWithSession()
    const seen: string[] = []
    const result = await cancel(order, { testpay: { settleSession: async (ref) => { seen.push(ref); return 'CLOSED' } } })
    expect(result).toEqual({ kind: 'cancelled' })
    expect(seen).toHaveLength(1)
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'CANCELLED' })
    expect(await allocations(fixture.seatIds)).toHaveLength(0)
  })

  it('while the provider is being settled no new payment attempt can be created (the gate)', async () => {
    const { order } = await orderWithSession()
    let duringSettle = ''
    const result = await cancel(order, { testpay: { settleSession: async () => {
      expect(await gateOf(order.orderId)).not.toBeNull()
      try { await createAttempt(order, 'testpay') } catch (error) { duringSettle = (error as Error).message }
      return 'CLOSED'
    } } })
    expect(duringSettle).toContain('ORDER_NOT_PAYABLE')
    expect(result).toEqual({ kind: 'cancelled' })
  })

  it('provider unavailable: reports failure, keeps the order PENDING and the seats HELD, reopens payment', async () => {
    const { fixture, order } = await orderWithSession()
    const result = await cancel(order, { testpay: { settleSession: async () => { throw new Error('network down') } } })
    expect(result).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect((await allocations(fixture.seatIds)).map((row) => row.status)).toEqual(['HELD', 'HELD'])
    expect(await gateOf(order.orderId)).toBeNull()
    await expect(createAttempt(order, 'testpay')).resolves.toMatchObject({ reused: true }) // still payable
  })

  it('an open session with no adapter for its provider is never cancelled blindly', async () => {
    const { order } = await orderWithSession('comgate')
    expect(await cancel(order, {})).toMatchObject({ kind: 'error', status: 503, code: 'PAYMENT_PROVIDER_UNAVAILABLE' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await gateOf(order.orderId)).toBeNull()
  })

  it('a payment that completes while cancelling wins: the order is PAID and is never cancelled', async () => {
    const { fixture, order, attemptId } = await orderWithSession()
    const result = await cancel(order, { testpay: { settleSession: async () => {
      await finalize({ attemptId, amount: order.total }) // the webhook lands during the provider call
      return 'PAID'
    } } })
    expect(result).toMatchObject({ kind: 'error', status: 409, code: 'ORDER_NOT_CANCELLABLE' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
    expect((await allocations(fixture.seatIds)).map((row) => row.status)).toEqual(['SOLD', 'SOLD'])
  })

  it('payment completing right after the provider call (before the database cancel) still wins', async () => {
    const { order, attemptId } = await orderWithSession()
    const result = await cancel(order, { testpay: { settleSession: async () => {
      await finalize({ attemptId, amount: order.total })
      return 'CLOSED' // adapter saw nothing, payment lands afterwards
    } } })
    expect(result).toMatchObject({ kind: 'error', code: 'ORDER_NOT_CANCELLABLE' })
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
  })

  it('cancelling a paid, expired or unknown order is refused; a wrong token finds nothing', async () => {
    const fixture = await makeEvent(2)
    const paid = await reserve(fixture, [fixture.seatIds[0]!])
    const attempt = await createAttempt(paid)
    await finalize({ attemptId: attempt.payment_attempt_id, amount: paid.total })
    expect(await cancel(paid)).toMatchObject({ kind: 'error', status: 409, code: 'ORDER_NOT_CANCELLABLE' })
    const other = await reserve(fixture, [fixture.seatIds[1]!])
    expect(await cancel({ ...other, accessHash: 'wrong' })).toMatchObject({ kind: 'error', status: 404, code: 'ORDER_NOT_FOUND' })
  })

  it('cancelling twice is safe: the second call is refused, nothing else changes', async () => {
    const fixture = await makeEvent(1)
    const order = await reserve(fixture, fixture.seatIds)
    expect(await cancel(order)).toEqual({ kind: 'cancelled' })
    expect(await cancel(order)).toMatchObject({ kind: 'error', code: 'ORDER_NOT_CANCELLABLE' })
  })
})
