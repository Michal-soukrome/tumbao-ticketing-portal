// Temporary pre-launch access gate. Active only while the Edge Secret PRELAUNCH_PASSWORD is set;
// unset it (supabase secrets unset PRELAUNCH_PASSWORD) and the public APIs are open again, no rebuild needed.
//
// * The password is checked only here, on the server. It never reaches the browser.
// * A correct password yields a short-lived HMAC-signed token (`v1.<expiry>.<signature>`). The signing key is
//   derived from the password and the service-role key, so changing the password revokes all tokens.
// * Public customer APIs call requirePrelaunchAccess(); staff, webhook and worker functions do not.
// * Rate limiting is in memory per Edge isolate: best effort, deliberately no new table.
import { apiError } from './http.ts'

export const TOKEN_HEADER = 'x-prelaunch-token'
export const TOKEN_TTL_SECONDS = 4 * 60 * 60

export interface Env { get(name: string): string | undefined }
// Looked up on globalThis so this module also loads outside Deno (unit tests).
const denoEnv: Env = { get: (name) => (globalThis as { Deno?: { env: Env } }).Deno?.env.get(name) }

const encoder = new TextEncoder()
const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const fromBase64Url = (value: string) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))

export function prelaunchPassword(env: Env = denoEnv): string | null {
  const value = env.get('PRELAUNCH_PASSWORD')
  return value ? value : null
}

async function signingKey(password: string, env: Env) {
  const serviceKey = env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!serviceKey) throw new Error('Supabase service environment is incomplete.')
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(`prelaunch|${password}|${serviceKey}`))
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function issueToken(password: string, env: Env = denoEnv, nowMs = Date.now()) {
  const expiresAt = Math.floor(nowMs / 1000) + TOKEN_TTL_SECONDS
  const payload = `v1.${expiresAt}`
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(password, env), encoder.encode(payload)))
  return { token: `${payload}.${toBase64Url(signature)}`, expiresAt }
}

export async function verifyToken(token: string | null | undefined, password: string, env: Env = denoEnv, nowMs = Date.now()) {
  if (!token) return false
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1' || !/^\d{1,12}$/.test(parts[1]!)) return false
  if (Number(parts[1]) <= Math.floor(nowMs / 1000)) return false
  try {
    return await crypto.subtle.verify('HMAC', await signingKey(password, env), fromBase64Url(parts[2]!), encoder.encode(`${parts[0]}.${parts[1]}`))
  } catch {
    return false
  }
}

// Compares SHA-256 digests so the comparison time does not depend on where the strings differ.
export async function passwordMatches(candidate: string, expected: string) {
  const [a, b] = await Promise.all([candidate, expected].map(async (value) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))))
  let diff = 0
  for (let index = 0; index < a!.length; index += 1) diff |= a![index]! ^ b![index]!
  return diff === 0
}

export function createAttemptLimiter(options: { max: number; windowMs: number }) {
  const failures = new Map<string, number[]>()
  const recent = (key: string, nowMs: number) => {
    const list = (failures.get(key) ?? []).filter((time) => nowMs - time < options.windowMs)
    if (list.length) failures.set(key, list); else failures.delete(key)
    return list
  }
  return {
    // Seconds to wait, or 0 when another attempt is allowed.
    retryAfterSeconds(key: string, nowMs = Date.now()) {
      const list = recent(key, nowMs)
      return list.length >= options.max ? Math.ceil((list[0]! + options.windowMs - nowMs) / 1000) : 0
    },
    recordFailure(key: string, nowMs = Date.now()) { failures.set(key, [...recent(key, nowMs), nowMs]) },
    reset(key: string) { failures.delete(key) },
  }
}

// Per client address, plus a global ceiling against distributed guessing.
const perClient = createAttemptLimiter({ max: 5, windowMs: 15 * 60_000 })
const global = createAttemptLimiter({ max: 60, windowMs: 15 * 60_000 })
export const limiters = { perClient, global }

export interface AccessResult { status: number; body: Record<string, unknown> }

export async function evaluateAccess(input: {
  password?: string | null
  token?: string | null
  client: string
  env?: Env
  nowMs?: number
  limits?: typeof limiters
  delay?: (ms: number) => Promise<void>
}): Promise<AccessResult> {
  const env = input.env ?? denoEnv
  const nowMs = input.nowMs ?? Date.now()
  const limits = input.limits ?? limiters
  const expected = prelaunchPassword(env)
  if (!expected) return { status: 200, body: { enabled: false, valid: true } }

  if (typeof input.password !== 'string') {
    return { status: 200, body: { enabled: true, valid: await verifyToken(input.token, expected, env, nowMs) } }
  }

  const wait = Math.max(limits.perClient.retryAfterSeconds(input.client, nowMs), limits.global.retryAfterSeconds('*', nowMs))
  if (wait > 0) return { status: 429, body: { code: 'PRELAUNCH_RATE_LIMITED', message: 'Příliš mnoho pokusů. Zkuste to později.', retryAfterSeconds: wait } }

  if (!(await passwordMatches(input.password, expected))) {
    limits.perClient.recordFailure(input.client, nowMs)
    limits.global.recordFailure('*', nowMs)
    await (input.delay ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(400)
    return { status: 401, body: { code: 'PRELAUNCH_PASSWORD_INVALID', message: 'Nesprávné heslo.' } }
  }
  limits.perClient.reset(input.client)
  const { token, expiresAt } = await issueToken(expected, env, nowMs)
  return { status: 200, body: { enabled: true, valid: true, token, expiresAt } }
}

// For the public customer APIs: null = proceed, otherwise return this Response as-is.
export async function requirePrelaunchAccess(request: Request, env: Env = denoEnv): Promise<Response | null> {
  const expected = prelaunchPassword(env)
  if (!expected) return null
  if (await verifyToken(request.headers.get(TOKEN_HEADER), expected, env)) return null
  return apiError('PRELAUNCH_REQUIRED', 'Prodej zatím není veřejně otevřený.', 401)
}

export function clientKey(request: Request) {
  return request.headers.get('cf-connecting-ip')
    ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? 'unknown'
}
