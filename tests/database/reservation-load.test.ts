import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { afterAll, expect, it } from 'vitest'
import {
  allocations, attemptRow, connectionString, createAttempt, describeDatabase, lapseHold, makeEvent, orderRow, outboxOf, sql, ticketsOf,
  type Fixture, type Json,
} from './support'

// LOCAL DATABASE CONCURRENCY ONLY. Every simulated customer owns a separate PostgreSQL connection
// (own backend process) and a unique session; calls are released together through a barrier. The
// functions under test are the real SQL functions. This is NOT hosted capacity evidence: no
// Supabase pooler, Edge Function, HTTP, Stripe or Resend is involved, and the numbers come from one
// throw-away local server on this machine. Results are printed as `LOADREPORT {json}` lines.

type Outcome = { index: number; ok: boolean; conflict: boolean; code: string; message: string; ms: number; result?: Json }
const report: Array<Record<string, unknown>> = []

const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : 0
const round = (n: number) => Math.round(n * 100) / 100

interface Customer { db: postgres.Sql; session: string; access: string; pid: number }

async function customers(count: number): Promise<Customer[]> {
  const list = Array.from({ length: count }, () => ({
    db: postgres(connectionString!, { max: 1, onnotice: () => {} }),
    session: `session-${randomUUID()}`, access: `access-${randomUUID()}`, pid: 0,
  }))
  // Open every connection first so connection set-up is not part of the measured latency.
  await Promise.all(list.map(async (c) => { c.pid = (await c.db<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid }))
  expect(new Set(list.map((c) => c.pid)).size).toBe(count) // genuinely independent backends
  return list
}
const hangUp = (list: Customer[]) => Promise.all(list.map((c) => c.db.end({ timeout: 5 })))

// Releases all callers at once and times each call on its own.
async function fireTogether<T extends { db: postgres.Sql }>(
  actors: T[], action: (actor: T, index: number) => Promise<Json | undefined>,
): Promise<{ outcomes: Outcome[]; totalMs: number }> {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = performance.now()
  const pending = actors.map(async (actor, index): Promise<Outcome> => {
    await gate
    const t0 = performance.now()
    try {
      const result = await action(actor, index)
      return { index, ok: true, conflict: false, code: '', message: '', ms: performance.now() - t0, result }
    } catch (error) {
      const e = error as { code?: string; message?: string }
      const message = e.message ?? String(error)
      return { index, ok: false, conflict: message === 'SEAT_UNAVAILABLE', code: e.code ?? '', message, ms: performance.now() - t0 }
    }
  })
  release()
  const outcomes = await Promise.all(pending)
  return { outcomes, totalMs: performance.now() - started }
}

const reserveAs = (fixture: Fixture, seatIds: string[]) => async (c: Customer) =>
  (await c.db<{ result: Json }[]>`select public.reserve_seats(${fixture.eventId}::uuid, ${seatIds}::uuid[], ${c.session}, ${c.access}) as result`)[0]!.result

function summarize(name: string, outcomes: Outcome[], totalMs: number, extra: Record<string, unknown> = {}) {
  const sorted = outcomes.map((o) => o.ms).sort((a, b) => a - b)
  const unexpected = outcomes.filter((o) => !o.ok && !o.conflict)
  const row = {
    scenario: name, customers: outcomes.length, successes: outcomes.filter((o) => o.ok).length,
    conflicts: outcomes.filter((o) => o.conflict).length, unexpected: unexpected.length,
    unexpectedDetail: unexpected.slice(0, 3).map((o) => `${o.code} ${o.message}`),
    totalMs: round(totalMs), p50Ms: round(percentile(sorted, 50)), p95Ms: round(percentile(sorted, 95)), maxMs: round(sorted.at(-1) ?? 0),
    ...extra,
  }
  report.push(row)
  console.log(`LOADREPORT ${JSON.stringify(row)}`)
  return row
}

// Rules that must hold for one event whatever the interleaving was.
async function expectNoDoubleOrPartial(eventId: string, expectedOrders: number, expectedHeldSeats: number) {
  const orders = await sql<{ id: string; seats: number; held: number }[]>`
    select o.id, (select count(*)::int from public.order_seats os where os.order_id = o.id) as seats,
           (select count(*)::int from public.seat_allocations a where a.order_id = o.id) as held
      from public.orders o where o.event_id = ${eventId}::uuid`
  expect(orders).toHaveLength(expectedOrders) // a failed reservation leaves no order behind
  for (const order of orders) {
    expect(order.seats).toBeGreaterThan(0)
    expect(order.held).toBe(order.seats) // all-or-nothing: every seat of the order is allocated to it
  }
  const [counted] = await sql<{ n: number }[]>`select count(*)::int as n from public.seat_allocations a join public.seats s on s.id = a.seat_id where s.event_id = ${eventId}::uuid`
  expect(counted!.n).toBe(expectedHeldSeats)
  // One allocation per seat is also enforced by the primary key; check the reverse: no seat sold twice.
  expect(await sql`select t.seat_id from public.tickets t join public.seats s on s.id = t.seat_id where s.event_id = ${eventId}::uuid and t.status <> 'VOID' group by t.seat_id having count(*) > 1`).toHaveLength(0)
}

// Small deterministic generator so a failing interleaving can be re-run with the same inputs.
function rng(seed: number) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

describeDatabase('reservation concurrency and load (local PostgreSQL, independent connections)', () => {
  afterAll(async () => {
    console.log(`LOADREPORT_TABLE\n${JSON.stringify(report, null, 1)}`)
    await sql?.end()
  })

  it.each([5, 100])('%i concurrent customers competing for the same seat: exactly one wins, the rest get SEAT_UNAVAILABLE', async (count) => {
    const fixture = await makeEvent(1)
    const crowd = await customers(count)
    try {
      const { outcomes, totalMs } = await fireTogether(crowd, (c) => reserveAs(fixture, fixture.seatIds)(c))
      const row = summarize(`same seat x${count}`, outcomes, totalMs, { distinctBackends: count })
      expect(row).toMatchObject({ successes: 1, conflicts: count - 1, unexpected: 0 })
      const winner = outcomes.find((o) => o.ok)!
      expect(await allocations(fixture.seatIds)).toEqual([expect.objectContaining({ order_id: winner.result!.order_id, status: 'HELD' })])
      await expectNoDoubleOrPartial(fixture.eventId, 1, 1)
    } finally { await hangUp(crowd) }
  }, 120_000)

  it('50 concurrent customers reserving distinct available seats all succeed', async () => {
    const fixture = await makeEvent(50)
    const crowd = await customers(50)
    try {
      const { outcomes, totalMs } = await fireTogether(crowd, (c, i) => reserveAs(fixture, [fixture.seatIds[i]!])(c))
      const row = summarize('distinct seats x50', outcomes, totalMs, { distinctBackends: 50 })
      expect(row).toMatchObject({ successes: 50, conflicts: 0, unexpected: 0 })
      expect(new Set(outcomes.map((o) => o.result!.order_number)).size).toBe(50) // unique order numbers under contention on the sequence
      await expectNoDoubleOrPartial(fixture.eventId, 50, 50)
    } finally { await hangUp(crowd) }
  }, 120_000)

  it('overlapping multi-seat groups, requested in mixed seat order: all-or-nothing, no partial allocation, no deadlock', async () => {
    const rounds = 8
    const customersPerRound = 40
    const seatsPerEvent = 12
    const random = rng(20261217)
    const all: Outcome[] = []
    let totalMs = 0
    let winners = 0
    for (let round_ = 0; round_ < rounds; round_++) {
      const fixture = await makeEvent(seatsPerEvent)
      const crowd = await customers(customersPerRound)
      // Each customer wants 2-4 random seats, listed in a random order (opposite orders are the deadlock-prone case).
      const wanted = crowd.map(() => {
        const size = 2 + Math.floor(random() * 3)
        const pool = [...fixture.seatIds]
        const picked: string[] = []
        while (picked.length < size) picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]!)
        return picked
      })
      try {
        const { outcomes, totalMs: ms } = await fireTogether(crowd, (c, i) => reserveAs(fixture, wanted[i]!)(c))
        totalMs += ms
        all.push(...outcomes)
        const won = outcomes.filter((o) => o.ok)
        winners += won.length
        expect(outcomes.filter((o) => !o.ok && !o.conflict)).toEqual([]) // no deadlock (40P01) or any other surprise
        // Winners are pairwise disjoint and each holds exactly the seats it asked for.
        const claimed = won.flatMap((o) => wanted[o.index]!)
        expect(new Set(claimed).size).toBe(claimed.length)
        for (const o of won) {
          const held = await sql<{ seat_id: string }[]>`select seat_id from public.seat_allocations where order_id = ${o.result!.order_id}::uuid`
          expect(held.map((h) => h.seat_id).sort()).toEqual([...wanted[o.index]!].sort())
        }
        // Losers hold nothing, and nothing outside the winners' seats is allocated.
        await expectNoDoubleOrPartial(fixture.eventId, won.length, claimed.length)
        expect(won.length).toBeGreaterThan(0)
      } finally { await hangUp(crowd) }
    }
    const row = summarize(`overlapping groups ${rounds} rounds x${customersPerRound}`, all, totalMs, { rounds, winners, seatsPerEvent })
    expect(row.unexpected).toBe(0)
    expect(row.successes).toBe(winners)
  }, 240_000)

  it('stale holds reclaimed by new reservations while the sweeper expires the same order: no deadlock, no partial reservation', async () => {
    const rounds = 60
    const all: Outcome[] = []
    let totalMs = 0
    for (let r = 0; r < rounds; r++) {
      const fixture = await makeEvent(4)
      const descending = [...fixture.seatIds].reverse() // the previous owner's rows are stored in descending seat order
      const owner = await customers(1)
      await reserveAs(fixture, descending)(owner[0]!)
      await hangUp(owner)
      await sql`update public.orders set expires_at = now() - interval '1 minute', created_at = now() - interval '1 hour' where event_id = ${fixture.eventId}::uuid`
      await sql`update public.seat_allocations set hold_expires_at = now() - interval '1 minute' where seat_id = any(${fixture.seatIds}::uuid[])`
      const [a, b, c, d] = fixture.seatIds as [string, string, string, string]
      const wanted = [[a, b], [c, d], [b, c], [d, c, b, a]]
      const actors = await customers(wanted.length + 2)
      try {
        const { outcomes, totalMs: ms } = await fireTogether(actors, async (actor, i) => {
          if (i >= wanted.length) { await actor.db`select public.expire_stale_orders()`; return { role: 'sweeper' } }
          return await reserveAs(fixture, wanted[i]!)(actor)
        })
        totalMs += ms
        all.push(...outcomes)
        expect(outcomes.filter((o) => !o.ok && !o.conflict)).toEqual([]) // a deadlock (40P01) would show up here
        const live = await sql<{ seats: number; held: number }[]>`
          select (select count(*)::int from public.order_seats os where os.order_id = o.id) as seats,
                 (select count(*)::int from public.seat_allocations a where a.order_id = o.id) as held
            from public.orders o where o.event_id = ${fixture.eventId}::uuid and o.status = 'PENDING'`
        for (const row of live) expect(row.held).toBe(row.seats) // never a partially allocated reservation
      } finally { await hangUp(actors) }
    }
    const row = summarize(`stale-hold reclaim vs sweeper, ${rounds} rounds`, all, totalMs, { rounds })
    expect(row.unexpected).toBe(0)
  }, 240_000)

  it('expiry sweep, a late verified payment and other customers reserving the same seat race: one owner, no double sale, no unexpected error', async () => {
    const rounds = 40
    const rivalsPerRound = 8
    const all: Outcome[] = []
    let totalMs = 0
    const tally = { paymentWon: 0, rivalWon: 0 }
    const jitter = rng(1217)
    for (let r = 0; r < rounds; r++) {
      const fixture = await makeEvent(1)
      const owner = await customers(1)
      const first = await reserveAs(fixture, fixture.seatIds)(owner[0]!)
      const order = { orderId: first.order_id as string, accessHash: owner[0]!.access, sessionHash: owner[0]!.session, total: Number(first.total_minor) }
      await sql`update public.orders set customer_name = 'Test Buyer', customer_email = 'buyer@example.test' where id = ${order.orderId}::uuid`
      const attempt = await createAttempt(order)
      await lapseHold(order.orderId) // hold over; payment already started in time; nothing has swept it yet
      await hangUp(owner)

      // Actors: 1 sweeper, 1 verified payment, N rivals. Each on its own connection.
      const actors = await customers(2 + rivalsPerRound)
      try {
        const { outcomes, totalMs: ms } = await fireTogether(actors, async (c, i) => {
          if (i === 0) { await c.db`select public.expire_stale_orders()`; return { role: 'sweeper' } }
          if (i === 1) {
            const [row] = await c.db<{ result: Json }[]>`
              select public.finalize_payment(${attempt.payment_attempt_id}::uuid, 'testpay', ${`ref-${attempt.payment_attempt_id}`},
                ${`evt-${randomUUID()}`}, ${order.total}::bigint, 'CZK', 'hash-1') as result`
            return { role: 'payment', ...row!.result }
          }
          // Alternate who is first so both interleavings are exercised: odd rounds the rivals wait 20-40 ms.
          if (r % 2 === 1) await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(jitter() * 20)))
          return { role: 'rival', ...(await reserveAs(fixture, fixture.seatIds)(c)) }
        })
        totalMs += ms
        all.push(...outcomes)
        expect(outcomes.filter((o) => !o.ok && !o.conflict)).toEqual([]) // only SEAT_UNAVAILABLE is an acceptable failure

        const paid = outcomes[1]!.result!
        const rivalWinners = outcomes.slice(2).filter((o) => o.ok)
        const seat = await allocations(fixture.seatIds)
        const tickets = await ticketsOf(order.orderId)
        const refunds = await sql<{ reason: string }[]>`select reason from public.refunds where order_id = ${order.orderId}::uuid`

        if (paid.outcome === 'FINALIZED') {
          // The payment won the seat: every rival must have lost, and the seat is SOLD to the payer.
          tally.paymentWon++
          expect(rivalWinners).toHaveLength(0)
          expect(seat).toEqual([expect.objectContaining({ order_id: order.orderId, status: 'SOLD' })])
          expect(tickets).toHaveLength(1)
          expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
          expect(refunds).toEqual([])
          expect(await outboxOf(order.orderId)).toHaveLength(1)
        } else {
          // A rival got the seat first: the payer is refunded, holds nothing and gets no ticket.
          tally.rivalWon++
          expect(paid).toMatchObject({ outcome: 'RECONCILIATION_REQUIRED', reason: 'SEAT_CONFLICT' })
          expect(rivalWinners).toHaveLength(1)
          expect(seat).toEqual([expect.objectContaining({ order_id: rivalWinners[0]!.result!.order_id, status: 'HELD' })])
          expect(tickets).toEqual([])
          expect(refunds).toEqual([{ reason: 'AUTO_SEAT_CONFLICT' }])
          expect(await outboxOf(order.orderId)).toEqual([])
          expect(await attemptRow(attempt.payment_attempt_id)).toMatchObject({ status: 'RECONCILIATION_REQUIRED' })
        }
        // Never both: one seat has exactly one owner and at most one live claim.
        expect(seat).toHaveLength(1)
      } finally { await hangUp(actors) }
    }
    const row = summarize(`expiry+payment+${rivalsPerRound} rivals, ${rounds} rounds`, all, totalMs, { rounds, ...tally })
    expect(row.unexpected).toBe(0)
    expect(tally.paymentWon + tally.rivalWon).toBe(rounds)
    expect(tally.paymentWon).toBeGreaterThan(0) // both outcomes were actually observed, not just one interleaving
    expect(tally.rivalWon).toBeGreaterThan(0)
  }, 240_000)
})
