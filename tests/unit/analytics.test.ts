// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  currentEvent, getConsent, normalizePath, releaseAnalytics, resetAnalyticsForTests, sanitizeErrorCode, sanitizeParams, setAnalyticsConsent,
  track, trackBeginCheckout, trackPageView, trackPurchase, trackSeatSelected, trackViewItem,
} from '../../src/analytics/analytics'

const seat = { id: 'seat-1', priceCategory: 'ORANGE', priceMinor: 55_000, currency: 'CZK' }
const layer = () => (window.dataLayer ?? []) as Array<Record<string, any>> // eslint-disable-line @typescript-eslint/no-explicit-any
const events = (name: string) => layer().filter((entry) => !Array.isArray(entry) && !('0' in entry) && entry.event === name)
const scripts = () => document.head.querySelectorAll('script[src*="googletagmanager"]')

beforeEach(() => {
  vi.stubEnv('VITE_GTM_ID', 'GTM-TEST123')
  vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true')
  localStorage.clear(); sessionStorage.clear()
  window.dataLayer = []
  document.head.innerHTML = ''
  resetAnalyticsForTests()
})
afterEach(() => { vi.unstubAllEnvs() })

const enable = () => { releaseAnalytics(); setAnalyticsConsent('granted') }

it('is off without VITE_GTM_ID: nothing is loaded or pushed, even with consent', () => {
  vi.stubEnv('VITE_GTM_ID', '')
  enable()
  trackSeatSelected('ev', seat, 1)
  expect(scripts()).toHaveLength(0)
  expect(layer()).toHaveLength(0)
})

it('rejects a malformed GTM id', () => {
  vi.stubEnv('VITE_GTM_ID', 'https://evil.example/x.js')
  enable()
  expect(scripts()).toHaveLength(0)
})

it('defaults to denied and loads nothing before consent', () => {
  expect(getConsent()).toBe('denied')
  releaseAnalytics()
  trackSeatSelected('ev', seat, 1)
  expect(scripts()).toHaveLength(0)
  expect(layer()).toHaveLength(0)
})

it('stays off for pre-launch/test traffic (never released) even when consent is granted', () => {
  setAnalyticsConsent('granted')
  trackSeatSelected('ev', seat, 1)
  expect(scripts()).toHaveLength(0)
  expect(layer()).toHaveLength(0)
})

it('loads GTM exactly once after release + consent, with consent mode and analytics-only storage', () => {
  enable()
  setAnalyticsConsent('granted')
  expect(scripts()).toHaveLength(1)
  expect(scripts()[0]!.getAttribute('src')).toContain('id=GTM-TEST123')
  const consent = layer().filter((entry) => entry[0] === 'consent')
  expect(consent[0]![1]).toBe('default')
  expect(consent[0]![2]).toMatchObject({ ad_storage: 'denied', analytics_storage: 'denied' })
  expect(consent[1]![2]).toEqual({ analytics_storage: 'granted' })
})

it('revoking consent stops events and revokes storage', () => {
  enable()
  trackSeatSelected('ev', seat, 1)
  expect(events('seat_selected')).toHaveLength(1)
  setAnalyticsConsent('denied')
  trackSeatSelected('ev', seat, 2)
  expect(events('seat_selected')).toHaveLength(1)
  expect(layer().some((entry) => entry[0] === 'consent' && entry[1] === 'update' && entry[2]?.analytics_storage === 'denied')).toBe(true)
})

it('sends only whitelisted, non-personal parameters', () => {
  const clean = sanitizeParams({
    event_id: 'ev', price_category: 'ORANGE', value: 550, currency: 'CZK', email: 'a@b.cz', customer_name: 'Jan', phone: '+420',
    access_token: 'secret', qr_token: 'qr', provider_ref: 'cs_test_1', payload: { raw: 1 }, stage: 'ops@example.cz',
  })
  expect(clean).toEqual({ event_id: 'ev', price_category: 'ORANGE', value: 550, currency: 'CZK' })
})

it('reduces error text to a sanitized code', () => {
  expect(sanitizeErrorCode('SEAT_UNAVAILABLE')).toBe('SEAT_UNAVAILABLE')
  expect(sanitizeErrorCode('Seat 12 is taken for jan@x.cz')).toBe('UNKNOWN')
  expect(sanitizeErrorCode({ message: 'raw payload' })).toBe('UNKNOWN')
  expect(sanitizeParams({ error_code: 'Failed: <script>' }).error_code).toBe('UNKNOWN')
})

