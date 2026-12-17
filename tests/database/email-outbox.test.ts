import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderConfirmationEmail } from '../../supabase/functions/_shared/confirmation-email'
import {
  idempotencyKey, processOutboxBatch,
  type ClaimedJob, type ConfirmationSource, type OutboxStore, type OutboxWorkerDeps,
} from '../../supabase/functions/_shared/outbox-worker'
import { sendWithResend, type OutboundEmail, type SendResult } from '../../supabase/functions/_shared/resend'
import { createAttempt, describeDatabase, finalize, makeEvent, outboxOf, pay, reserve, sql, type Json } from './support'

// A real Postgres-backed OutboxStore: exactly the SQL functions the Edge Function calls.
function dbStore(overrides: Partial<OutboxStore> = {}): OutboxStore {
  return {
    async claim(limit, lease, max) {
      const [row] = await sql<{ r: Json[] }[]>`select public.claim_email_outbox(${limit}, ${lease}, ${max}) as r`
      return row!.r.map((job): ClaimedJob => ({
        id: job.id, kind: job.kind, orderId: job.order_id, recipient: job.recipient, attempts: job.attempts,
        claimToken: job.claim_token, sendGeneration: job.send_generation, recovered: job.recovered,
      }))
    },
    async complete(id, token, messageId) {
      return (await sql<{ r: boolean }[]>`select public.complete_email_outbox(${id}::uuid, ${token}::uuid, ${messageId}) as r`)[0]!.r
    },
    async fail(id, token, error, retryable, definitive, max) {
      return (await sql<{ r: string }[]>`select public.fail_email_outbox(${id}::uuid, ${token}::uuid, ${error}, ${retryable}, ${definitive}, ${max}) as r`)[0]!.r
    },
    async cancel(id, token, reason) {
      return (await sql<{ r: boolean }[]>`select public.cancel_email_outbox(${id}::uuid, ${token}::uuid, ${reason}) as r`)[0]!.r
    },
    async loadConfirmation(orderId): Promise<ConfirmationSource | null> {
      const [order] = await sql<Json[]>`
        select o.status, o.order_number, o.customer_name, o.total_minor::int as total_minor, o.currency,
               e.name, e.event_date, e.timezone, e.venue
          from public.orders o join public.events e on e.id = o.event_id where o.id = ${orderId}::uuid`
      if (!order) return null
      const tickets = await sql<Json[]>`
        select t.status, t.ticket_code, t.qr_token, s.section, s.row_label, s.seat_number
          from public.tickets t join public.seats s on s.id = t.seat_id where t.order_id = ${orderId}::uuid order by s.seat_number`
      return {
        orderStatus: order.status, orderNumber: order.order_number, customerName: order.customer_name,
        totalMinor: order.total_minor, currency: order.currency,
        event: { name: order.name, eventDate: new Date(order.event_date).toISOString(), timezone: order.timezone, venue: order.venue },
        tickets: tickets.map((t) => ({ status: t.status, ticketCode: t.ticket_code, qrToken: t.qr_token,
          seat: { section: t.section, rowLabel: t.row_label, seatNumber: t.seat_number } })),
      }
    },
    ...overrides,
  }
}

// Fake mail provider with Resend's key-based de-duplication: a repeated key never
// produces a second delivery.
class FakeMailbox {
  calls: Array<{ key: string; email: OutboundEmail }> = []
  delivered = new Map<string, OutboundEmail>()
  script: Array<'ok' | 'unknown' | 'rate-limited' | 'invalid' | 'deliver-then-timeout'> = []
  send = async (email: OutboundEmail, key: string): Promise<SendResult> => {
    this.calls.push({ key, email })
    const step = this.script.shift() ?? 'ok'
    if (step === 'unknown') return { status: 'unknown', detail: 'TIMEOUT' }
    if (step === 'rate-limited') return { status: 'rejected', retryable: true, detail: 'HTTP_429' }
    if (step === 'invalid') return { status: 'rejected', retryable: false, detail: 'HTTP_422' }
    if (!this.delivered.has(key)) this.delivered.set(key, email)
    if (step === 'deliver-then-timeout') return { status: 'unknown', detail: 'TIMEOUT' }
    return { status: 'sent', messageId: `msg-${key}` }
  }
}

