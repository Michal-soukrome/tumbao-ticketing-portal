import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { createAttempt, describeDatabase, makeEvent, orderRow, pay, reserve, sql, ticketsOf, outboxOf, type Json } from './support'

// Normalised so a Windows checkout (core.autocrlf) behaves like the committed LF files.
const read = (name: string) => readFileSync(`supabase/ops/${name}`, 'utf8').replace(/\r\n/g, '\n')
// Dry-run script as shipped; the test period starts far in the past so freshly made fixtures match.
const cleanupDryRun = read('cleanup-test-orders.sql').replace("timestamptz '2026-12-17 00:00:00+00'", "timestamptz '2020-01-01 00:00:00+00'")
const cleanupCommit = cleanupDryRun.replace(/rollback;\s*--[^\n]*/, 'commit;')

// The script manages its own transaction, so it needs one dedicated connection (and a rollback if it aborts).
async function runScript(text: string) {
  const connection = await sql.reserve()
  try { return await connection.unsafe(text) } finally { await connection.unsafe('rollback').catch(() => undefined); connection.release() }
}

async function count(table: string, where = sql``) {
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(table)} ${where}`
  return row!.n
}

describeDatabase('operations scripts (supabase/ops)', () => {

  it('the cleanup script ends with ROLLBACK as shipped and can be switched to COMMIT', () => {
    expect(read('cleanup-test-orders.sql')).toMatch(/\n\s*rollback;/)
    expect(cleanupCommit).toMatch(/\n\s*commit;/)
    expect(cleanupCommit).not.toMatch(/\n\s*rollback;/)
  })

  it('dry run changes nothing; commit removes only matching orders and leaves configuration intact', async () => {
    const fixture = await makeEvent(4)
    const testOrder = await reserve(fixture, fixture.seatIds.slice(0, 2), { email: 'qa+tumbaotest@example.com' })
    const realOrder = await reserve(fixture, fixture.seatIds.slice(2, 4), { email: 'customer@example.com' })
    await pay(testOrder)
    await pay(realOrder, { amount: realOrder.total - 1 }) // reconciliation: refund row, outbox untouched
    const before = {
      events: await count('public.events'), seats: await count('public.seats'),
      prices: await count('public.price_categories'), admins: await count('public.admin_users'),
    }
    expect(await ticketsOf(testOrder.orderId)).toHaveLength(2)
    expect(await outboxOf(testOrder.orderId)).toHaveLength(1)

    await runScript(cleanupDryRun)
    expect(await orderRow(testOrder.orderId)).toMatchObject({ status: 'PAID' })
    expect(await ticketsOf(testOrder.orderId)).toHaveLength(2)

    await runScript(cleanupCommit)
    const gone = async (table: string) => count(`public.${table}`, sql`where order_id = ${testOrder.orderId}::uuid`)
    for (const table of ['orders', 'tickets', 'seat_allocations', 'payment_attempts', 'refunds', 'email_outbox', 'order_seats']) {
      expect(await (table === 'orders' ? count('public.orders', sql`where id = ${testOrder.orderId}::uuid`) : gone(table)), table).toBe(0)
    }
    expect(await orderRow(realOrder.orderId)).toMatchObject({ status: 'PENDING' })
    expect(await count('public.seat_allocations', sql`where order_id = ${realOrder.orderId}::uuid`)).toBe(2)
    expect(await count('public.refunds', sql`where order_id = ${realOrder.orderId}::uuid`)).toBe(1)
    expect({
      events: await count('public.events'), seats: await count('public.seats'),
      prices: await count('public.price_categories'), admins: await count('public.admin_users'),
    }).toEqual(before)
    // The freed seats can be sold again.
    const again = await reserve(fixture, fixture.seatIds.slice(0, 2), { email: 'qa+tumbaotest@example.com' })
    expect(again.orderId).not.toBe(testOrder.orderId)
  })

  it('aborts, deleting nothing, when nothing matches, when a payment was made in live mode, or when the pattern is too broad', async () => {
    const none = cleanupCommit.replace('%+tumbaotest@%', '%+no-such-marker@%')
    await expect(runScript(none)).rejects.toThrow(/no order matches/)

    const fixture = await makeEvent(2)
    const order = await reserve(fixture, fixture.seatIds, { email: 'live+tumbaotest@example.com' })
    // Through the real contract, exactly as the Stripe adapter reports a live-mode payment.
    const attempt = await createAttempt(order)
    await sql`select public.finalize_payment(${attempt.payment_attempt_id}::uuid, 'testpay', 'live-ref', 'live-evt', ${order.total}::bigint, 'CZK', 'h',
              null, ${sql.json({ livemode: true, payment_intent: 'pi_live' })}::jsonb)`
    await expect(runScript(cleanupCommit.replace('%+tumbaotest@%', 'live+tumbaotest@%'))).rejects.toThrow(/LIVE mode/)
    expect(await orderRow(order.orderId)).toMatchObject({ status: 'PAID' })
    expect(await ticketsOf(order.orderId)).toHaveLength(2)

    // Pattern '%' would match every order in the database: the 100-order guard (or live guard) must stop it.
    for (let i = 0; i < 101; i++) {
      await sql`insert into public.orders (event_id, order_number, session_id_hash, access_token_hash, customer_email, currency, expires_at, status)
                values (${fixture.eventId}::uuid, ${`BULK-${Date.now()}-${i}`}, 's', 'a', 'bulk+tumbaotest@example.com', 'CZK', now() + interval '1 hour', 'CANCELLED')`
    }
    await expect(runScript(cleanupCommit.replace('%+tumbaotest@%', 'bulk+tumbaotest@%'))).rejects.toThrow(/too broad/)
    await sql`delete from public.orders where customer_email = 'bulk+tumbaotest@example.com'`
  })

  it('the read-only inspection script contains only SELECT statements and runs on a migrated database', async () => {
    const text = read('inspect-remote-readonly.sql')
    const all = text.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n').split(';').map((s) => s.trim()).filter(Boolean)
    // The script wraps itself in a read-only transaction; those two wrappers are the only allowed non-SELECTs.
    expect(all[0]).toMatch(/^begin transaction read only$/i)
    expect(all.at(-1)).toMatch(/^rollback$/i)
    const statements = all.slice(1, -1)
    expect(statements.length).toBeGreaterThan(15)
    for (const statement of statements) expect(statement, statement).toMatch(/^select\b/i)
    const failures: string[] = []
    for (const statement of statements) {
      try { await sql.begin('read only', (tx) => tx.unsafe(statement)) } catch (error) { failures.push((error as Error).message) }
    }
    // Only objects that exist on a hosted Supabase project and not on this plain server may be missing.
    expect(failures.filter((m) => !/supabase_migrations|cron/.test(m)), failures.join(' | ')).toEqual([])
    const fingerprint = read('schema-fingerprint.sql')
    const rows = await sql.begin('read only', (tx) => tx.unsafe(fingerprint)) as unknown as Json[]
    expect(rows.length).toBeGreaterThan(200)
  })

  // Split on a semicolon that ends a line (string literals may contain ';').
  const statementsOf = (text: string) => text.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n').split(/;[ \t]*(?:\n|$)/).map((s) => s.trim()).filter(Boolean)

  it('backup-counts.sql is SELECT-only, produces name|count|hash lines and leaks no personal data', async () => {
    const statements = statementsOf(read('backup-counts.sql'))
    expect(statements.length).toBe(14)
    const lines: string[] = []
    for (const statement of statements) {
      expect(statement).toMatch(/^select\b/i)
      try {
        const rows = await sql.begin('read only', (tx) => tx.unsafe(statement)) as unknown as Array<Record<string, string>>
        lines.push(String(Object.values(rows[0] ?? {})[0]))
      } catch (error) {
        // Only the hosted-only history table may be missing on a plain server.
        expect((error as Error).message).toMatch(/supabase_migrations/)
      }
    }
    expect(lines.length).toBeGreaterThanOrEqual(13)
    for (const line of lines) expect(line).toMatch(/^[a-z_]+\|\d+\|([0-9a-f]{32})?$/)
    expect(read('backup-counts.sql')).not.toMatch(/customer_email|customer_name|customer_phone|\bemail\b\s*,/i)
  })

  it('inspect-legacy-paid-orders.sql is a read-only SELECT script that never selects ticket credentials', async () => {
    const text = read('inspect-legacy-paid-orders.sql')
    const all = statementsOf(text)
    expect(all[0]).toMatch(/^begin transaction read only$/i)
    expect(all.at(-1)).toMatch(/^rollback$/i)
    const statements = all.slice(1, -1)
    expect(statements.length).toBe(4)
    for (const statement of statements) {
      expect(statement).toMatch(/^select\b/i)
      expect(statement).not.toMatch(/qr_token|ticket_code|_hash/i)
      await sql.begin('read only', (tx) => tx.unsafe(statement))
    }
  })

  it('restore-prelude.sql is idempotent', async () => {
    // Runs in a rolled-back transaction twice; roles already exist on this server, schema/extension too.
    const text = read('restore-prelude.sql')
    for (let i = 0; i < 2; i += 1) await sql.begin(async (tx) => { await tx.unsafe(text); throw Object.assign(new Error('rollback'), { rollback: true }) }).catch((e) => { if (e.message !== 'rollback') throw e })
  })
})

// ---- cleanup-legacy-demo-orders.sql -------------------------------------------------------------------
const LEGACY_NUMBERS = ['TUM-2026-00006', 'TUM-2026-00010', 'TUM-2026-00016', 'TUM-2026-00018', 'TUM-2026-00025', 'TUM-2026-00026', 'TUM-2026-00027', 'TUM-2026-00028']
const legacyShipped = read('cleanup-legacy-demo-orders.sql')
let legacyRun = 0

// Builds eight legacy-style demo orders (28 seats, 12 checked in, SOLD allocations, no payment records) on a fresh event
// and returns the script text adapted to their (unique) order numbers.
async function legacyFixture() {
  legacyRun += 1
  const fixture = await makeEvent(34)
  const sizes = [4, 4, 4, 4, 3, 3, 3, 3]
  const numbers: string[] = []
  const orderIds: string[] = []
  let cursor = 0
  let ticketNo = 0
  for (const [index, size] of sizes.entries()) {
    const order = await reserve(fixture, fixture.seatIds.slice(cursor, cursor + size), { email: 'legacy-demo@example.test' })
    const number = `LEGT-${legacyRun}-${index + 1}-${Date.now()}`
    numbers.push(number); orderIds.push(order.orderId)
    await sql`update public.orders set order_number = ${number}, status = 'PAID', paid_at = now() where id = ${order.orderId}::uuid`
    await sql`update public.seat_allocations set status = 'SOLD', hold_expires_at = null where order_id = ${order.orderId}::uuid`
    for (const seatId of fixture.seatIds.slice(cursor, cursor + size)) {
      ticketNo += 1
      const checkedIn = ticketNo <= 12
      await sql`insert into public.tickets (order_id, seat_id, ticket_code, qr_token, status, checked_in_at)
                values (${order.orderId}::uuid, ${seatId}::uuid, ${`TMB-${String(legacyRun).padStart(2, '0')}${String(ticketNo).padStart(6, 'A')}`}, ${`tumbao_ticket_${legacyRun}_${ticketNo}_${Date.now()}`},
                        ${checkedIn ? 'CHECKED_IN' : 'VALID'}, ${checkedIn ? sql`now()` : null})`
    }
    cursor += size
  }
  // Unrelated records that must survive: a real paid order and a live hold on other seats of the same event.
  const keeper = await reserve(fixture, fixture.seatIds.slice(28, 30), { email: 'customer@example.test' })
  await pay(keeper)
  const hold = await reserve(fixture, fixture.seatIds.slice(30, 32), { email: 'holder@example.test' })
  let text = legacyShipped
  LEGACY_NUMBERS.forEach((original, index) => { text = text.replaceAll(`'${original}'`, `'${numbers[index]}'`) })
  return { fixture, numbers, orderIds, keeper, hold, dryRun: text, commit: text.replace(/rollback;\s*--[^\n]*\s*$/, 'commit;') }
}

const stateOf = async (orderIds: string[]) => ({
  orders: await count('public.orders', sql`where id = any(${orderIds}::uuid[])`),
  tickets: await count('public.tickets', sql`where order_id = any(${orderIds}::uuid[])`),
  allocations: await count('public.seat_allocations', sql`where order_id = any(${orderIds}::uuid[])`),
})

describeDatabase('legacy demo order cleanup script', () => {
  it('is a dry run as shipped, names exactly the eight confirmed orders and never touches sequences or configuration tables', () => {
    expect(legacyShipped).toMatch(/\n\s*rollback;/)
    expect(legacyShipped).not.toMatch(/\n\s*commit;/)
    const listed = [...legacyShipped.matchAll(/'(TUM-\d{4}-\d{5})'/g)].map((m) => m[1])
    expect(listed).toEqual(LEGACY_NUMBERS)
    const code = legacyShipped.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n')
    expect(code.replaceAll('on commit drop', '')).not.toMatch(/setval|alter\s+sequence|truncate|drop\s+|nextval/i)
    const deleted = [...code.matchAll(/delete\s+from\s+public\.(\w+)/gi)].map((m) => m[1])
    expect(deleted).toEqual(['refund_tickets', 'refunds', 'payment_events', 'email_outbox', 'tickets', 'orders'])
  })

  it('dry run reports and changes nothing', async () => {
    const f = await legacyFixture()
    const before = await stateOf(f.orderIds)
    expect(before).toEqual({ orders: 8, tickets: 28, allocations: 28 })
    await runScript(f.dryRun)
    expect(await stateOf(f.orderIds)).toEqual(before)
  })

  it('commit removes exactly the eight orders, frees 28 seats, keeps everything else and does not reset the order sequence', async () => {
    const f = await legacyFixture()
    const seqBefore = (await sql<{ s: string }[]>`select last_value::text || ':' || is_called::text as s from public.order_seq`)[0]!.s
    const totals = {
      events: await count('public.events'), seats: await count('public.seats'), prices: await count('public.price_categories'), admins: await count('public.admin_users'),
      orders: await count('public.orders'), tickets: await count('public.tickets'),
    }
    const audit = await count('public.admin_audit_log')

    await runScript(f.commit)

    expect(await stateOf(f.orderIds)).toEqual({ orders: 0, tickets: 0, allocations: 0 })
    expect(await count('public.order_seats', sql`where order_id = any(${f.orderIds}::uuid[])`)).toBe(0)
    expect(await count('public.orders', sql`where order_number = any(${f.numbers})`)).toBe(0)
    expect({
      events: await count('public.events'), seats: await count('public.seats'), prices: await count('public.price_categories'), admins: await count('public.admin_users'),
      orders: await count('public.orders') + 8, tickets: await count('public.tickets') + 28,
    }).toEqual(totals)
    expect(await count('public.admin_audit_log')).toBe(audit)
    expect((await sql<{ s: string }[]>`select last_value::text || ':' || is_called::text as s from public.order_seq`)[0]!.s).toBe(seqBefore)

    // Unrelated records survive: the paid order with its tickets, and the live hold.
    expect(await orderRow(f.keeper.orderId)).toMatchObject({ status: 'PAID' })
    expect(await ticketsOf(f.keeper.orderId)).toHaveLength(2)
    expect(await count('public.seat_allocations', sql`where order_id = ${f.hold.orderId}::uuid and status = 'HELD'`)).toBe(2)

    // Inventory: the 28 freed seats are AVAILABLE and can be sold again; the next order still gets a new number.
    expect(await count('public.seat_allocations', sql`where seat_id = any(${f.fixture.seatIds.slice(0, 28)}::uuid[])`)).toBe(0)
    const again = await reserve(f.fixture, f.fixture.seatIds.slice(0, 4)) // the reservation API caps seats per order
    expect(await count('public.seat_allocations', sql`where order_id = ${again.orderId}::uuid and status = 'HELD'`)).toBe(4)
  })

  it('aborts without deleting anything when the expectations do not hold', async () => {
    const cases: Array<[string, RegExp, (f: Awaited<ReturnType<typeof legacyFixture>>) => Promise<unknown>]> = [
      ['a payment attempt exists', /provider was involved/, (f) => sql`insert into public.payment_attempts (order_id, provider, amount_minor, currency) values (${f.orderIds[0]!}::uuid, 'testpay', 1, 'CZK')`],
      ['a refund record exists', /refund record/, (f) => sql`insert into public.refunds (order_id, provider, amount_minor, currency) values (${f.orderIds[1]!}::uuid, 'testpay', 1, 'CZK')`],
      ['an order is not PAID', /not PAID/, (f) => sql`update public.orders set status = 'CANCELLED', cancelled_at = now() where id = ${f.orderIds[2]!}::uuid`],
      ['a checked-in ticket differs', /checked-in tickets/, (f) => sql`update public.tickets set status = 'VALID', checked_in_at = null where id = (select id from public.tickets where order_id = ${f.orderIds[0]!}::uuid and status = 'CHECKED_IN' limit 1)`],
      ['an extra ticket exists', /tickets, expected 28/, async (f) => { await sql`update public.tickets set voided_at = null where order_id = ${f.orderIds[0]!}::uuid`; await sql`delete from public.tickets where id = (select id from public.tickets where order_id = ${f.orderIds[7]!}::uuid and status = 'VALID' limit 1)` }],
      ['an allocation is only HELD', /SOLD allocations/, (f) => sql`update public.seat_allocations set status = 'HELD', hold_expires_at = now() + interval '5 minutes' where order_id = ${f.orderIds[3]!}::uuid and seat_id = (select seat_id from public.seat_allocations where order_id = ${f.orderIds[3]!}::uuid limit 1)`],
    ]
    for (const [label, message, mutate] of cases) {
      const f = await legacyFixture()
      await mutate(f)
      const before = await stateOf(f.orderIds)
      await expect(runScript(f.commit), label).rejects.toThrow(message)
      expect(await stateOf(f.orderIds), label).toEqual(before)
    }
    // A missing order number (typo) is caught too.
    const f = await legacyFixture()
    await expect(runScript(f.commit.replace(f.numbers[0]!, 'TUM-2026-99999'))).rejects.toThrow(/found 7 orders/)
    expect((await stateOf(f.orderIds)).orders).toBe(8)
  })
})
describe('expected fingerprints', () => {
  it('the baseline is a strict subset of the final schema except for the objects the payment migrations replace', () => {
    const lines = (name: string) => new Set(read(`expected/${name}`).split('\n').filter(Boolean))
    const base = lines('fingerprint-baseline-before-payments.txt')
    const full = lines('fingerprint-after-all-migrations.txt')
    const changed = [...base].filter((line) => !full.has(line))
    // Every difference must be one the payment migrations make on purpose.
    for (const line of changed) expect(line, line).toMatch(/^(function public\.|constraint payment_attempts payment_attempts_provider_check|enum outbox_status|execute public\.|index idx_outbox|column email_outbox)/)
  })
})

// Single teardown: several describe blocks share the connection.
afterAll(async () => { if (sql) await sql.end() })
