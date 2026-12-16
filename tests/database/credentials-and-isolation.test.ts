import { afterAll, expect, it } from 'vitest'
import { createAttempt, describeDatabase, finalize, makeEvent, orderRow, outboxOf, pay, reserve, sql, ticketsOf } from './support'

const CODE = /^TMB-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/
const TOKEN = /^tumbao_ticket_[A-Za-z0-9_-]{43}$/

describeDatabase('ticket credentials', () => {
  it('issues well-formed, unique, unguessable credentials for every ticket', async () => {
    const fixture = await makeEvent(10)
    const order = await reserve(fixture, fixture.seatIds)
    await pay(order)
    const tickets = await ticketsOf(order.orderId)
    expect(tickets).toHaveLength(10)
    for (const ticket of tickets) {
      expect(ticket.ticket_code).toMatch(CODE)
      expect(ticket.qr_token).toMatch(TOKEN)
    }
    expect(new Set(tickets.map((t) => t.ticket_code)).size).toBe(10)
    expect(new Set(tickets.map((t) => t.qr_token)).size).toBe(10)
    // The code and the QR token are independent secrets.
    for (const ticket of tickets) expect(ticket.qr_token).not.toContain(ticket.ticket_code.replaceAll('-', ''))
  })

  it('has no collisions or bias in 20 000 generated codes and 5 000 tokens', async () => {
    const codes = await sql<{ code: string }[]>`select public.generate_ticket_code() as code from generate_series(1, 20000)`
    expect(new Set(codes.map((c) => c.code)).size).toBe(20000)
    const counts = new Map<string, number>()
    for (const { code } of codes) for (const symbol of code.slice(4).replace('-', '')) counts.set(symbol, (counts.get(symbol) ?? 0) + 1)
    expect(counts.size).toBe(32)
    const expected = (20000 * 10) / 32 // 6250 per symbol
    for (const [symbol, count] of counts) {
      expect(Math.abs(count - expected), `symbol ${symbol}`).toBeLessThan(expected * 0.08)
    }
    const tokens = await sql<{ token: string }[]>`select public.generate_qr_token() as token from generate_series(1, 5000)`
    expect(new Set(tokens.map((t) => t.token)).size).toBe(5000)
    for (const { token } of tokens.slice(0, 100)) expect(token).toMatch(TOKEN)
  })

  it('cannot be called from outside the database owner', async () => {
    for (const fn of ['public.generate_ticket_code()', 'public.generate_qr_token()']) {
      const [row] = await sql<{ anon: boolean; auth: boolean; service: boolean }[]>`
        select has_function_privilege('anon', ${fn}, 'EXECUTE') as anon,
               has_function_privilege('authenticated', ${fn}, 'EXECUTE') as auth,
               has_function_privilege('service_role', ${fn}, 'EXECUTE') as service`
      expect(row).toEqual({ anon: false, auth: false, service: false })
    }
  })
})

describeDatabase('privileges on the payment and outbox API', () => {
  const functions = [
    'public.create_payment_attempt(uuid,text,text)',
    'public.attach_provider_session(uuid,text,text,text,text)',
    'public.mark_payment_attempt_failed(uuid,text,text,text,text)',
    'public.finalize_payment(uuid,text,text,text,bigint,text,text,timestamptz,jsonb)',
    'public.claim_email_outbox(integer,integer,integer)',
    'public.complete_email_outbox(uuid,uuid,text)',
    'public.fail_email_outbox(uuid,uuid,text,boolean,boolean,integer)',
    'public.cancel_email_outbox(uuid,uuid,text)',
    'public.email_outbox_health()',
    'public.demo_payments_enabled()',
    'public.demo_fake_pay(uuid,text)',
    'public.get_payment_checkout_context(uuid)',
    'public.get_payment_attempt(uuid)',
    'public.list_stale_payment_sessions(text,integer)',
    'public.record_payment_anomaly(text,text,text,jsonb)',
    'public.expire_stale_orders()',
    'public.cancel_pending_order(uuid,text)',
  ]

  it.each(functions)('%s is executable by service_role only', async (fn) => {
    const [row] = await sql<{ anon: boolean; auth: boolean; pub: boolean; service: boolean }[]>`
      select has_function_privilege('anon', ${fn}, 'EXECUTE') as anon,
             has_function_privilege('authenticated', ${fn}, 'EXECUTE') as auth,
             has_function_privilege('public', ${fn}, 'EXECUTE') as pub,
             has_function_privilege('service_role', ${fn}, 'EXECUTE') as service`
    expect(row).toEqual({ anon: false, auth: false, pub: false, service: true })
  })

  it.each(['app_flags', 'payment_attempts', 'payment_events', 'email_outbox', 'refunds', 'tickets'])('%s is invisible to anon and authenticated', async (table) => {
    const [row] = await sql<{ anon: boolean; auth: boolean; rls: boolean }[]>`
      select has_table_privilege('anon', ${`public.${table}`}, 'SELECT') as anon,
             has_table_privilege('authenticated', ${`public.${table}`}, 'SELECT') as auth,
             (select relrowsecurity from pg_class where oid = ${`public.${table}`}::regclass) as rls`
    expect(row).toEqual({ anon: false, auth: false, rls: true })
  })
})