it('builds GA4 ecommerce events in CZK major units', () => {
  enable()
  trackBeginCheckout('ev', 'Gala', [seat, { ...seat, id: 'seat-2' }])
  const [event] = events('begin_checkout')
  expect(event).toMatchObject({ currency: 'CZK', value: 1100, quantity: 2 })
  expect(event!.ecommerce.items).toHaveLength(2)
  expect(event!.ecommerce.items[0]).toEqual({ item_id: 'seat-1', item_name: 'Gala', item_category: 'ORANGE', price: 550, quantity: 1 })
  expect(layer().some((entry) => entry.ecommerce === null)).toBe(true) // previous ecommerce object cleared first
})

it('view_item fires once per session', () => {
  enable()
  trackViewItem('ev', 'Gala'); trackViewItem('ev', 'Gala')
  expect(events('view_item')).toHaveLength(1)
})

it('purchase carries a stable transaction id and fires at most once, across reloads', () => {
  enable()
  const order = { orderNumber: 'TUM-2026-00099', totalMinor: 55_000, seats: [seat] }
  trackPurchase(order, 'ev', 'Gala')
  trackPurchase(order, 'ev', 'Gala')
  expect(events('purchase')).toHaveLength(1)
  expect(events('purchase')[0]).toMatchObject({ transaction_id: 'TUM-2026-00099', value: 550, currency: 'CZK' })
  window.dataLayer = [] // "reload": the data layer is gone, the ledger in localStorage is not
  trackPurchase(order, 'ev', 'Gala')
  expect(events('purchase')).toHaveLength(0)
  trackPurchase({ ...order, orderNumber: 'TUM-2026-00100' }, 'ev', 'Gala')
  expect(events('purchase')).toHaveLength(1)
})

it('a purchase seen before consent is not lost: it is still reported after consent', () => {
  releaseAnalytics()
  const order = { orderNumber: 'TUM-2026-00101', totalMinor: 55_000, seats: [seat] }
  trackPurchase(order, 'ev', 'Gala')
  expect(layer()).toHaveLength(0)
  setAnalyticsConsent('granted')
  trackPurchase(order, 'ev', 'Gala')
  expect(events('purchase')).toHaveLength(1)
})

it('page views use route patterns and skip staff pages', () => {
  expect(normalizePath('/sprava')).toBeNull()
  expect(normalizePath('/sprava/overeni')).toBeNull()
  expect(normalizePath('/pokladna/4ba1ae49-5558-4dc7-a4c6-769ba7a3bbe4')).toBe('/pokladna/:orderId')
  expect(normalizePath('/objednavka/abc')).toBe('/objednavka/:orderId')
  enable()
  trackPageView('/sprava'); trackPageView('/objednavka/abc'); trackPageView('/')
  expect(events('page_view').map((entry) => entry.page_path)).toEqual(['/objednavka/:orderId', '/'])
})

it('analytics failures never throw into the app', () => {
  enable()
  Object.defineProperty(window, 'dataLayer', { configurable: true, get() { throw new Error('boom') }, set() {} })
  expect(() => track('seat_selected', { event_id: 'ev' })).not.toThrow()
  expect(() => trackPurchase({ orderNumber: 'X', totalMinor: 1, seats: [] }, 'ev', 'n')).not.toThrow()
  Reflect.deleteProperty(window, 'dataLayer')
})

it('an id alone, or the gate being off, never switches analytics on: VITE_ANALYTICS_ENABLED must be true', () => {
  vi.stubEnv('VITE_ANALYTICS_ENABLED', 'false')
  enable()
  trackSeatSelected('ev', seat, 1)
  expect(scripts()).toHaveLength(0)
  expect(layer()).toHaveLength(0)
  vi.stubEnv('VITE_ANALYTICS_ENABLED', '')
  enable()
  expect(scripts()).toHaveLength(0)
})

it('reports a sanitised page location and referrer: no order id, query, fragment or provider URL', () => {
  window.history.pushState({}, '', '/pokladna/4ba1ae49-5558-4dc7-a4c6-769ba7a3bbe4?payment=incomplete&token=secret#frag')
  Object.defineProperty(document, 'referrer', { configurable: true, value: 'https://checkout.stripe.com/c/pay/cs_test_a1B2c3#fidkdWxOYHwnPyd1blpxYHZxWjA0' })
  enable()
  trackSeatSelected('ev', seat, 1)
  const [event] = events('seat_selected')
  expect(event!.page_location).toBe(`${window.location.origin}/pokladna/:orderId`)
  expect(event!.page_referrer).toBe('https://checkout.stripe.com')
  expect(JSON.stringify(layer())).not.toMatch(/4ba1ae49|token=secret|frag|cs_test_/)
  window.history.pushState({}, '', '/')
  Object.defineProperty(document, 'referrer', { configurable: true, value: '' })
})

it('remembers the event for later pages in the tab, without any request', () => {
  expect(currentEvent()).toEqual({ id: 'unknown', name: 'Tumbao' })
  enable()
  trackViewItem('ev-1', 'Gala')
  expect(currentEvent()).toEqual({ id: 'ev-1', name: 'Gala' })
})
