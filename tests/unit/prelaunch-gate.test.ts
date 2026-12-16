// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fetchGateStatus: vi.fn(), submitPrelaunchPassword: vi.fn(), clearPrelaunchToken: vi.fn() }))
const analytics = vi.hoisted(() => ({ releaseAnalytics: vi.fn() }))
vi.mock('../../src/analytics/analytics', () => analytics)
vi.mock('../../src/app/prelaunch', () => {
  class PrelaunchError extends Error { constructor(readonly code: string, message: string) { super(message) } }
  return { ...mocks, PrelaunchError }
})
import { PrelaunchGate } from '../../src/components/prelaunch-gate'
import { PrelaunchError } from '../../src/app/prelaunch'

afterEach(() => { cleanup(); vi.clearAllMocks() })
const app = () => createElement(PrelaunchGate, null, createElement('div', null, 'APP CONTENT'))

it('renders the app when the gate is disabled', async () => {
  mocks.fetchGateStatus.mockResolvedValue({ enabled: false, valid: true })
  render(app())
  expect(await screen.findByText('APP CONTENT')).toBeTruthy()
})

it('renders the app when the server accepts the stored token', async () => {
  mocks.fetchGateStatus.mockResolvedValue({ enabled: true, valid: true })
  render(app())
  expect(await screen.findByText('APP CONTENT')).toBeTruthy()
})

it('shows only the password screen while locked, and opens after the right password', async () => {
  mocks.fetchGateStatus.mockResolvedValue({ enabled: true, valid: false })
  mocks.submitPrelaunchPassword.mockResolvedValue(undefined)
  render(app())
  const input = await screen.findByTestId('prelaunch-password')
  expect(screen.queryByText('APP CONTENT')).toBeNull()
  fireEvent.change(input, { target: { value: 'secret value' } })
  fireEvent.click(screen.getByTestId('prelaunch-submit'))
  expect(await screen.findByText('APP CONTENT')).toBeTruthy()
  expect(mocks.submitPrelaunchPassword).toHaveBeenCalledWith('secret value')
})

it('keeps the screen, clears the field and shows an error after a wrong password', async () => {
  mocks.fetchGateStatus.mockResolvedValue({ enabled: true, valid: false })
  mocks.submitPrelaunchPassword.mockRejectedValue(new PrelaunchError('PRELAUNCH_PASSWORD_INVALID', 'x'))
  render(app())
  const input = (await screen.findByTestId('prelaunch-password')) as HTMLInputElement
  fireEvent.change(input, { target: { value: 'wrong' } })
  fireEvent.click(screen.getByTestId('prelaunch-submit'))
  await waitFor(() => expect(screen.getByText('Nesprávné heslo.')).toBeTruthy())
  expect(input.value).toBe('')
  expect(screen.queryByText('APP CONTENT')).toBeNull()
})

it('is skipped in test mode', () => {
  render(createElement(PrelaunchGate, { skip: true }, createElement('div', null, 'APP CONTENT')))
  expect(screen.getByText('APP CONTENT')).toBeTruthy()
  expect(mocks.fetchGateStatus).not.toHaveBeenCalled()
})
it('releases analytics only when the gate is off (production traffic), never while it is on', async () => {
  mocks.fetchGateStatus.mockResolvedValue({ enabled: true, valid: true })
  render(app())
  await screen.findByText('APP CONTENT')
  expect(analytics.releaseAnalytics).not.toHaveBeenCalled()
  cleanup()
  mocks.fetchGateStatus.mockResolvedValue({ enabled: false, valid: true })
  render(app())
  await screen.findByText('APP CONTENT')
  expect(analytics.releaseAnalytics).toHaveBeenCalledTimes(1)
})
