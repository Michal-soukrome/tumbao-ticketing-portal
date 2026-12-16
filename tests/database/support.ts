import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { describe } from 'vitest'

// Direct SQL is test-only; it targets the Postgres inside the local Supabase stack
// (or scripts/embedded-test-db.mjs). Each test builds its own event and seats, so
// files can run in parallel without depending on the seeded venue.
export const connectionString = process.env.SUPABASE_LOCAL_DB_URL
export const describeDatabase = connectionString ? describe : describe.skip

export const sql = connectionString ? postgres(connectionString, { max: 40, onnotice: () => {} }) : (null as unknown as postgres.Sql)

// Loosely typed on purpose: these are ad-hoc JSON results from SQL functions under test.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>

export interface Fixture {
  eventId: string
  seatIds: string[]
  priceMinor: number
}

export async function makeEvent(seatCount = 4, priceMinor = 50_000): Promise<Fixture> {
  const eventId = randomUUID()
  const categoryId = randomUUID()
  await sql`insert into public.events (id, name, event_date, venue, sales_open_at)
            values (${eventId}, 'Test gala', now() + interval '90 days', 'Test hall', now() - interval '1 day')`
  await sql`insert into public.price_categories (id, event_id, name, price_minor, currency)
            values (${categoryId}, ${eventId}, 'STD', ${priceMinor}, 'CZK')`
  const seatIds: string[] = []
  for (let index = 0; index < seatCount; index++) {
    const id = randomUUID()
    seatIds.push(id)
    await sql`insert into public.seats (id, event_id, section, row_label, seat_number, price_category_id, pos_x, pos_y)
              values (${id}, ${eventId}, 'A', '1', ${String(index + 1)}, ${categoryId}, ${index * 10}, 0)`
  }
  seatIds.sort()
  return { eventId, seatIds, priceMinor }
}

export interface Order {
  orderId: string
  accessHash: string
  sessionHash: string
  total: number
}

export async function reserve(fixture: Fixture, seatIds: string[], opts: { email?: string | null } = {}): Promise<Order> {
  const accessHash = `access-${randomUUID()}`
  const sessionHash = `session-${randomUUID()}`
  const [row] = await sql<{ result: Json }[]>`
    select public.reserve_seats(${fixture.eventId}::uuid, ${seatIds}::uuid[], ${sessionHash}, ${accessHash}) as result`
  const orderId = row!.result.order_id as string
  const email = opts.email === undefined ? 'buyer@example.test' : opts.email
  if (email) {
    await sql`update public.orders set customer_name = 'Test Buyer', customer_email = ${email} where id = ${orderId}::uuid`
  }
  return { orderId, accessHash, sessionHash, total: Number(row!.result.total_minor) }
}

// Backdates an order so its hold has lapsed; allocations stay until a sweeper or reservation reclaims them.
export async function lapseHold(orderId: string) {
  await sql`update public.orders set created_at = now() - interval '1 hour', expires_at = now() - interval '1 minute' where id = ${orderId}::uuid`
  await sql`update public.seat_allocations set hold_expires_at = now() - interval '1 minute' where order_id = ${orderId}::uuid and status = 'HELD'`
}

export async function createAttempt(order: Order, provider = 'testpay'): Promise<Json> {
  const [row] = await sql<{ result: Json }[]>`
    select public.create_payment_attempt(${order.orderId}::uuid, ${order.accessHash}, ${provider}) as result`
  return row!.result
}

export interface FinalizeArgs {
  attemptId: string
  provider?: string
  providerRef?: string
  eventId?: string
  amount: number
  currency?: string
  hash?: string
}

export async function finalize(args: FinalizeArgs): Promise<Json> {
  const [row] = await sql<{ result: Json }[]>`
    select public.finalize_payment(
      ${args.attemptId}::uuid, ${args.provider ?? 'testpay'}, ${args.providerRef ?? `ref-${args.attemptId}`},
      ${args.eventId ?? `evt-${randomUUID()}`}, ${args.amount}::bigint, ${args.currency ?? 'CZK'},
      ${args.hash ?? 'hash-1'}) as result`
  return row!.result
}

export async function pay(order: Order, overrides: Partial<FinalizeArgs> = {}, provider = 'testpay') {
  const attempt = await createAttempt(order, provider)
  const result = await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, provider, ...overrides })
  return { attempt, result }
}

export async function allocations(seatIds: string[]) {
  return await sql<{ seat_id: string; order_id: string; status: string; hold_expires_at: string | null }[]>`
    select seat_id, order_id, status, hold_expires_at from public.seat_allocations
     where seat_id = any(${seatIds}::uuid[]) order by seat_id`
}

export async function ticketsOf(orderId: string) {
  return await sql<{ id: string; seat_id: string; ticket_code: string; qr_token: string; status: string }[]>`
    select id, seat_id, ticket_code, qr_token, status from public.tickets where order_id = ${orderId}::uuid order by seat_id`
}

export async function outboxOf(orderId: string) {
  return await sql<{ id: string; status: string; dedupe_key: string; recipient: string; payload: Json }[]>`
    select id, status, dedupe_key, recipient, payload from public.email_outbox where order_id = ${orderId}::uuid`
}

export async function orderRow(orderId: string) {
  const [row] = await sql<{ status: string; paid_at: string | null }[]>`select status, paid_at from public.orders where id = ${orderId}::uuid`
  return row!
}

export async function attemptRow(attemptId: string) {
  const [row] = await sql<{ status: string; failure_code: string | null; provider_ref: string | null }[]>`
    select status, failure_code, provider_ref from public.payment_attempts where id = ${attemptId}::uuid`
  return row!
}

export async function auditActions(entityId: string) {
  return (await sql<{ action: string }[]>`select action from public.admin_audit_log where entity_id = ${entityId} order by id`).map((row) => row.action)
}
