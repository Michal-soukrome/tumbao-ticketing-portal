import { describe, expect, it, vi } from 'vitest'
import { ComgateApiError, createComgateApi, type ComgateCreateParams } from '../../supabase/functions/_shared/comgate'
import { buildCreatePaymentParams, isComgateRedirect } from '../../supabase/functions/_shared/comgate-payments'
import type { CheckoutContext } from '../../supabase/functions/_shared/stripe-payments'

const SECRET = 'S'.repeat(32)
const params: ComgateCreateParams = {
  test: true, country: 'CZ', price: 100_000, curr: 'CZK', label: 'Tumbao vstupenky', refId: 'r', method: 'ALL',
  email: 'a@b.test', lang: 'cs', expirationTime: '30m', dynamicExpiration: false,
  url_paid: 'https://x.test/p', url_cancelled: 'https://x.test/c', url_pending: 'https://x.test/w',
}
const reply = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const api = (impl: typeof fetch) => createComgateApi({ merchantId: '527784', secret: SECRET, fetchImpl: impl })
const errorOf = async (promise: Promise<unknown>) => {
  try { await promise } catch (error) { return error as ComgateApiError }
  throw new Error('expected a rejection')
}

describe('Comgate REST client', () => {
  it('creates a payment with Basic auth and a JSON body on /v2.0/payment.json', async () => {
    const fetchImpl = vi.fn(async () => reply(201, { code: 0, message: 'OK', transId: 'AB12-CD34-EF56', redirect: 'https://payments.comgate.cz/client/instructions/index?id=AB12-CD34-EF56' }))
    const created = await api(fetchImpl as unknown as typeof fetch).createPayment(params)
    expect(created).toEqual({ transId: 'AB12-CD34-EF56', redirect: 'https://payments.comgate.cz/client/instructions/index?id=AB12-CD34-EF56' })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://payments.comgate.cz/v2.0/payment.json')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`527784:${SECRET}`).toString('base64')}`)
    expect(JSON.parse(init.body as string)).toEqual(params)
    expect(String(init.body)).not.toContain(SECRET)
  })

  it('reads status and cancels through the transId path', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'DELETE' ? reply(200, { code: 0, message: 'OK' }) : reply(200, { code: 0, message: 'OK', transId: 'AB12-CD34-EF56', status: 'PENDING', test: 'true', price: '100000', curr: 'CZK', refId: 'r' }))
    const comgate = api(fetchImpl as unknown as typeof fetch)
    expect(await comgate.getStatus('AB12-CD34-EF56')).toMatchObject({ status: 'PENDING', price: '100000' })
    await comgate.cancelPayment('AB12-CD34-EF56')
    expect(fetchImpl.mock.calls.map((call) => [call[1]?.method, call[0]])).toEqual([
      ['GET', 'https://payments.comgate.cz/v2.0/payment/transId/AB12-CD34-EF56.json'],
      ['DELETE', 'https://payments.comgate.cz/v2.0/payment/transId/AB12-CD34-EF56.json'],
    ])
  })

  it('never puts an unvalidated id into a URL', async () => {
    const fetchImpl = vi.fn()
    const error = await errorOf(api(fetchImpl as unknown as typeof fetch).getStatus('../../v2.0/config'))
    expect(error).toMatchObject({ code: 1400, ambiguous: false })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('classifies a definitive refusal (nothing was created)', async () => {
    for (const [status, body] of [[400, { code: 1400, message: 'x' }], [200, { code: 1309, message: 'x' }], [403, '<html>forbidden</html>'], [200, { code: 1319, message: 'bank' }]] as const) {
      const error = await errorOf(api((async () => reply(status, body)) as unknown as typeof fetch).createPayment(params))
      expect(error.ambiguous, `${status} ${JSON.stringify(body)}`).toBe(false)
    }
  })

  it('classifies an unknown outcome as ambiguous: timeout, network, 5xx, unreadable 2xx, server-side codes', async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => { throw new TypeError('network') },
      async () => reply(500, 'oops'),
      async () => reply(502, { code: 0 }),
      async () => reply(200, 'not json at all'),
      async () => reply(200, { code: 1200, message: 'db' }),
      async () => reply(200, { code: 1500, message: 'unexpected' }),
      async () => reply(201, { code: 0, message: 'OK' }), // "success" without a transId: we cannot tell what exists
    ]
    for (const impl of cases) {
      const error = await errorOf(api(impl as unknown as typeof fetch).createPayment(params))
      expect(error.ambiguous).toBe(true)
    }
  })

  it('aborts on timeout and reports it as ambiguous', async () => {
    const hanging = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })) as unknown as typeof fetch
    const error = await errorOf(createComgateApi({ merchantId: '527784', secret: SECRET, fetchImpl: hanging, timeoutMs: 10 }).createPayment(params))
    expect(error).toMatchObject({ httpStatus: 0, ambiguous: true })
  })

  it('cancelling a payment that is no longer PENDING is a definitive 1400, not an outage', async () => {
    const error = await errorOf(api((async () => reply(200, { code: 1400, message: 'x' })) as unknown as typeof fetch).cancelPayment('AB12-CD34-EF56'))
    expect(error).toMatchObject({ code: 1400, ambiguous: false, isBadRequest: true })
  })

  it('error messages carry no secret, header or body', async () => {
    const error = await errorOf(api((async () => { throw new Error(`boom ${SECRET}`) }) as unknown as typeof fetch).createPayment(params))
    expect(error.message).not.toContain(SECRET)
    expect(error.message).toMatch(/^COMGATE_/)
  })
})

