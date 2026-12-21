import { describe, expect, it } from 'vitest'
import {
  COMGATE_LIVE_PROVIDER, COMGATE_TEST_PROVIDER, comgateProviderFor, ConfigError, readAppBaseUrl, readComgateConfig,
  selectPaymentProvider, type EnvReader,
} from '../../supabase/functions/_shared/comgate-config'

const reader = (values: Record<string, string>): EnvReader => (name) => values[name]
const SECRET = 'a'.repeat(32)
const base = { COMGATE_MERCHANT_ID: '527784', COMGATE_SECRET: SECRET, APP_BASE_URL: 'https://vstupenky.tumbao.cz' }

function code(fn: () => unknown) {
  try { fn() } catch (error) { return error instanceof ConfigError ? error.code : 'OTHER' }
  return 'NO_ERROR'
}

describe('readComgateConfig', () => {
  it('defaults to test mode when the mode is absent or "true"', () => {
    expect(readComgateConfig(reader(base)).mode).toBe('test')
    expect(readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: 'true' })).mode).toBe('test')
    expect(readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: ' TRUE ' })).mode).toBe('test')
  })
  it('refuses live mode unless it is explicitly allowed as well', () => {
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: 'false' })))).toBe('COMGATE_LIVE_NOT_ALLOWED')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: 'false', COMGATE_ALLOW_LIVE: 'yes' })))).toBe('COMGATE_LIVE_NOT_ALLOWED')
    expect(readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: 'false', COMGATE_ALLOW_LIVE: 'true' })).mode).toBe('live')
  })
  it('allowing live alone does not switch anything on', () => {
    expect(readComgateConfig(reader({ ...base, COMGATE_ALLOW_LIVE: 'true' })).mode).toBe('test')
  })
  it('fails closed on anything missing or malformed, naming the variable but never its value', () => {
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: 'maybe' })))).toBe('COMGATE_TEST_MODE_INVALID')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_TEST_MODE: '0' })))).toBe('COMGATE_TEST_MODE_INVALID')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_MERCHANT_ID: '' })))).toBe('COMGATE_MERCHANT_ID_INVALID')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_MERCHANT_ID: '52 77' })))).toBe('COMGATE_MERCHANT_ID_INVALID')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_SECRET: 'short' })))).toBe('COMGATE_SECRET_INVALID')
    expect(code(() => readComgateConfig(reader({ ...base, COMGATE_SECRET: `${'a'.repeat(16)} ${'b'.repeat(16)}` })))).toBe('COMGATE_SECRET_INVALID')
    expect(code(() => readComgateConfig(reader({})))).toBe('COMGATE_MERCHANT_ID_INVALID')
  })
  it('an error never carries the secret', () => {
    try { readComgateConfig(reader({ ...base, COMGATE_SECRET: 'tiny' })) } catch (error) {
      expect(String((error as Error).message)).not.toContain('tiny')
    }
  })
})

describe('readAppBaseUrl', () => {
  it('accepts https origins and local http, trims trailing slashes, rejects the rest', () => {
    expect(readAppBaseUrl(reader({ APP_BASE_URL: 'https://vstupenky.tumbao.cz/' }))).toBe('https://vstupenky.tumbao.cz')
    expect(readAppBaseUrl(reader({ APP_BASE_URL: 'http://localhost:5173' }))).toBe('http://localhost:5173')
    expect(code(() => readAppBaseUrl(reader({ APP_BASE_URL: 'http://vstupenky.tumbao.cz' })))).toBe('APP_BASE_URL_INVALID')
    expect(code(() => readAppBaseUrl(reader({ APP_BASE_URL: 'https://x.cz/path' })))).toBe('APP_BASE_URL_INVALID')
    expect(code(() => readAppBaseUrl(reader({})))).toBe('APP_BASE_URL_INVALID')
  })
})

describe('provider slugs', () => {
  it('keeps test and live attempts apart', () => {
    expect(comgateProviderFor('test')).toBe(COMGATE_TEST_PROVIDER)
    expect(comgateProviderFor('live')).toBe(COMGATE_LIVE_PROVIDER)
    expect(COMGATE_TEST_PROVIDER).not.toBe(COMGATE_LIVE_PROVIDER)
    for (const slug of [COMGATE_TEST_PROVIDER, COMGATE_LIVE_PROVIDER]) expect(slug).toMatch(/^[a-z][a-z0-9_]{1,31}$/)
  })
})

describe('selectPaymentProvider', () => {
  it('selects Comgate without any Stripe configuration', () => {
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'comgate' }))).toEqual({ kind: 'comgate' })
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: ' Comgate ' }))).toEqual({ kind: 'comgate' })
  })
  it('does not select Comgate just because its credentials exist', () => {
    expect(selectPaymentProvider(reader(base))).toEqual({ kind: 'unavailable', reason: 'NO_PAYMENT_PROVIDER_CONFIGURED' })
  })
  it('fails closed when the chosen provider is incomplete or the value is unknown', () => {
    expect(selectPaymentProvider(reader({ PAYMENT_PROVIDER: 'comgate' }))).toEqual({ kind: 'unavailable', reason: 'COMGATE_MERCHANT_ID_INVALID' })
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'comgate', APP_BASE_URL: '' }))).toEqual({ kind: 'unavailable', reason: 'APP_BASE_URL_INVALID' })
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'comgate', COMGATE_TEST_MODE: 'false' }))).toEqual({ kind: 'unavailable', reason: 'COMGATE_LIVE_NOT_ALLOWED' })
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'gopay' }))).toEqual({ kind: 'unavailable', reason: 'PAYMENT_PROVIDER_INVALID' })
    expect(selectPaymentProvider(reader({ PAYMENT_PROVIDER: 'stripe' }))).toEqual({ kind: 'unavailable', reason: 'STRIPE_NOT_CONFIGURED' })
  })
  it('refuses a real provider next to the demo fake payment, whichever it is', () => {
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'comgate', DEMO_FAKE_PAYMENT: 'true' })).kind).toBe('unavailable')
    expect(selectPaymentProvider(reader({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_x', DEMO_FAKE_PAYMENT: 'true' })).kind).toBe('unavailable')
  })
  it('an inactive Stripe key does not interfere with Comgate', () => {
    expect(selectPaymentProvider(reader({ ...base, PAYMENT_PROVIDER: 'comgate', STRIPE_SECRET_KEY: 'sk_test_x' }))).toEqual({ kind: 'comgate' })
  })
  it('keeps the pre-Comgate behaviour when PAYMENT_PROVIDER is unset', () => {
    expect(selectPaymentProvider(reader({ STRIPE_SECRET_KEY: 'sk_test_x' }))).toEqual({ kind: 'stripe' })
    expect(selectPaymentProvider(reader({ DEMO_FAKE_PAYMENT: 'true' }))).toEqual({ kind: 'demo' })
    expect(selectPaymentProvider(reader({ DEMO_FAKE_PAYMENT: 'true', STRIPE_SECRET_KEY: 'sk_test_x' }))).toEqual({ kind: 'unavailable', reason: 'DEMO_AND_STRIPE_BOTH_ENABLED' })
    expect(selectPaymentProvider(reader({}))).toEqual({ kind: 'unavailable', reason: 'NO_PAYMENT_PROVIDER_CONFIGURED' })
  })
  it('PAYMENT_PROVIDER=stripe still selects Stripe', () => {
    expect(selectPaymentProvider(reader({ PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_x' }))).toEqual({ kind: 'stripe' })
  })
})
