// @vitest-environment jsdom
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PendingPaymentPanel } from '../../src/components/pending-payment-panel'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-21T18:00:00Z')) })
afterEach(() => { cleanup(); vi.useRealTimers() })

const panel = (over: Partial<Parameters<typeof PendingPaymentPanel>[0]> = {}) => {
  const props = {
    orderNumber: 'TUM-2026-00050', expiresAt: '2026-12-21T18:07:30Z', statusLabel: 'Čeká na platbu', busy: false,
    onResume: vi.fn(), onCancel: vi.fn(), onExpired: vi.fn(), ...over,
  }
  render(createElement(PendingPaymentPanel, props))
  return props
}

it('explains that payment is unconfirmed, shows the remaining hold and never calls it cancelled', () => {
  panel()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Platbu zatím nemáme potvrzenou')
  expect(text).toContain('Zbývá 7:30')
  expect(text).toContain('původního času')
  expect(text).not.toMatch(/zrušen[aoá] platb|platba selhala/i)
})

it('offers "Zpět do pokladny" and a cancel that goes through the callbacks, nothing else', () => {
  const props = panel()
  fireEvent.click(screen.getByTestId('back-to-checkout'))
  expect(props.onResume).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('back-to-checkout').textContent).toBe('Zpět do pokladny')
  fireEvent.click(screen.getByTestId('cancel-order'))
  expect(props.onCancel).toHaveBeenCalledTimes(1)
  expect(props.onResume).toHaveBeenCalledTimes(1)
})

it('disables both actions while a cancellation is running and shows its error', () => {
  panel({ busy: true, error: 'Platbu se nepodařilo bezpečně ukončit.' })
  expect((screen.getByTestId('back-to-checkout') as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByTestId('cancel-order') as HTMLButtonElement).disabled).toBe(true)
  expect(document.body.textContent).toContain('Platbu se nepodařilo bezpečně ukončit.')
})

it('asks the page to re-read the order when the hold runs out', () => {
  const props = panel({ expiresAt: '2026-12-21T18:00:02Z' })
  expect(props.onExpired).toHaveBeenCalledTimes(0)
  act(() => { vi.advanceTimersByTime(3000) })
  expect(props.onExpired).toHaveBeenCalledTimes(1)
})