describe('buildCreatePaymentParams', () => {
  const line = { section: 'A', row_label: '1', seat_number: '1', price_category_name: 'STD', price_minor: 50_000, currency: 'CZK' }
  const context: CheckoutContext = {
    payment_attempt_id: '11111111-1111-4111-8111-111111111111', provider_ref: null, redirect_url: null,
    attempt_created_epoch: 0, idempotency_key: 'k', amount_minor: 100_000, currency: 'CZK',
    order_id: '22222222-2222-4222-8222-222222222222', order_number: 'T-1', order_expires_epoch: 600,
    order_total_minor: 100_000, order_currency: 'CZK', customer_email: 'buyer@example.test', event_name: 'Gala',
    lines: [line, { ...line, seat_number: '2' }],
  }

  it('sends database amounts, the attempt id as refId, the shortest lifetime and Czech return routes', () => {
    const built = buildCreatePaymentParams(context, 'test', 'https://vstupenky.tumbao.cz', 'Jan Novák')
    expect(built).toMatchObject({
      test: true, price: 100_000, curr: 'CZK', refId: context.payment_attempt_id, method: 'ALL', country: 'CZ', lang: 'cs',
      expirationTime: '30m', dynamicExpiration: false, fullName: 'Jan Novák', email: 'buyer@example.test',
      url_paid: 'https://vstupenky.tumbao.cz/objednavka/22222222-2222-4222-8222-222222222222',
      url_pending: 'https://vstupenky.tumbao.cz/objednavka/22222222-2222-4222-8222-222222222222',
      url_cancelled: 'https://vstupenky.tumbao.cz/pokladna/22222222-2222-4222-8222-222222222222?payment=incomplete',
    })
    expect(built.label.length).toBeGreaterThanOrEqual(1)
    expect(built.label.length).toBeLessThanOrEqual(16)
  })
  it('marks a live payment test:false explicitly and omits an unknown name', () => {
    const built = buildCreatePaymentParams(context, 'live', 'https://vstupenky.tumbao.cz', null)
    expect(built.test).toBe(false)
    expect('fullName' in built).toBe(false)
  })
  it('carries no access token and no secret in any provider-facing value', () => {
    const text = JSON.stringify(buildCreatePaymentParams(context, 'test', 'https://vstupenky.tumbao.cz', 'N'))
    expect(text).not.toMatch(/access|token|secret/i)
  })
  it('refuses an inconsistent amount or an unsupported currency', () => {
    expect(() => buildCreatePaymentParams({ ...context, amount_minor: 99_999 }, 'test', 'https://x.test', null)).toThrow('CHECKOUT_AMOUNT_INCONSISTENT')
    expect(() => buildCreatePaymentParams({ ...context, lines: [] }, 'test', 'https://x.test', null)).toThrow('CHECKOUT_AMOUNT_INCONSISTENT')
    expect(() => buildCreatePaymentParams({ ...context, currency: 'XYZ', order_currency: 'XYZ', lines: context.lines.map((l) => ({ ...l, currency: 'XYZ' })) }, 'test', 'https://x.test', null)).toThrow('CHECKOUT_AMOUNT_INCONSISTENT')
  })
})

describe('isComgateRedirect', () => {
  it('accepts only https pages on comgate.cz', () => {
    expect(isComgateRedirect('https://payments.comgate.cz/client/instructions/index?id=AB12-CD34-EF56')).toBe(true)
    expect(isComgateRedirect('https://pay1.comgate.cz/init?id=AB12-CD34-EF56')).toBe(true)
    expect(isComgateRedirect('http://payments.comgate.cz/x')).toBe(false)
    expect(isComgateRedirect('https://comgate.cz.evil.test/x')).toBe(false)
    expect(isComgateRedirect('https://evilcomgate.cz/x')).toBe(false)
    expect(isComgateRedirect('javascript:alert(1)')).toBe(false)
    expect(isComgateRedirect('nonsense')).toBe(false)
  })
})
