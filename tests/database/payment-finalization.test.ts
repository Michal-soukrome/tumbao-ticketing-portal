import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import {
  allocations, attemptRow, auditActions, createAttempt, describeDatabase, finalize, lapseHold,
  makeEvent, orderRow, outboxOf, pay, reserve, sql, ticketsOf,
} from './support'

// NOTE: every test that calls the global expire_stale_orders() lives in this file, so
// parallel test files never see their lapsed orders swept underneath them.

const sweep = async () => (await sql<{ n: number }[]>`select public.expire_stale_orders() as n`)[0]!.n

describeDatabase('finalize_payment', () => {
  afterAll(async () => { await sql?.end() })

  describe('normal payment', () => {
    it('sells the seats, issues one ticket per seat and queues exactly one e-mail', async () => {
      const fixture = await makeEvent(4)
      const order = await reserve(fixture, fixture.seatIds.slice(0, 3))
      const { attempt, result } = await pay(order)

      expect(result).toMatchObject({ outcome: 'FINALIZED', order_status: 'PAID', payment_status: 'PAID', tickets: 3, email_queued: true, late: false, needs_attention: false })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
      expect(await attemptRow(attempt.payment_attempt_id)).toMatchObject({ status: 'PAID', failure_code: null })

      const owned = await allocations(fixture.seatIds.slice(0, 3))
      expect(owned).toHaveLength(3)
      for (const row of owned) expect(row).toMatchObject({ order_id: order.orderId, status: 'SOLD', hold_expires_at: null })

      const tickets = await ticketsOf(order.orderId)
      expect(tickets.map((t) => t.seat_id).sort()).toEqual(fixture.seatIds.slice(0, 3))
      expect(tickets.every((t) => t.status === 'VALID')).toBe(true)

      const outbox = await outboxOf(order.orderId)
      expect(outbox).toHaveLength(1)
      expect(outbox[0]).toMatchObject({ status: 'PENDING', dedupe_key: `order-confirmation:${order.orderId}`, recipient: 'buyer@example.test' })
      // The job carries no ticket credentials; the worker reads them from the database at send time.
      expect(JSON.stringify(outbox[0]!.payload)).not.toContain(tickets[0]!.qr_token)
    })

    it('rejects an attempt amount that does not come from the order', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, [fixture.seatIds[0]!])
      const attempt = await createAttempt(order)
      expect(Number(attempt.amount_minor)).toBe(fixture.priceMinor)
      expect(attempt.currency).toBe('CZK')
    })
  })

  describe('idempotency and duplicate deliveries', () => {
    it('treats a repeated provider event as a no-op', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      const args = { attemptId: attempt.payment_attempt_id, amount: order.total, eventId: 'evt-dup-1' }
      expect((await finalize(args)).outcome).toBe('FINALIZED')
      const again = await finalize(args)
      expect(again).toMatchObject({ outcome: 'DUPLICATE_EVENT', original_outcome: 'FINALIZED', order_status: 'PAID', needs_attention: false })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    })

    it('treats a new event for an already finalized attempt as already finalized', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const { attempt } = await pay(order)
      const again = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, eventId: 'evt-other', providerRef: `ref-${attempt.payment_attempt_id}` })
      expect(again).toMatchObject({ outcome: 'ALREADY_FINALIZED', tickets: 2, needs_attention: false })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    })

    it('flags a re-notification whose facts disagree with the finalized payment', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const { attempt } = await pay(order)
      const again = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total + 100, eventId: 'evt-inconsistent', providerRef: `ref-${attempt.payment_attempt_id}` })
      expect(again).toMatchObject({ outcome: 'ALREADY_FINALIZED', needs_attention: true, reason: 'NOTIFICATION_INCONSISTENT' })
      expect(await auditActions(attempt.payment_attempt_id)).toContain('PAYMENT_NOTIFICATION_INCONSISTENT')
    })

    it('finalizes exactly once when 20 identical webhooks arrive concurrently', async () => {
      const fixture = await makeEvent(3)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      const args = { attemptId: attempt.payment_attempt_id, amount: order.total, eventId: 'evt-race' }
      const results = await Promise.all(Array.from({ length: 20 }, () => finalize(args)))
      expect(results.filter((r) => r.outcome === 'FINALIZED')).toHaveLength(1)
      expect(results.filter((r) => r.outcome === 'DUPLICATE_EVENT')).toHaveLength(19)
      expect(await ticketsOf(order.orderId)).toHaveLength(3)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    })

    it('finalizes exactly once when 20 distinct events race for the same attempt', async () => {
      const fixture = await makeEvent(3)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, eventId: `evt-distinct-${i}`, providerRef: 'ref-shared' })))
      expect(results.filter((r) => r.outcome === 'FINALIZED')).toHaveLength(1)
      expect(results.filter((r) => r.outcome === 'ALREADY_FINALIZED')).toHaveLength(19)
      expect(await ticketsOf(order.orderId)).toHaveLength(3)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    })
  })

  describe('duplicate charges for one order', () => {
    it('flags the second successful attempt, requests its refund and issues no second ticket set', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const first = await createAttempt(order, 'testpay')
      const second = await createAttempt(order, 'otherpay')
      expect((await finalize({ attemptId: first.payment_attempt_id, amount: order.total })).outcome).toBe('FINALIZED')

      const duplicate = await finalize({ attemptId: second.payment_attempt_id, provider: 'otherpay', amount: order.total })
      expect(duplicate).toMatchObject({ outcome: 'DUPLICATE_PAYMENT', order_status: 'PAID', payment_status: 'RECONCILIATION_REQUIRED', needs_attention: true })

      expect(await attemptRow(second.payment_attempt_id)).toMatchObject({ status: 'RECONCILIATION_REQUIRED', failure_code: 'DUPLICATE_PAYMENT' })
      expect(await ticketsOf(order.orderId)).toHaveLength(2)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
      expect(await auditActions(second.payment_attempt_id)).toContain('PAYMENT_DUPLICATE_DETECTED')
      const refunds = await sql`select status, reason, amount_minor::int as amount from public.refunds where payment_attempt_id = ${second.payment_attempt_id}::uuid`
      expect(refunds).toEqual([{ status: 'REQUESTED', reason: 'AUTO_DUPLICATE_PAYMENT', amount: order.total }])

      // A repeat of the duplicate notification must not stack a second refund request.
      const repeat = await finalize({ attemptId: second.payment_attempt_id, provider: 'otherpay', amount: order.total })
      expect(repeat).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', needs_attention: true })
      expect(await sql`select 1 from public.refunds where payment_attempt_id = ${second.payment_attempt_id}::uuid`).toHaveLength(1)
    })

    it('lets exactly one of two concurrently confirmed attempts win', async () => {
      const fixture = await makeEvent(3)
      const order = await reserve(fixture, fixture.seatIds)
      const a = await createAttempt(order, 'testpay')
      const b = await createAttempt(order, 'otherpay')
      const results = await Promise.all([
        finalize({ attemptId: a.payment_attempt_id, amount: order.total }),
        finalize({ attemptId: b.payment_attempt_id, provider: 'otherpay', amount: order.total }),
      ])
      expect(results.map((r) => r.outcome).sort()).toEqual(['DUPLICATE_PAYMENT', 'FINALIZED'])
      expect(await ticketsOf(order.orderId)).toHaveLength(3)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
      expect(await sql`select 1 from public.refunds where order_id = ${order.orderId}::uuid`).toHaveLength(1)
    })
  })

  describe('verification failures are recorded, never finalized', () => {
    it.each([
      ['amount', { amountDelta: -100 }, 'AMOUNT_MISMATCH'],
      ['overpayment', { amountDelta: 100 }, 'AMOUNT_MISMATCH'],
      ['currency', { currency: 'EUR' }, 'CURRENCY_MISMATCH'],
    ])('flags a %s mismatch and leaves the hold alone', async (_name, change, reason) => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      const result = await finalize({
        attemptId: attempt.payment_attempt_id,
        amount: order.total + ((change as { amountDelta?: number }).amountDelta ?? 0),
        currency: (change as { currency?: string }).currency,
      })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason, needs_attention: true, tickets: 0 })
      expect(await attemptRow(attempt.payment_attempt_id)).toMatchObject({ status: 'RECONCILIATION_REQUIRED', failure_code: reason })
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'PENDING' })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
      expect(await outboxOf(order.orderId)).toHaveLength(0)
      expect((await allocations(fixture.seatIds)).every((a) => a.status === 'HELD' && a.order_id === order.orderId)).toBe(true)
      expect(await sql`select reason from public.refunds where payment_attempt_id = ${attempt.payment_attempt_id}::uuid`).toEqual([{ reason: `AUTO_${reason}` }])
    })

    it('flags a provider reference that differs from the one stored on the attempt', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      await sql`select public.attach_provider_session(${attempt.payment_attempt_id}::uuid, 'testpay', 'ref-real', 'https://pay.example/real')`
      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, providerRef: 'ref-forged' })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'PROVIDER_REF_MISMATCH' })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
    })

    it('later accepts a correct payment on the same order after a mismatched one', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const bad = await createAttempt(order, 'testpay')
      expect((await finalize({ attemptId: bad.payment_attempt_id, amount: 1 })).outcome).toBe('RECONCILIATION_REQUIRED')
      const good = await createAttempt(order, 'otherpay')
      expect((await finalize({ attemptId: good.payment_attempt_id, provider: 'otherpay', amount: order.total })).outcome).toBe('FINALIZED')
      expect(await ticketsOf(order.orderId)).toHaveLength(1)
    })

    it('does not guess when contract inputs are wrong', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      const id = attempt.payment_attempt_id
      await expect(finalize({ attemptId: randomUUID(), amount: 1 })).rejects.toMatchObject({ message: 'PAYMENT_ATTEMPT_NOT_FOUND' })
      await expect(finalize({ attemptId: id, provider: 'otherpay', amount: order.total })).rejects.toMatchObject({ message: 'PROVIDER_MISMATCH' })
      await expect(finalize({ attemptId: id, amount: -1 })).rejects.toMatchObject({ message: 'VALIDATION_ERROR' })
      await expect(finalize({ attemptId: id, amount: order.total, currency: 'CZKK' })).rejects.toMatchObject({ message: 'VALIDATION_ERROR' })
      await expect(finalize({ attemptId: id, amount: order.total, eventId: ' ' })).rejects.toMatchObject({ message: 'VALIDATION_ERROR' })
      expect(await ticketsOf(order.orderId)).toHaveLength(0)
    })

    it('refuses a provider event id that belongs to another attempt', async () => {
      const fixture = await makeEvent(2)
      const first = await reserve(fixture, [fixture.seatIds[0]!])
      const second = await reserve(fixture, [fixture.seatIds[1]!])
      const a = await createAttempt(first)
      const b = await createAttempt(second)
      await finalize({ attemptId: a.payment_attempt_id, amount: first.total, eventId: 'evt-shared' })
      await expect(finalize({ attemptId: b.payment_attempt_id, amount: second.total, eventId: 'evt-shared' }))
        .rejects.toMatchObject({ message: 'PROVIDER_EVENT_ID_REUSED' })
      expect(await ticketsOf(second.orderId)).toHaveLength(0)
    })
  })

  describe('expired holds and late payments', () => {
    it('honours a payment whose hold lapsed but was not yet reclaimed', async () => {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order) // started in time ...
      await lapseHold(order.orderId) // ... confirmed by the provider after the hold lapsed, before any sweep
      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total })
      expect(result).toMatchObject({ outcome: 'FINALIZED', late: true })
      expect((await allocations(fixture.seatIds)).every((a) => a.status === 'SOLD' && a.order_id === order.orderId)).toBe(true)
      expect(await auditActions(order.orderId)).toContain('PAYMENT_FINALIZED_LATE')
    })

    it('re-acquires the exact seats for a late payment after the sweeper expired the order and nobody took them', async () => {
      const fixture = await makeEvent(3)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      await lapseHold(order.orderId)
      await sweep()
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' })
      expect(await allocations(fixture.seatIds)).toHaveLength(0)

      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total })
      expect(result).toMatchObject({ outcome: 'FINALIZED', late: true, order_status: 'PAID', tickets: 3 })
      expect((await allocations(fixture.seatIds)).every((a) => a.status === 'SOLD' && a.order_id === order.orderId)).toBe(true)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
    })

    it('never takes a seat back from the order that reserved it after expiry', async () => {
      const fixture = await makeEvent(3)
      const late = await reserve(fixture, fixture.seatIds.slice(0, 2))
      const attempt = await createAttempt(late)
      await lapseHold(late.orderId)
      await sweep()
      const newcomer = await reserve(fixture, [fixture.seatIds[1]!, fixture.seatIds[2]!])
      const before = await allocations(fixture.seatIds)

      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: late.total })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT', order_status: 'RECONCILIATION_REQUIRED', payment_status: 'RECONCILIATION_REQUIRED', tickets: 0, needs_attention: true })

      // The newcomer's holds are byte-for-byte untouched and the late order owns nothing.
      expect(await allocations(fixture.seatIds)).toEqual(before)
      expect((await allocations(fixture.seatIds)).filter((a) => a.order_id === late.orderId)).toHaveLength(0)
      expect(await ticketsOf(late.orderId)).toHaveLength(0)
      expect(await outboxOf(late.orderId)).toHaveLength(0)
      expect(await orderRow(late.orderId)).toMatchObject({ status: 'RECONCILIATION_REQUIRED' })
      expect(await orderRow(newcomer.orderId)).toMatchObject({ status: 'PENDING' })
      expect(await auditActions(attempt.payment_attempt_id)).toContain('PAYMENT_RECONCILIATION_REQUIRED')
      expect(await sql`select status, reason from public.refunds where payment_attempt_id = ${attempt.payment_attempt_id}::uuid`).toEqual([{ status: 'REQUESTED', reason: 'AUTO_SEAT_CONFLICT' }])

      // The newcomer can still pay for those seats afterwards.
      expect((await pay(newcomer)).result.outcome).toBe('FINALIZED')
    })

    it('does not overwrite seats that another order has already paid for', async () => {
      const fixture = await makeEvent(2)
      const late = await reserve(fixture, [fixture.seatIds[0]!])
      const attempt = await createAttempt(late)
      await lapseHold(late.orderId)
      await sweep()
      const winner = await reserve(fixture, [fixture.seatIds[0]!])
      expect((await pay(winner)).result.outcome).toBe('FINALIZED')
      const winnerTickets = await ticketsOf(winner.orderId)

      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: late.total })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT' })
      expect(await allocations([fixture.seatIds[0]!])).toEqual([expect.objectContaining({ order_id: winner.orderId, status: 'SOLD' })])
      expect(await ticketsOf(winner.orderId)).toEqual(winnerTickets)
      expect(await ticketsOf(late.orderId)).toHaveLength(0)
    })

    it('releases only its own stale holds when just some of its seats were taken', async () => {
      const fixture = await makeEvent(3)
      const late = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(late)
      await lapseHold(late.orderId)
      // A newcomer lazily reclaims one expired seat through reserve_seats; the sweeper has not run.
      const newcomer = await reserve(fixture, [fixture.seatIds[1]!])

      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: late.total })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT' })
      const remaining = await allocations(fixture.seatIds)
      expect(remaining).toEqual([expect.objectContaining({ seat_id: fixture.seatIds[1], order_id: newcomer.orderId, status: 'HELD' })])
    })

    it('reclaims a seat another order held but let expire, exactly as a new reservation would', async () => {
      const fixture = await makeEvent(1)
      const buyer = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(buyer)
      await lapseHold(buyer.orderId)
      await sweep() // the seat is free again ...
      const stale = await reserve(fixture, fixture.seatIds) // ... another order holds it ...
      await lapseHold(stale.orderId) // ... and lets that hold lapse without anyone reclaiming it.
      expect(await allocations(fixture.seatIds)).toEqual([expect.objectContaining({ order_id: stale.orderId, status: 'HELD' })])

      const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: buyer.total })
      expect(result).toMatchObject({ outcome: 'FINALIZED', late: true })
      expect(await allocations(fixture.seatIds)).toEqual([expect.objectContaining({ order_id: buyer.orderId, status: 'SOLD' })])
    })

    it('never revives an explicitly cancelled order, whether or not its seats are free', async () => {
      const fixture = await makeEvent(2)
      const free = await reserve(fixture, [fixture.seatIds[0]!])
      const freeAttempt = await createAttempt(free)
      await sql`select public.cancel_pending_order(${free.orderId}::uuid, ${free.accessHash})`
      const freeResult = await finalize({ attemptId: freeAttempt.payment_attempt_id, amount: free.total })
      expect(freeResult).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'ORDER_CANCELLED', order_status: 'CANCELLED', tickets: 0, needs_attention: true })
      expect(await orderRow(free.orderId)).toMatchObject({ status: 'CANCELLED' })
      expect(await allocations([fixture.seatIds[0]!])).toHaveLength(0) // the free seat stays free
      expect(await ticketsOf(free.orderId)).toHaveLength(0)
      expect(await outboxOf(free.orderId)).toHaveLength(0)
      expect(await sql`select status, reason from public.refunds where payment_attempt_id = ${freeAttempt.payment_attempt_id}::uuid`)
        .toEqual([{ status: 'REQUESTED', reason: 'AUTO_ORDER_CANCELLED' }])
      expect(await auditActions(freeAttempt.payment_attempt_id)).toContain('PAYMENT_RECONCILIATION_REQUIRED')

      const taken = await reserve(fixture, [fixture.seatIds[1]!])
      const takenAttempt = await createAttempt(taken)
      await sql`select public.cancel_pending_order(${taken.orderId}::uuid, ${taken.accessHash})`
      const other = await reserve(fixture, [fixture.seatIds[1]!])
      const result = await finalize({ attemptId: takenAttempt.payment_attempt_id, amount: taken.total })
      expect(result).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'ORDER_CANCELLED' })
      expect(await allocations([fixture.seatIds[1]!])).toEqual([expect.objectContaining({ order_id: other.orderId, status: 'HELD' })])
    })

    it('still honours an EXPIRED order (the system ran out of time, the customer did not cancel)', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      await lapseHold(order.orderId)
      await sweep()
      expect(await orderRow(order.orderId)).toMatchObject({ status: 'EXPIRED' })
      expect((await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total })).outcome).toBe('FINALIZED')
    })

    it('treats a seat that has become unsellable or already ticketed as a conflict', async () => {
      const fixture = await makeEvent(2)
      const inactive = await reserve(fixture, [fixture.seatIds[0]!])
      const a = await createAttempt(inactive)
      await sql`update public.seats set is_active = false where id = ${fixture.seatIds[0]!}::uuid`
      expect(await finalize({ attemptId: a.payment_attempt_id, amount: inactive.total })).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_NOT_SELLABLE' })

      const ticketed = await reserve(fixture, [fixture.seatIds[1]!])
      const b = await createAttempt(ticketed)
      // An active ticket for this seat that belongs to some other order must block finalization.
      await sql`insert into public.tickets (order_id, seat_id, ticket_code, qr_token)
                values (${inactive.orderId}::uuid, ${fixture.seatIds[1]!}::uuid, 'TMB-LEGACY', 'legacy-token-1')`
      expect(await finalize({ attemptId: b.payment_attempt_id, amount: ticketed.total })).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'TICKET_CONFLICT' })
    })

    it('still finalizes when the order has no recipient, and records that no e-mail was queued', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds, { email: null })
      const attempt = await sql<{ id: string }[]>`
        insert into public.payment_attempts (order_id, provider, amount_minor, currency)
        values (${order.orderId}::uuid, 'testpay', ${order.total}, 'CZK') returning id`
      const result = await finalize({ attemptId: attempt[0]!.id, amount: order.total })
      expect(result).toMatchObject({ outcome: 'FINALIZED', email_queued: false, tickets: 1 })
      expect(await outboxOf(order.orderId)).toHaveLength(0)
      expect(await auditActions(order.orderId)).toContain('CONFIRMATION_EMAIL_NOT_QUEUED')
    })
  })

  describe('payment attempt lifecycle', () => {
    it('requires customer details, a live hold and the right token', async () => {
      const fixture = await makeEvent(2)
      const noCustomer = await reserve(fixture, [fixture.seatIds[0]!], { email: null })
      await expect(createAttempt(noCustomer)).rejects.toMatchObject({ message: 'CUSTOMER_REQUIRED' })
      const order = await reserve(fixture, [fixture.seatIds[1]!])
      await expect(sql`select public.create_payment_attempt(${order.orderId}::uuid, 'wrong-token', 'testpay')`).rejects.toMatchObject({ message: 'ORDER_NOT_FOUND' })
      await expect(sql`select public.create_payment_attempt(${order.orderId}::uuid, ${order.accessHash}, 'Bad Provider')`).rejects.toMatchObject({ message: 'VALIDATION_ERROR' })
      await lapseHold(order.orderId)
      await expect(createAttempt(order)).rejects.toMatchObject({ message: 'ORDER_NOT_PAYABLE' })
    })

    it('reuses an open attempt for the same provider and creates a new one for another', async () => {
      const fixture = await makeEvent(1)
      const order = await reserve(fixture, fixture.seatIds)
      const first = await createAttempt(order, 'testpay')
      const again = await createAttempt(order, 'testpay')
      const other = await createAttempt(order, 'otherpay')
      expect(first.reused).toBe(false)
      expect(again).toMatchObject({ reused: true, payment_attempt_id: first.payment_attempt_id })
      expect(other.payment_attempt_id).not.toBe(first.payment_attempt_id)
    })

    it('attaches a provider session once and refuses a conflicting reference', async () => {
      const fixture = await makeEvent(2)
      const first = await reserve(fixture, [fixture.seatIds[0]!])
      const second = await reserve(fixture, [fixture.seatIds[1]!])
      const a = await createAttempt(first)
      const b = await createAttempt(second)
      await sql`select public.attach_provider_session(${a.payment_attempt_id}::uuid, 'testpay', 'ref-1', 'https://pay.example/1')`
      await sql`select public.attach_provider_session(${a.payment_attempt_id}::uuid, 'testpay', 'ref-1', 'https://pay.example/1')`
      await expect(sql`select public.attach_provider_session(${a.payment_attempt_id}::uuid, 'testpay', 'ref-2')`).rejects.toMatchObject({ message: 'PROVIDER_REF_CONFLICT' })
      await expect(sql`select public.attach_provider_session(${b.payment_attempt_id}::uuid, 'testpay', 'ref-1')`).rejects.toMatchObject({ message: 'PROVIDER_REF_CONFLICT' })
      expect(await attemptRow(a.payment_attempt_id)).toMatchObject({ status: 'PENDING', provider_ref: 'ref-1' })
    })

    it('records failures without touching the order and never downgrades a paid attempt', async () => {
      const fixture = await makeEvent(2)
      const failing = await reserve(fixture, [fixture.seatIds[0]!])
      const failingAttempt = await createAttempt(failing)
      const failed = await sql<{ r: { payment_status: string } }[]>`select public.mark_payment_attempt_failed(${failingAttempt.payment_attempt_id}::uuid, 'testpay', 'FAILED', 'DECLINED', 'card declined') as r`
      expect(failed[0]!.r.payment_status).toBe('FAILED')
      expect(await orderRow(failing.orderId)).toMatchObject({ status: 'PENDING' })
      // The customer can retry, and a success reported after an earlier failure is still honoured.
      expect((await finalize({ attemptId: failingAttempt.payment_attempt_id, amount: failing.total })).outcome).toBe('FINALIZED')

      const paid = await reserve(fixture, [fixture.seatIds[1]!])
      const { attempt } = await pay(paid)
      const stillPaid = await sql<{ r: { payment_status: string } }[]>`select public.mark_payment_attempt_failed(${attempt.payment_attempt_id}::uuid, 'testpay', 'CANCELLED') as r`
      expect(stillPaid[0]!.r.payment_status).toBe('PAID')
    })
  })

  describe('lock ordering under mixed concurrent load', () => {
    it('never deadlocks and never breaks the inventory invariants', async () => {
      const eventIds: string[] = []
      const errors: Array<{ code?: string; message: string }> = []
      const expected = new Set(['SEAT_UNAVAILABLE', 'ORDER_NOT_PAYABLE', 'ORDER_NOT_CANCELLABLE', 'ORDER_NOT_FOUND', 'INVALID_SEAT', 'CUSTOMER_REQUIRED', 'PAYMENT_RECONCILIATION_REQUIRED'])
      const track = async <T>(work: Promise<T>) => {
        try { return await work } catch (error) {
          const e = error as { code?: string; message: string }
          errors.push(e)
          return null
        }
      }

      for (let round = 0; round < 40; round++) {
        const fixture = await makeEvent(4)
        eventIds.push(fixture.eventId)
        const seats = fixture.seatIds
        const owner = await reserve(fixture, seats)
        const attempt = await createAttempt(owner).catch(() => null)
        if (round % 2 === 0) await lapseHold(owner.orderId)
        await Promise.all([
          track(attempt ? finalize({ attemptId: attempt.payment_attempt_id, amount: owner.total }) : Promise.resolve(null)),
          track(sql`select public.cancel_pending_order(${owner.orderId}::uuid, ${owner.accessHash})`),
          track(sweep()),
          track(reserve(fixture, [seats[0]!, seats[1]!])),
          track(reserve(fixture, [seats[2]!, seats[3]!])),
          track(reserve(fixture, [seats[1]!, seats[2]!])),
          track(sweep()),
        ])
      }

      const deadlocks = errors.filter((e) => e.code === '40P01')
      expect(deadlocks).toEqual([])
      expect(errors.filter((e) => !expected.has(e.message))).toEqual([])

      // Invariants after the storm.
      const paidWithoutSoldSeats = await sql`
        select o.id from public.orders o
         where o.event_id = any(${eventIds}::uuid[]) and o.status = 'PAID'
           and exists (select 1 from public.order_seats os
                        where os.order_id = o.id
                          and not exists (select 1 from public.seat_allocations a
                                           where a.seat_id = os.seat_id and a.order_id = o.id and a.status = 'SOLD'))`
      expect(paidWithoutSoldSeats).toEqual([])
      const ticketsWithoutOwner = await sql`
        select t.id from public.tickets t join public.seats s on s.id = t.seat_id
         where s.event_id = any(${eventIds}::uuid[]) and t.status in ('VALID', 'CHECKED_IN')
           and not exists (select 1 from public.seat_allocations a
                            where a.seat_id = t.seat_id and a.order_id = t.order_id and a.status = 'SOLD')`
      expect(ticketsWithoutOwner).toEqual([])
      const paidOrderTicketCounts = await sql<{ seats: number; tickets: number }[]>`
        select (select count(*) from public.order_seats os where os.order_id = o.id)::int as seats,
               (select count(*) from public.tickets t where t.order_id = o.id and t.status <> 'VOID')::int as tickets
          from public.orders o where o.event_id = any(${eventIds}::uuid[]) and o.status = 'PAID'`
      for (const row of paidOrderTicketCounts) expect(row.tickets).toBe(row.seats)
      const outboxPerOrder = await sql<{ n: number }[]>`
        select count(*)::int as n from public.email_outbox e join public.orders o on o.id = e.order_id
         where o.event_id = any(${eventIds}::uuid[]) group by e.order_id`
      for (const row of outboxPerOrder) expect(row.n).toBe(1)
    }, 120_000)
  })
})
