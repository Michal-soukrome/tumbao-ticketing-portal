import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  createStripeApi, encodeStripeForm, StripeApiError, verifyStripeSignature,
} from '../../supabase/functions/_shared/stripe'

// The expected signature is computed with node:crypto, independently of the Web Crypto code under test.
const sign = (secret: string, timestamp: number, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')

describe('verifyStripeSignature', () => {
  const body = '{"id":"evt_1","type":"checkout.session.completed"}'
  const now = 1_800_000_000
  const secret = 'whsec_test_secret'

  it('accepts a correctly signed raw body', async () => {
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(secret, now, body)}`, [secret], now)).toBe(true)
  })
  it('rejects a wrong secret, a tampered body (even whitespace) and a missing header', async () => {
    const header = `t=${now},v1=${sign(secret, now, body)}`
    expect(await verifyStripeSignature(body, header, ['whsec_other'], now)).toBe(false)
    expect(await verifyStripeSignature(`${body} `, header, [secret], now)).toBe(false)
    expect(await verifyStripeSignature(JSON.stringify(JSON.parse(body), null, 1), header, [secret], now)).toBe(false)
    expect(await verifyStripeSignature(body, null, [secret], now)).toBe(false)
    expect(await verifyStripeSignature(body, 'garbage', [secret], now)).toBe(false)
    expect(await verifyStripeSignature(body, header, [], now)).toBe(false)
  })
  it('rejects a timestamp outside the tolerance, in both directions', async () => {
    const old = now - 301
    expect(await verifyStripeSignature(body, `t=${old},v1=${sign(secret, old, body)}`, [secret], now)).toBe(false)
    const future = now + 301
    expect(await verifyStripeSignature(body, `t=${future},v1=${sign(secret, future, body)}`, [secret], now)).toBe(false)
    expect(await verifyStripeSignature(body, `t=${now - 299},v1=${sign(secret, now - 299, body)}`, [secret], now)).toBe(true)
  })
  it('supports secret rotation (several v1, several secrets) and ignores v0', async () => {
    const header = `t=${now},v1=${'0'.repeat(64)},v1=${sign('whsec_new', now, body)},v0=${sign('x', now, body)}`
    expect(await verifyStripeSignature(body, header, ['whsec_old', 'whsec_new'], now)).toBe(true)
    expect(await verifyStripeSignature(body, `t=${now},v0=${sign(secret, now, body)}`, [secret], now)).toBe(false)
  })
  it('rejects a signature made over a different timestamp', async () => {
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(secret, now - 1, body)}`, [secret], now)).toBe(false)
  })
})

describe('encodeStripeForm', () => {
  it('uses Stripe bracket notation with indexed arrays and skips nulls', () => {
    const encoded = decodeURIComponent(encodeStripeForm({
      mode: 'payment', payment_method_types: ['card'], skip: null, nothing: undefined,
      line_items: [{ quantity: 1, price_data: { currency: 'czk', unit_amount: 500 } }],
      metadata: { a: 'b c' },
    }))
    expect(encoded.split('&')).toEqual([
      'mode=payment', 'payment_method_types[0]=card',
      'line_items[0][quantity]=1', 'line_items[0][price_data][currency]=czk', 'line_items[0][price_data][unit_amount]=500',
      'metadata[a]=b c',
    ])
  })
})

describe('createStripeApi', () => {
  const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

  it('sends the secret key, idempotency key and form body, without a pinned API version by default', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(respond(200, { id: 'cs_test_1' }))
    const api = createStripeApi({ secretKey: 'sk_test_x', fetchImpl })
    await api.createCheckoutSession({ mode: 'payment' }, 'idem-1')
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://api.stripe.com/v1/checkout/sessions')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer sk_test_x', 'Idempotency-Key': 'idem-1' })
    expect(init.headers['Stripe-Version']).toBeUndefined()
    expect(init.body).toBe('mode=payment')
  })
  it('classifies definitive refusals vs unknown outcomes', async () => {
    const outcome = async (res: () => Response | Promise<Response>) => {
      const api = createStripeApi({ secretKey: 'sk_test_x', fetchImpl: vi.fn().mockImplementation(async () => res()) })
      return await api.retrieveCheckoutSession('cs_1').catch((e: StripeApiError) => e)
    }
    expect(await outcome(() => respond(400, { error: { code: 'parameter_invalid' } }))).toMatchObject({ status: 400, ambiguous: false })
    expect(await outcome(() => respond(401, { error: { type: 'invalid_request_error' } }))).toMatchObject({ ambiguous: false })
    expect(await outcome(() => respond(404, {}))).toMatchObject({ status: 404, ambiguous: false })
    expect(await outcome(() => respond(500, {}))).toMatchObject({ ambiguous: true })
    expect(await outcome(() => respond(409, {}))).toMatchObject({ ambiguous: true })
    expect(await outcome(() => { throw new Error('socket hang up sk_test_secret') })).toMatchObject({ status: 0, ambiguous: true })
  })
  it('never leaks the key or cause in errors', async () => {
    const api = createStripeApi({ secretKey: 'sk_test_topsecret', fetchImpl: vi.fn().mockRejectedValue(new Error('boom sk_test_topsecret')) })
    const error = await api.retrieveCheckoutSession('cs_1').catch((e: Error) => e)
    expect(String((error as Error).message)).not.toContain('sk_test_topsecret')
  })
})