describeDatabase('demo payment isolation', () => {
  const setFlag = (enabled: boolean) => sql`update public.app_flags set enabled = ${enabled} where key = 'demo_payments'`
  afterAll(async () => { await setFlag(false); await sql?.end() })

  it('ships disabled and refuses every demo entry point', async () => {
    await setFlag(false)
    expect(await sql`select enabled from public.app_flags where key = 'demo_payments'`).toEqual([{ enabled: false }])
    const fixture = await makeEvent(2)
    const order = await reserve(fixture, fixture.seatIds)

    await expect(sql`select public.demo_fake_pay(${order.orderId}::uuid, ${order.accessHash})`).rejects.toMatchObject({ message: 'DEMO_PAYMENTS_DISABLED' })
    await expect(createAttempt(order, 'demo')).rejects.toMatchObject({ message: 'DEMO_PAYMENTS_DISABLED' })
    // Even a hand-made demo attempt cannot be finalized while the switch is off.
    const [attempt] = await sql<{ id: string }[]>`insert into public.payment_attempts (order_id, provider, amount_minor, currency) values (${order.orderId}::uuid, 'demo', ${order.total}, 'CZK') returning id`
    await expect(finalize({ attemptId: attempt!.id, provider: 'demo', amount: order.total })).rejects.toMatchObject({ message: 'DEMO_PAYMENTS_DISABLED' })

    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await ticketsOf(order.orderId)).toHaveLength(0)
    expect(await outboxOf(order.orderId)).toHaveLength(0)
  })

  it('when switched on by hand, demo pay uses the real finalization path', async () => {
    const fixture = await makeEvent(2)
    const order = await reserve(fixture, fixture.seatIds)
    await setFlag(true)
    try {
      await sql`select public.demo_fake_pay(${order.orderId}::uuid, ${order.accessHash})`
      await sql`select public.demo_fake_pay(${order.orderId}::uuid, ${order.accessHash})` // idempotent
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
      const tickets = await ticketsOf(order.orderId)
      expect(tickets).toHaveLength(2)
      for (const ticket of tickets) {
        expect(ticket.ticket_code).toMatch(CODE)
        expect(ticket.qr_token).toMatch(TOKEN)
      }
      expect(await sql`select provider, status from public.payment_attempts where order_id = ${order.orderId}::uuid`).toEqual([{ provider: 'demo', status: 'PAID' }])
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    } finally {
      await setFlag(false)
    }
    const fresh = await makeEvent(1)
    const another = await reserve(fresh, fresh.seatIds)
    await expect(sql`select public.demo_fake_pay(${another.orderId}::uuid, ${another.accessHash})`).rejects.toMatchObject({ message: 'DEMO_PAYMENTS_DISABLED' })
  })

  it('keeps the existing guards: wrong token, missing customer, expired order', async () => {
    const fixture = await makeEvent(3)
    await setFlag(true)
    try {
      const order = await reserve(fixture, [fixture.seatIds[0]!])
      await expect(sql`select public.demo_fake_pay(${order.orderId}::uuid, 'wrong')`).rejects.toMatchObject({ message: 'ORDER_NOT_FOUND' })
      const anonymous = await reserve(fixture, [fixture.seatIds[1]!], { email: null })
      await expect(sql`select public.demo_fake_pay(${anonymous.orderId}::uuid, ${anonymous.accessHash})`).rejects.toMatchObject({ message: 'CUSTOMER_REQUIRED' })
      const expired = await reserve(fixture, [fixture.seatIds[2]!])
      await sql`update public.orders set created_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' where id = ${expired.orderId}::uuid`
      await expect(sql`select public.demo_fake_pay(${expired.orderId}::uuid, ${expired.accessHash})`).rejects.toMatchObject({ message: 'ORDER_NOT_PAYABLE' })
    } finally {
      await setFlag(false)
    }
  })
})
