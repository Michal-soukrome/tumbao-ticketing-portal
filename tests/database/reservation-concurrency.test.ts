import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Direct SQL is test-only and targets the Postgres instance inside the local
// Supabase stack. Production application code never opens a database socket.
const connectionString = process.env.SUPABASE_LOCAL_DB_URL
const apiUrl = process.env.SUPABASE_LOCAL_API_URL
const describeDatabase = connectionString ? describe : describe.skip
const sql = connectionString ? postgres(connectionString, { max: 25 }) : null
const eventId = '00000000-0000-4000-8000-000000000001'
const createdOrders: string[] = []
type ReservationRow = { result: { order_id: string } }

describeDatabase('reserve_seats database concurrency', () => {
  let seatIds: string[]

  beforeAll(async () => {
    seatIds = (await sql!<{ id: string }[]>`select id from public.seats s where s.event_id = ${eventId}::uuid and s.is_active and not exists (select 1 from public.seat_allocations a where a.seat_id = s.id) order by id limit 6`).map((row) => row.id)
  })

  afterAll(async () => {
    if (createdOrders.length) await sql!`delete from public.orders where id = any(${createdOrders}::uuid[])`
    await sql?.end()
  })

  it('allows exactly one of 20 concurrent attempts for one seat', async () => {
    const reserve = async (index: number): Promise<ReservationRow[]> =>
      await sql!<ReservationRow[]>`select public.reserve_seats(${eventId}::uuid, array[${seatIds[0]!}::uuid], ${`session-${index}`}, ${`access-${index}`}) as result`
    const calls = Array.from({ length: 20 }, (_, index) => reserve(index))
    const results = await Promise.allSettled(calls)
    const successes = results.filter((result): result is PromiseFulfilledResult<ReservationRow[]> => result.status === 'fulfilled')
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    createdOrders.push(...successes.map((result) => result.value[0]!.result.order_id))
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(19)
    for (const failure of failures) {
      expect(failure.reason).toMatchObject({ message: 'SEAT_UNAVAILABLE' })
    }
    const allocations = await sql!<{ order_id: string }[]>`select order_id from public.seat_allocations where seat_id = ${seatIds[0]!}::uuid`
    expect(allocations).toEqual([{ order_id: successes[0]!.value[0]!.result.order_id }])
  })

  it('never creates a partial allocation for overlapping requests', async () => {
    const reserve = async (ids: [string, string], session: string): Promise<ReservationRow[]> =>
      await sql!<ReservationRow[]>`select public.reserve_seats(${eventId}::uuid, array[${ids[0]}::uuid, ${ids[1]}::uuid], ${session}, ${`access-${session}`}, null, null) as result`
    const first = reserve([seatIds[1]!, seatIds[2]!], 'overlap-a')
    const second = reserve([seatIds[2]!, seatIds[3]!], 'overlap-b')
    const results = await Promise.allSettled([first, second])
    const successes = results.filter((result): result is PromiseFulfilledResult<ReservationRow[]> => result.status === 'fulfilled')
    createdOrders.push(...successes.map((result) => result.value[0]!.result.order_id))
    expect(successes).toHaveLength(1)
    const allocationCount = await sql!<{ count: number }[]>`select count(*)::int as count from public.seat_allocations where order_id = ${successes[0]!.value[0]!.result.order_id}::uuid`
    expect(allocationCount[0]!.count).toBe(2)
  })

  it('keeps the original expiry when a cancelled reservation changes seats', async () => {
    // Exclude the seats other tests in this file rely on; otherwise which seats are
    // still free here depends on which overlapping reservation won earlier.
    const availableSeats = await sql!<{ id: string }[]>`select id from public.seats s where s.event_id = ${eventId}::uuid and s.is_active and s.id <> all(${seatIds}::uuid[]) and not exists (select 1 from public.seat_allocations a where a.seat_id = s.id) order by id limit 2`
    const session = `seat-change-${Date.now()}-${Math.random()}`
    const accessHash = `access-${session}`
    const first = await sql!<{ result: { order_id: string; expires_at: string } }[]>`select public.reserve_seats(${eventId}::uuid, array[${availableSeats[0]!.id}::uuid], ${session}, ${accessHash}, null, null) as result`
    const previous = first[0]!.result
    createdOrders.push(previous.order_id)
    await sql!`update public.orders set status = 'CANCELLED' where id = ${previous.order_id}::uuid`
    await sql!`delete from public.seat_allocations where order_id = ${previous.order_id}::uuid`

    const changed = await sql!<{ result: { order_id: string; expires_at: string } }[]>`select public.reserve_seats(${eventId}::uuid, array[${availableSeats[1]!.id}::uuid], ${session}, ${`next-${accessHash}`}, ${previous.order_id}::uuid, ${accessHash}) as result`
    createdOrders.push(changed[0]!.result.order_id)
    expect(changed[0]!.result.expires_at).toBe(previous.expires_at)
  })

  it('reports held seats and excludes expired holds from availability', async () => {
    const seatId = seatIds[4]!
    const rows = await sql!<ReservationRow[]>`select public.reserve_seats(${eventId}::uuid, array[${seatId}::uuid], 'availability-session', 'availability-access', null, null) as result`
    createdOrders.push(rows[0]!.result.order_id)
    type Availability = { unavailable: Array<{ id: string; status: string }> }
    const read = async () => (await sql!<{ result: Availability }[]>`select public.get_public_seat_availability(${eventId}::uuid) as result`)[0]!.result
    expect((await read()).unavailable).toContainEqual(
      expect.objectContaining({ id: seatId, status: 'HELD' }),
    )
    await sql!`update public.seat_allocations set hold_expires_at = now() - interval '1 second' where seat_id = ${seatId}::uuid`
    expect((await read()).unavailable.some((seat) => seat.id === seatId)).toBe(false)
  })

  it.skipIf(!apiUrl)('allows one of 20 concurrent HTTP reservations for one seat', async () => {
    const seatId = seatIds[5]!
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, async (_, index) => {
        const response = await fetch(`${apiUrl}/functions/v1/reserve-seats`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-session-token': `http-session-${index}` },
          body: JSON.stringify({ event_id: eventId, seat_ids: [seatId] }),
        })
        const body: unknown = await response.json()
        if (response.status === 201 && typeof body === 'object' && body !== null && 'orderId' in body && typeof body.orderId === 'string') {
          createdOrders.push(body.orderId)
        }
        return { status: response.status, body }
      }),
    )
    const responses = attempts.filter((result): result is PromiseFulfilledResult<{ status: number; body: unknown }> => result.status === 'fulfilled')
    expect(responses).toHaveLength(20)
    expect(responses.filter(({ value }) => value.status === 201)).toHaveLength(1)
    const conflicts = responses.filter(({ value }) => value.status === 409)
    expect(conflicts).toHaveLength(19)
    for (const { value } of conflicts) {
      expect(value.body).toMatchObject({ code: 'SEAT_UNAVAILABLE' })
    }
    const allocations = await sql!<{ order_id: string }[]>`select order_id from public.seat_allocations where seat_id = ${seatId}::uuid`
    expect(allocations).toHaveLength(1)
    expect(createdOrders).toContain(allocations[0]!.order_id)
  }, 60_000)
})
