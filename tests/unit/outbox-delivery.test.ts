import { describe, expect, it, vi } from 'vitest'
import {
  finalizeVerifiedPayment, PaymentContractError, PaymentTransientError, webhookStatusFor, type RpcClient,
} from '../../supabase/functions/_shared/payment-finalization'
import { processOutboxBatch, type ClaimedJob, type ConfirmationSource, type OutboxStore } from '../../supabase/functions/_shared/outbox-worker'
import { sendWithResend, type OutboundEmail } from '../../supabase/functions/_shared/resend'

const email: OutboundEmail = { from: 'a@example.test', to: 'b@example.test', subject: 's', html: '<p>x</p>', text: 'x' }
const response = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status })

describe('sendWithResend', () => {
  const send = (fetchImpl: typeof fetch, key = 'outbox-1-0') => sendWithResend(email, key, { apiKey: 'k', fetchImpl, timeoutMs: 50 })

  it('sends the idempotency key and wraps the recipient', async () => {
    const fetchImpl = vi.fn(async () => response(200, { id: 'msg_1' }))
    expect(await send(fetchImpl as unknown as typeof fetch)).toEqual({ status: 'sent', messageId: 'msg_1' })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.resend.com/emails')
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('outbox-1-0')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k')
    expect(JSON.parse(init.body as string).to).toEqual(['b@example.test'])
  })

  it.each([
    [409, 'unknown'], [408, 'unknown'], [500, 'unknown'], [503, 'unknown'],
    [429, 'rejected-retryable'], [401, 'rejected-retryable'], [403, 'rejected-retryable'],
    [400, 'rejected-final'], [422, 'rejected-final'],
  ])('classifies HTTP %i as %s', async (status, expected) => {
    const result = await send((async () => response(status)) as unknown as typeof fetch)
    const label = result.status === 'rejected' ? `rejected-${result.retryable ? 'retryable' : 'final'}` : result.status
    expect(label).toBe(expected)
  })

  it('treats network errors and timeouts as unknown outcomes', async () => {
    expect(await send((async () => { throw new TypeError('network down') }) as unknown as typeof fetch)).toMatchObject({ status: 'unknown', detail: 'NETWORK_ERROR' })
    const hanging = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })) as unknown as typeof fetch
    expect(await send(hanging)).toMatchObject({ status: 'unknown', detail: 'TIMEOUT' })
  })

  it('never puts response bodies (which can echo addresses) into the reported detail', async () => {
    const result = await send((async () => response(422, { message: 'invalid to: secret@example.test' })) as unknown as typeof fetch)
    expect(JSON.stringify(result)).not.toContain('secret@example.test')
  })

  it('refuses an unusable idempotency key without calling the provider', async () => {
    const fetchImpl = vi.fn()
    expect(await send(fetchImpl as unknown as typeof fetch, '')).toMatchObject({ status: 'rejected', retryable: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('processOutboxBatch (storage faults)', () => {
  const job: ClaimedJob = { id: 'j1', kind: 'order_confirmation', orderId: 'o1', recipient: 'b@example.test', attempts: 1, claimToken: 't1', sendGeneration: 0, recovered: false }
  const source: ConfirmationSource = {
    orderStatus: 'PAID', orderNumber: 'TUM-1', customerName: 'Ada', totalMinor: 1000, currency: 'CZK',
    event: { name: 'Gala', eventDate: '2027-05-29T17:00:00Z', timezone: 'Europe/Prague', venue: 'Hall' },
    tickets: [{ status: 'VALID', ticketCode: 'TMB-1', qrToken: 'secret-token', seat: { section: 'A', rowLabel: '1', seatNumber: '1' } }],
  }
  const makeStore = (overrides: Partial<OutboxStore> = {}) => {
    const store: OutboxStore & { calls: string[] } = {
      calls: [],
      claim: async () => [job],
      complete: async () => { store.calls.push('complete'); return true },
      fail: async (_id, _t, error, retryable, definitive) => { store.calls.push(`fail:${error}:${retryable}:${definitive}`); return retryable ? 'FAILED' : 'DEAD' },
      cancel: async () => { store.calls.push('cancel'); return true },
      loadConfirmation: async () => source,
      ...overrides,
    }
    return store
  }
  const base = (store: OutboxStore, send = vi.fn(async () => ({ status: 'sent' as const, messageId: 'm' }))) => ({
    store, send, from: 'f@example.test', renderQrPng: async () => 'cG5n',
    renderEmail: () => ({ subject: 's', html: 'h', text: 't', attachments: [] }),
  })

  it('records a retryable, key-preserving failure when loading the order throws', async () => {
    const store = makeStore({ loadConfirmation: async () => { throw new Error('db down') } })
    const send = vi.fn()
    const summary = await processOutboxBatch({ ...base(store, send as never) })
    expect(summary.retry).toBe(1)
    expect(store.calls).toEqual(['fail:UNEXPECTED_Error:true:false'])
    expect(send).not.toHaveBeenCalled()
  })

  it('survives a failure that cannot even be recorded and continues with the next job', async () => {
    const second: ClaimedJob = { ...job, id: 'j2', claimToken: 't2' }
    const completed: string[] = []
    const store = makeStore({
      claim: async () => [job, second],
      loadConfirmation: async () => source,
      complete: async (id) => { if (id === 'j1') throw new Error('db down'); completed.push(id); return true },
      fail: async () => { throw new Error('db down') },
    })
    const logs: Array<Record<string, unknown>> = []
    const summary = await processOutboxBatch({ ...base(store), log: (entry) => logs.push(entry) })
    expect(completed).toEqual(['j2'])
    expect(summary.sent).toBe(1)
    expect(logs.some((entry) => entry.event === 'outbox-job-fail-not-recorded')).toBe(true)
  })

  it('counts a lost claim after sending and never logs credentials or recipients', async () => {
    const store = makeStore({ complete: async () => false })
    const logs: Array<Record<string, unknown>> = []
    const summary = await processOutboxBatch({ ...base(store), log: (entry) => logs.push(entry) })
    expect(summary).toMatchObject({ sent: 0, claimLost: 1 })
    const text = JSON.stringify(logs)
    expect(text).not.toContain('secret-token')
    expect(text).not.toContain('b@example.test')
  })
})

describe('finalizeVerifiedPayment contract wrapper', () => {
  const payment = { paymentAttemptId: 'a1', provider: 'gopay', providerRef: 'r1', providerEventId: 'e1', amountMinor: 1000, currency: 'CZK', payloadHash: 'h' }
  const client = (result: { data?: unknown; error?: { message: string } | null }): RpcClient => ({ rpc: async () => ({ data: result.data ?? null, error: result.error ?? null }) })

  it('maps the database result', async () => {
    const result = await finalizeVerifiedPayment(client({ data: {
      outcome: 'FINALIZED', reason: null, order_id: 'o', order_number: 'TUM-1', order_status: 'PAID',
      payment_attempt_id: 'a1', payment_status: 'PAID', late: false, tickets: 2, email_queued: true, needs_attention: false } }), payment)
    expect(result).toMatchObject({ outcome: 'FINALIZED', tickets: 2, emailQueued: true, needsAttention: false })
  })

  it('sends only the verified facts to the database', async () => {
    const rpc = vi.fn(async () => ({ data: { outcome: 'FINALIZED' }, error: null }))
    await finalizeVerifiedPayment({ rpc }, { ...payment, paidAt: new Date('2027-01-01T00:00:00Z'), metadata: { k: 1 } })
    expect(rpc).toHaveBeenCalledWith('finalize_payment', expect.objectContaining({
      p_payment_attempt_id: 'a1', p_verified_amount_minor: 1000, p_verified_currency: 'CZK',
      p_paid_at: '2027-01-01T00:00:00.000Z', p_metadata: { k: 1 },
    }))
  })

  it('separates contract violations from transient trouble', async () => {
    await expect(finalizeVerifiedPayment(client({ error: { message: 'PROVIDER_MISMATCH' } }), payment)).rejects.toBeInstanceOf(PaymentContractError)
    await expect(finalizeVerifiedPayment(client({ error: { message: 'deadlock detected' } }), payment)).rejects.toBeInstanceOf(PaymentTransientError)
    await expect(finalizeVerifiedPayment({ rpc: async () => { throw new Error('fetch failed') } }, payment)).rejects.toBeInstanceOf(PaymentTransientError)
    await expect(finalizeVerifiedPayment(client({ data: { nonsense: true } }), payment)).rejects.toBeInstanceOf(PaymentTransientError)
  })

  it('asks the provider to redeliver only when nothing was recorded', () => {
    expect(webhookStatusFor(new PaymentTransientError())).toBe(503)
    expect(webhookStatusFor(new PaymentContractError('VALIDATION_ERROR'))).toBe(400)
  })
})
