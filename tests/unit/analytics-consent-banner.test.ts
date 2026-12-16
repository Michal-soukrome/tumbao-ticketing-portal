// @vitest-environment jsdom
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getConsent, getConsentChoice, openConsentSettings, releaseAnalytics, resetAnalyticsForTests } from '../../src/analytics/analytics'
import { AnalyticsConsentBanner } from '../../src/components/analytics-consent-banner'

const scripts = () => document.head.querySelectorAll('script[src*="googletagmanager"]')
beforeEach(() => {
  vi.stubEnv('VITE_GTM_ID', 'GTM-TEST123')
  vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true')
  localStorage.clear(); sessionStorage.clear(); window.dataLayer = []; document.head.innerHTML = ''
  resetAnalyticsForTests()
})
afterEach(() => { cleanup(); vi.unstubAllEnvs() })
const banner = () => render(createElement(AnalyticsConsentBanner))

it('stays hidden when analytics is not enabled, or for pre-launch traffic', () => {
  releaseAnalytics()
  vi.stubEnv('VITE_ANALYTICS_ENABLED', 'false')
  banner()
  expect(screen.queryByTestId('consent-banner')).toBeNull()
  cleanup(); vi.stubEnv('VITE_ANALYTICS_ENABLED', 'true'); resetAnalyticsForTests() // gate still on: never released
  banner()
  expect(screen.queryByTestId('consent-banner')).toBeNull()
})

it('asks in Czech with two equally prominent buttons and loads nothing before a choice', () => {
  releaseAnalytics()
  banner()
  const accept = screen.getByTestId('consent-accept'), reject = screen.getByTestId('consent-reject')
  expect(accept.textContent).toBe('Přijmout analytické cookies')
  expect(reject.textContent).toBe('Odmítnout')
  expect(accept.className).toBe(reject.className)
  expect(getConsentChoice()).toBeNull()
  expect(scripts()).toHaveLength(0)
  expect(screen.getByTestId('consent-banner').closest('[class*="fixed"]')).toBeNull() // in flow, not an overlay
})

it('rejecting persists the choice and still loads nothing', () => {
  releaseAnalytics()
  banner()
  fireEvent.click(screen.getByTestId('consent-reject'))
  expect(getConsent()).toBe('denied')
  expect(getConsentChoice()).toBe('denied')
  expect(scripts()).toHaveLength(0)
  expect(screen.queryByTestId('consent-banner')).toBeNull()
  cleanup(); banner() // remembered after a reload
  expect(screen.queryByTestId('consent-banner')).toBeNull()
})

it('accepting persists the choice and loads GTM only now', () => {
  releaseAnalytics()
  banner()
  fireEvent.click(screen.getByTestId('consent-accept'))
  expect(getConsent()).toBe('granted')
  expect(scripts()).toHaveLength(1)
  expect(screen.queryByTestId('consent-banner')).toBeNull()
})

it('the footer link reopens it, shows the current choice, and the choice can be withdrawn', () => {
  releaseAnalytics()
  banner()
  fireEvent.click(screen.getByTestId('consent-accept'))
  act(() => { openConsentSettings() })
  expect(screen.getByText(/Aktuálně: analytické cookies povoleny/)).toBeTruthy()
  fireEvent.click(screen.getByTestId('consent-reject'))
  expect(getConsent()).toBe('denied')
  expect((window.dataLayer as unknown as Array<Record<string, unknown>>).some((entry) => entry[0] === 'consent' && entry[1] === 'update' && (entry[2] as { analytics_storage?: string })?.analytics_storage === 'denied')).toBe(true)
})
