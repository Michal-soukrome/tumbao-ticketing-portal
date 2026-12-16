import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createAttemptLimiter, evaluateAccess, issueToken, passwordMatches, requirePrelaunchAccess, TOKEN_TTL_SECONDS, verifyToken,
} from '../../supabase/functions/_shared/prelaunch'

const env = (values: Record<string, string>) => ({ get: (name: string) => values[name] })
const ON = env({ PRELAUNCH_PASSWORD: 'correct horse battery', SUPABASE_SERVICE_ROLE_KEY: 'service-key-for-tests' })
const OFF = env({ SUPABASE_SERVICE_ROLE_KEY: 'service-key-for-tests' })
const fresh = () => ({ perClient: createAttemptLimiter({ max: 5, windowMs: 900_000 }), global: createAttemptLimiter({ max: 60, windowMs: 900_000 }) })
const noDelay = async () => {}
const T0 = 1_800_000_000_000

describe('pre-launch tokens', () => {
  it('verifies a fresh token and rejects it after expiry, tampering, another password or a malformed value', async () => {
    const { token, expiresAt } = await issueToken('correct horse battery', ON, T0)
    expect(expiresAt).toBe(Math.floor(T0 / 1000) + TOKEN_TTL_SECONDS)
    expect(await verifyToken(token, 'correct horse battery', ON, T0 + 1000)).toBe(true)
    expect(await verifyToken(token, 'correct horse battery', ON, T0 + (TOKEN_TTL_SECONDS + 1) * 1000)).toBe(false)
    expect(await verifyToken(token.replace(/\.\d+\./, `.${expiresAt + 99999}.`), 'correct horse battery', ON, T0)).toBe(false)
    expect(await verifyToken(token, 'a different password', ON, T0)).toBe(false)
    expect(await verifyToken(token, 'correct horse battery', env({ PRELAUNCH_PASSWORD: 'x', SUPABASE_SERVICE_ROLE_KEY: 'other-key' }), T0)).toBe(false)
    for (const bad of [null, '', 'v1', 'v1.abc.def', 'v2.1.2', `${token}.extra`]) expect(await verifyToken(bad, 'correct horse battery', ON, T0), String(bad)).toBe(false)
  })

  it('signature matches an independent HMAC computation and never contains the password', async () => {
    const { token } = await issueToken('correct horse battery', ON, T0)
    expect(token).not.toContain('correct')
    const [version, expiry, signature] = token.split('.')
    const key = (await import('node:crypto')).createHash('sha256').update('prelaunch|correct horse battery|service-key-for-tests').digest()
    expect(signature).toBe(createHmac('sha256', key).update(`${version}.${expiry}`).digest('base64url'))
  })
})

describe('password comparison', () => {
  it('accepts only the exact password', async () => {
    expect(await passwordMatches('abc', 'abc')).toBe(true)
    expect(await passwordMatches('abd', 'abc')).toBe(false)
    expect(await passwordMatches('', 'abc')).toBe(false)
    expect(await passwordMatches('abc ', 'abc')).toBe(false)
  })
})

describe('evaluateAccess', () => {
  it('reports the gate as disabled when the secret is unset', async () => {
    expect(await evaluateAccess({ client: 'a', env: OFF, limits: fresh() })).toEqual({ status: 200, body: { enabled: false, valid: true } })
    expect((await evaluateAccess({ client: 'a', password: 'anything', env: OFF, limits: fresh() })).body.enabled).toBe(false)
  })

  it('status check without a password reports validity of the supplied token only', async () => {
    const { token } = await issueToken('correct horse battery', ON, T0)
    expect((await evaluateAccess({ client: 'a', env: ON, nowMs: T0, limits: fresh() })).body).toEqual({ enabled: true, valid: false })
    expect((await evaluateAccess({ client: 'a', token, env: ON, nowMs: T0, limits: fresh() })).body).toEqual({ enabled: true, valid: true })
  })

  it('issues a token for the right password and rejects a wrong one without revealing anything', async () => {
    const limits = fresh()
    const wrong = await evaluateAccess({ client: 'a', password: 'nope', env: ON, nowMs: T0, limits, delay: noDelay })
    expect(wrong.status).toBe(401)
    expect(JSON.stringify(wrong.body)).not.toContain('correct horse')
    const right = await evaluateAccess({ client: 'a', password: 'correct horse battery', env: ON, nowMs: T0, limits, delay: noDelay })
    expect(right.status).toBe(200)
    expect(await verifyToken(right.body.token as string, 'correct horse battery', ON, T0)).toBe(true)
    expect(JSON.stringify(right.body)).not.toContain('correct horse')
  })

  it('rate-limits a client after five failures, even for the right password, and recovers after the window', async () => {
    const limits = fresh()
    for (let i = 0; i < 5; i += 1) expect((await evaluateAccess({ client: 'x', password: 'bad', env: ON, nowMs: T0 + i, limits, delay: noDelay })).status).toBe(401)
    const blocked = await evaluateAccess({ client: 'x', password: 'correct horse battery', env: ON, nowMs: T0 + 10, limits, delay: noDelay })
    expect(blocked.status).toBe(429)
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0)
    // Another client is unaffected; the blocked one recovers after 15 minutes.
    expect((await evaluateAccess({ client: 'y', password: 'correct horse battery', env: ON, nowMs: T0 + 10, limits, delay: noDelay })).status).toBe(200)
    expect((await evaluateAccess({ client: 'x', password: 'correct horse battery', env: ON, nowMs: T0 + 901_000, limits, delay: noDelay })).status).toBe(200)
  })

  it('a global ceiling stops distributed guessing', async () => {
    const limits = fresh()
    for (let i = 0; i < 60; i += 1) await evaluateAccess({ client: `c${i}`, password: 'bad', env: ON, nowMs: T0 + i, limits, delay: noDelay })
    expect((await evaluateAccess({ client: 'fresh', password: 'correct horse battery', env: ON, nowMs: T0 + 100, limits, delay: noDelay })).status).toBe(429)
  })
})

describe('requirePrelaunchAccess', () => {
  const request = (token?: string) => new Request('https://example.test/fn', { method: 'POST', headers: token ? { 'x-prelaunch-token': token } : {} })

  it('lets everything through when the gate is off', async () => {
    expect(await requirePrelaunchAccess(request(), OFF)).toBeNull()
  })

  it('answers 401 PRELAUNCH_REQUIRED without or with an invalid token and passes a valid one', async () => {
    const missing = await requirePrelaunchAccess(request(), ON)
    expect(missing?.status).toBe(401)
    expect(await missing!.json()).toMatchObject({ code: 'PRELAUNCH_REQUIRED' })
    expect((await requirePrelaunchAccess(request('v1.9999999999.AAAA'), ON))?.status).toBe(401)
    const { token } = await issueToken('correct horse battery', ON)
    expect(await requirePrelaunchAccess(request(token), ON)).toBeNull()
  })
})