const deps = (mailbox: FakeMailbox, store: OutboxStore, extra: Partial<OutboxWorkerDeps> = {}): OutboxWorkerDeps => ({
  store, send: mailbox.send, from: 'Tumbao <tickets@example.test>',
  renderQrPng: async (token) => Buffer.from(`png:${token}`).toString('base64'),
  renderEmail: renderConfirmationEmail,
  ...extra,
})

const job = async (orderId: string) => (await sql<Json[]>`select * from public.email_outbox where order_id = ${orderId}::uuid`)[0]!
const makeDue = (id: string) => sql`update public.email_outbox set next_attempt_at = now() - interval '1 second' where id = ${id}::uuid`

async function paidOrder() {
  const fixture = await makeEvent(2)
  const order = await reserve(fixture, fixture.seatIds)
  await pay(order)
  return order
}

describeDatabase('email outbox worker', () => {
  beforeAll(async () => {
    // Start from an empty queue: claiming is global, other suites leave PENDING jobs behind.
    await sql`update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null where status in ('PENDING', 'FAILED', 'PROCESSING')`
  })
  afterAll(async () => { await sql?.end() })

  it('delivers the confirmation with one inline QR per ticket and marks the job SENT', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    const summary = await processOutboxBatch(deps(mailbox, dbStore()))
    expect(summary).toMatchObject({ claimed: 1, sent: 1, retry: 0, dead: 0 })

    expect(mailbox.calls).toHaveLength(1)
    const { email, key } = mailbox.calls[0]!
    expect(email.to).toBe('buyer@example.test')
    expect(email.attachments).toHaveLength(2)
    expect(email.html).toContain('cid:ticket-qr-2')
    const row = await job(order.orderId)
    expect(row).toMatchObject({ status: 'SENT', attempts: 1, claim_token: null, lease_expires_at: null, last_error: null, provider_message_id: `msg-${key}` })
    expect(row.sent_at).toBeTruthy()
    expect(key).toBe(`outbox-${row.id}-0`)

    // A finished job is never picked up again.
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 0 })
  })

  it('retries unknown outcomes with backoff and the SAME idempotency key', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    mailbox.script = ['unknown', 'unknown']
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, retry: 1 })
    let row = await job(order.orderId)
    expect(row).toMatchObject({ status: 'FAILED', attempts: 1, last_error: 'TIMEOUT', send_generation: 0 })
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 20_000)

    // Not due yet: nothing is claimed.
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 0 })

    await makeDue(row.id)
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, retry: 1 })
    row = await job(order.orderId)
    expect(row).toMatchObject({ status: 'FAILED', attempts: 2 })
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 50_000) // backoff doubled

    await makeDue(row.id)
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, sent: 1 })
    expect(await job(order.orderId)).toMatchObject({ status: 'SENT', attempts: 3 })
    expect(new Set(mailbox.calls.map((c) => c.key)).size).toBe(1)
    expect(mailbox.delivered.size).toBe(1)
  })

  it('uses a fresh idempotency key only after a definitive rejection', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    mailbox.script = ['rate-limited']
    await processOutboxBatch(deps(mailbox, dbStore()))
    const row = await job(order.orderId)
    expect(row).toMatchObject({ status: 'FAILED', send_generation: 1, last_error: 'HTTP_429' })
    await makeDue(row.id)
    await processOutboxBatch(deps(mailbox, dbStore()))
    expect(mailbox.calls.map((c) => c.key)).toEqual([`outbox-${row.id}-0`, `outbox-${row.id}-1`])
    expect(await job(order.orderId)).toMatchObject({ status: 'SENT' })
  })

  it('parks permanently rejected jobs as DEAD without retrying', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    mailbox.script = ['invalid']
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, dead: 1 })
    expect(await job(order.orderId)).toMatchObject({ status: 'DEAD', attempts: 1, last_error: 'HTTP_422' })
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 0 })
  })

  it('stops retrying after the maximum number of attempts', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    mailbox.script = ['unknown', 'unknown', 'unknown', 'unknown']
    for (let attempt = 1; attempt <= 3; attempt++) {
      const summary = await processOutboxBatch(deps(mailbox, dbStore(), { maxAttempts: 3 }))
      expect(summary.claimed).toBe(1)
      const row = await job(order.orderId)
      expect(row.status).toBe(attempt < 3 ? 'FAILED' : 'DEAD')
      if (attempt < 3) await makeDue(row.id)
    }
    expect(await job(order.orderId)).toMatchObject({ status: 'DEAD', attempts: 3 })
    expect(mailbox.calls).toHaveLength(3)
    expect(await processOutboxBatch(deps(mailbox, dbStore(), { maxAttempts: 3 }))).toMatchObject({ claimed: 0 })
  })

  it('does not send twice when the provider accepted the mail but the worker never learned it', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    mailbox.script = ['deliver-then-timeout']
    await processOutboxBatch(deps(mailbox, dbStore())) // delivered, but recorded as unknown
    const row = await job(order.orderId)
    expect(row.status).toBe('FAILED')
    await makeDue(row.id)
    await processOutboxBatch(deps(mailbox, dbStore())) // retried with the same key
    expect(await job(order.orderId)).toMatchObject({ status: 'SENT' })
    expect(mailbox.calls).toHaveLength(2)
    expect(mailbox.delivered.size).toBe(1) // the provider de-duplicated the second request
  })

  it('recovers a job whose worker died mid-flight and fences the dead worker', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    // Worker 1 delivers the e-mail, then the database becomes unreachable: neither the
    // success nor the failure can be recorded, so the job stays PROCESSING under its token.
    const down = async () => { throw new Error('connection lost') }
    const first = await processOutboxBatch(deps(mailbox, dbStore({ complete: down, fail: down })))
    expect(first).toMatchObject({ claimed: 1, sent: 0 })
    const stuck = await job(order.orderId)
    expect(stuck).toMatchObject({ status: 'PROCESSING', attempts: 1 })
    const staleToken = stuck.claim_token as string

    // While the lease is valid nobody else may take it.
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 0 })

    // After the lease expires worker 2 recovers it and resends with the SAME key.
    await sql`update public.email_outbox set lease_expires_at = now() - interval '1 second' where id = ${stuck.id}::uuid`
    const recovered = await processOutboxBatch(deps(mailbox, dbStore()))
    expect(recovered).toMatchObject({ claimed: 1, sent: 1 })
    expect(await job(order.orderId)).toMatchObject({ status: 'SENT', attempts: 2 })
    expect(mailbox.calls).toHaveLength(2)
    expect(new Set(mailbox.calls.map((c) => c.key)).size).toBe(1)
    expect(mailbox.delivered.size).toBe(1)

    // Worker 1 waking up late cannot overwrite the result.
    const [lost] = await sql<{ ok: boolean }[]>`select public.complete_email_outbox(${stuck.id}::uuid, ${staleToken}::uuid, 'late') as ok`
    expect(lost!.ok).toBe(false)
    const [lostFail] = await sql<{ status: string }[]>`select public.fail_email_outbox(${stuck.id}::uuid, ${staleToken}::uuid, 'late', true, false, 8) as status`
    expect(lostFail!.status).toBe('CLAIM_LOST')
    expect(await job(order.orderId)).toMatchObject({ status: 'SENT' })
  })

  it('parks a stuck job on its final attempt instead of risking a second send', async () => {
    const order = await paidOrder()
    const [row] = await sql<Json[]>`select id from public.email_outbox where order_id = ${order.orderId}::uuid`
    await sql`update public.email_outbox set status = 'PROCESSING', attempts = 8, claim_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second' where id = ${row!.id}::uuid`
    const mailbox = new FakeMailbox()
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 0 })
    expect(await job(order.orderId)).toMatchObject({ status: 'DEAD', last_error: 'LEASE_EXPIRED_ON_FINAL_ATTEMPT' })
    expect(mailbox.calls).toHaveLength(0)
  })

  it('cancels instead of sending when the tickets were voided before delivery', async () => {
    const order = await paidOrder()
    await sql`update public.tickets set status = 'VOID', voided_at = now() where order_id = ${order.orderId}::uuid`
    const mailbox = new FakeMailbox()
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, cancelled: 1, sent: 0 })
    expect(await job(order.orderId)).toMatchObject({ status: 'CANCELLED', last_error: 'ORDER_NOT_DELIVERABLE' })
    expect(mailbox.calls).toHaveLength(0)
  })

  it('only mails tickets that are still valid', async () => {
    const order = await paidOrder()
    const [voided] = await sql<Json[]>`select id, ticket_code from public.tickets where order_id = ${order.orderId}::uuid order by seat_id limit 1`
    await sql`update public.tickets set status = 'VOID', voided_at = now() where id = ${voided!.id}::uuid`
    const mailbox = new FakeMailbox()
    await processOutboxBatch(deps(mailbox, dbStore()))
    expect(mailbox.calls[0]!.email.attachments).toHaveLength(1)
    expect(mailbox.calls[0]!.email.text).not.toContain(voided!.ticket_code)
  })

  it('parks jobs it cannot render or does not understand, without sending', async () => {
    const order = await paidOrder()
    const mailbox = new FakeMailbox()
    const summary = await processOutboxBatch(deps(mailbox, dbStore(), { renderQrPng: async () => { throw new Error('boom') } }))
    expect(summary).toMatchObject({ claimed: 1, dead: 1 })
    expect(await job(order.orderId)).toMatchObject({ status: 'DEAD', last_error: 'RENDER_FAILED' })

    await sql`insert into public.email_outbox (kind, dedupe_key, recipient, payload) values ('mystery', 'mystery-1', 'x@example.test', '{}'::jsonb)`
    expect(await processOutboxBatch(deps(mailbox, dbStore()))).toMatchObject({ claimed: 1, dead: 1 })
    expect(mailbox.calls).toHaveLength(0)
  })

  it('never hands one job to two concurrent workers', async () => {
    const fixture = await makeEvent(12)
    for (const seat of fixture.seatIds) await pay(await reserve(fixture, [seat]))
    const mailbox = new FakeMailbox()
    const summaries = await Promise.all(Array.from({ length: 6 }, () =>
      processOutboxBatch(deps(mailbox, dbStore(), { batchSize: 5 }))))
    expect(summaries.reduce((n, s) => n + s.claimed, 0)).toBe(12)
    expect(summaries.reduce((n, s) => n + s.sent, 0)).toBe(12)
    expect(mailbox.calls).toHaveLength(12)
    expect(mailbox.delivered.size).toBe(12)
    expect(new Set(mailbox.calls.map((c) => c.key)).size).toBe(12)
  })

  it('claims disjoint sets under concurrent claim calls', async () => {
    const fixture = await makeEvent(10)
    for (const seat of fixture.seatIds) await pay(await reserve(fixture, [seat]))
    const claims = await Promise.all(Array.from({ length: 8 }, () => dbStore().claim(3, 300, 8)))
    const ids = claims.flat().map((c) => c.id)
    expect(ids.length).toBe(10)
    expect(new Set(ids).size).toBe(10)
    // Release them so later tests start clean.
    await sql`update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null where status = 'PROCESSING'`
  })

  it('reports dead, overdue and stuck jobs for alerting', async () => {
    await sql`update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null where status in ('PENDING', 'FAILED', 'PROCESSING', 'DEAD')`
    await sql`insert into public.email_outbox (kind, dedupe_key, recipient, payload, status) values ('x', 'h-dead', 'a@example.test', '{}', 'DEAD')`
    await sql`insert into public.email_outbox (kind, dedupe_key, recipient, payload, status, next_attempt_at) values ('x', 'h-overdue', 'a@example.test', '{}', 'PENDING', now() - interval '20 minutes')`
    await sql`insert into public.email_outbox (kind, dedupe_key, recipient, payload, status, claim_token, lease_expires_at) values ('x', 'h-stuck', 'a@example.test', '{}', 'PROCESSING', gen_random_uuid(), now() - interval '1 minute')`
    const [health] = await sql<{ h: Json }[]>`select public.email_outbox_health() as h`
    expect(health!.h).toMatchObject({ dead: 1, overdue: 1, stuck_processing: 1 })
    await sql`update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null where dedupe_key like 'h-%'`
  })

  it('keys are stable per job and generation', () => {
    expect(idempotencyKey({ id: 'abc', sendGeneration: 2 })).toBe('outbox-abc-2')
  })

  // ---------------------------------------------------------------------------------------------
  // G6 simulation T13 (e-mail provider failure, retry, recovery). FAKE Resend HTTP API, REAL
  // sendWithResend() status classification, REAL worker, REAL Postgres functions. This is NOT
  // evidence about the real Resend service or the hosted project (see docs/STAGING_RUNBOOK.md).
  // ---------------------------------------------------------------------------------------------
  describe('G6 simulation T13: provider failure, retry and recovery', () => {
    // Behaves like the parts of Resend we rely on: 401 for a bad key, 5xx during an outage,
    // and an Idempotency-Key that never produces a second delivery.
    class FakeResendApi {
      validKey = 're_valid'
      outage = false
      requests: Array<{ key: string; status: number }> = []
      delivered = new Map<string, { to: string[]; html: string; text: string; attachments: Array<{ content_id?: string }> }>()
      fetch = (async (_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>
        const key = headers['Idempotency-Key']!
        const reply = (status: number, body: unknown = {}) => { this.requests.push({ key, status }); return new Response(JSON.stringify(body), { status }) }
        if (headers.Authorization !== `Bearer ${this.validKey}`) return reply(401, { name: 'validation_error', message: 'API key is invalid' })
        if (this.outage) return reply(503)
        if (!this.delivered.has(key)) this.delivered.set(key, JSON.parse(init.body as string))
        return reply(200, { id: `re_${key}` })
      }) as unknown as typeof fetch
    }

    const via = (api: FakeResendApi, apiKey: () => string) =>
      (email: OutboundEmail, key: string) => sendWithResend(email, key, { apiKey: apiKey(), fetchImpl: api.fetch, timeoutMs: 1_000 })
    const workerDeps = (send: OutboxWorkerDeps['send'], extra: Partial<OutboxWorkerDeps> = {}) =>
      ({ ...deps(new FakeMailbox(), dbStore()), send, ...extra })
    // Only this order's job may be claimed: the claim is global and other tests leave queued jobs.
    const isolate = (orderId: string) => sql`
      update public.email_outbox set status = 'CANCELLED', claim_token = null, lease_expires_at = null
       where status in ('PENDING', 'FAILED', 'PROCESSING', 'DEAD') and order_id <> ${orderId}::uuid`
    const ticketRows = async (orderId: string) => (await sql<Json[]>`
      select id, seat_id, ticket_code, qr_token, status from public.tickets where order_id = ${orderId}::uuid order by seat_id`).map((row) => ({ ...row }))
    const health = async () => (await sql<{ h: Json }[]>`select public.email_outbox_health() as h`)[0]!.h

    async function paidWithTickets() {
      const fixture = await makeEvent(2)
      const order = await reserve(fixture, fixture.seatIds)
      const attempt = await createAttempt(order)
      expect(await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total })).toMatchObject({ outcome: 'FINALIZED', tickets: 2, email_queued: true })
      await isolate(order.orderId)
      return { fixture, order, attempt, issued: await ticketRows(order.orderId) }
    }

    it('wrong API key (401) then a provider outage (5xx) then recovery: one mail, original tickets, no duplicate jobs or tickets', async () => {
      const { order, attempt, issued } = await paidWithTickets()
      const api = new FakeResendApi()
      let key = 're_WRONG'
      const send = via(api, () => key)
      const [queued] = await outboxOf(order.orderId)
      expect(queued).toMatchObject({ status: 'PENDING', dedupe_key: `order-confirmation:${order.orderId}` })

      // 1. Three runs with the wrong key: certainly not sent, retried later under a fresh key each time.
      for (let run = 1; run <= 3; run++) {
        expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 0, retry: 1, dead: 0 })
        expect(await job(order.orderId)).toMatchObject({ status: 'FAILED', attempts: run, send_generation: run, last_error: 'HTTP_401' })
        expect(new Date((await job(order.orderId)).next_attempt_at).getTime()).toBeGreaterThan(Date.now()) // backed off, not busy-looping
        expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 0 }) // not due yet
        await makeDue(queued!.id)
      }
      expect(api.delivered.size).toBe(0)

      // 2. While mail is failing, Stripe/the provider redelivers the payment notification: nothing is duplicated.
      expect(await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, providerRef: `ref-${attempt.payment_attempt_id}` }))
        .toMatchObject({ outcome: 'ALREADY_FINALIZED', tickets: 2 })
      expect(await outboxOf(order.orderId)).toHaveLength(1)
      expect(await ticketRows(order.orderId)).toEqual(issued)

      // 3. The key is fixed but the provider is down: unknown outcome, the SAME idempotency key is kept.
      key = api.validKey
      api.outage = true
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 0, retry: 1 })
      expect(await job(order.orderId)).toMatchObject({ status: 'FAILED', attempts: 4, send_generation: 3, last_error: 'HTTP_503' })
      await makeDue(queued!.id)
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 0, retry: 1 })
      expect(await job(order.orderId)).toMatchObject({ status: 'FAILED', attempts: 5, send_generation: 3 })
      const keysDuringOutage = api.requests.filter((r) => r.status === 503).map((r) => r.key)
      expect(keysDuringOutage).toEqual([`outbox-${queued!.id}-3`, `outbox-${queued!.id}-3`])
      expect(await health()).toMatchObject({ dead: 0, stuck_processing: 0 })

      // 4. Provider back: delivered exactly once, with the originally issued credentials.
      api.outage = false
      await makeDue(queued!.id)
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 1, dead: 0 })
      expect(await job(order.orderId)).toMatchObject({ status: 'SENT', attempts: 6, last_error: null, provider_message_id: `re_outbox-${queued!.id}-3` })
      expect(api.delivered.size).toBe(1)
      const mail = [...api.delivered.values()][0]!
      expect(mail.to).toEqual(['buyer@example.test'])
      expect(mail.attachments).toHaveLength(2)
      for (const ticket of issued) {
        expect(mail.text).toContain(ticket.ticket_code)
        expect(mail.html).toContain(ticket.ticket_code)
      }
      expect(await ticketRows(order.orderId)).toEqual(issued) // no ticket was reissued or changed
      expect(await outboxOf(order.orderId)).toHaveLength(1) // no second job
      expect(await sql`select 1 from public.tickets where order_id = ${order.orderId}::uuid`).toHaveLength(2)
      expect(await sql`select 1 from public.refunds where order_id = ${order.orderId}::uuid`).toHaveLength(0)

      // 5. A finished job is final: later runs and later payment notifications send nothing more.
      await finalize({ attemptId: attempt.payment_attempt_id, amount: order.total, providerRef: `ref-${attempt.payment_attempt_id}` })
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 0 })
      expect(api.delivered.size).toBe(1)
      expect(await health()).toMatchObject({ dead: 0, overdue: 0, stuck_processing: 0 })
    })

    it('an outage longer than the retry budget parks the job DEAD (visible in health), keeps the tickets, and a manual requeue sends exactly one mail', async () => {
      const { order, issued } = await paidWithTickets()
      const api = new FakeResendApi()
      let key = 're_WRONG'
      const send = via(api, () => key)
      const [queued] = await outboxOf(order.orderId)

      // Default budget is 8 attempts (claim/fail functions take it as a parameter; the worker default is 8).
      for (let run = 1; run <= 8; run++) {
        expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 0 })
        await makeDue(queued!.id)
      }
      expect(await job(order.orderId)).toMatchObject({ status: 'DEAD', attempts: 8, last_error: 'HTTP_401' })
      expect(await health()).toMatchObject({ dead: 1 })
      expect(api.delivered.size).toBe(0)

      // The customer's tickets are intact and valid, but nothing recovers automatically from DEAD.
      key = api.validKey
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 0 })
      expect(api.delivered.size).toBe(0)
      expect(await ticketRows(order.orderId)).toEqual(issued)
      expect(issued.every((ticket) => ticket.status === 'VALID')).toBe(true)

      // Operator procedure (valid here because every attempt was a definitive 401: nothing was ever sent).
      const requeued = await sql`
        update public.email_outbox set status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = null
         where id = ${queued!.id}::uuid and status = 'DEAD' and last_error = 'HTTP_401' returning id`
      expect(requeued).toHaveLength(1)
      expect(await processOutboxBatch(workerDeps(send))).toMatchObject({ claimed: 1, sent: 1 })
      expect(await job(order.orderId)).toMatchObject({ status: 'SENT' })
      expect(api.delivered.size).toBe(1)
      expect(await outboxOf(order.orderId)).toHaveLength(1)
      expect(await ticketRows(order.orderId)).toEqual(issued)
      expect(await health()).toMatchObject({ dead: 0 })
    })
  })
})
