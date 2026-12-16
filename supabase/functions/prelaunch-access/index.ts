import { preflight } from '../_shared/cors.ts'
import { apiError, json, methodNotAllowed } from '../_shared/http.ts'
import { clientKey, evaluateAccess, TOKEN_HEADER } from '../_shared/prelaunch.ts'

// POST {}                       -> { enabled, valid }   (valid = the x-prelaunch-token header is acceptable)
// POST { "password": "..." }    -> { enabled, valid, token, expiresAt } | 401 | 429
// Never logs the password or the token.
Deno.serve(async (request) => {
  const optionsResponse = preflight(request)
  if (optionsResponse) return optionsResponse
  if (request.method !== 'POST') return methodNotAllowed()

  try {
    const body = await request.json().catch(() => ({})) as { password?: unknown }
    const result = await evaluateAccess({
      password: typeof body?.password === 'string' ? body.password.slice(0, 200) : null,
      token: request.headers.get(TOKEN_HEADER),
      client: clientKey(request),
    })
    if (result.status === 401) console.warn(JSON.stringify({ event: 'prelaunch-password-rejected' }))
    return json(result.body, result.status, result.status === 429 ? { 'Retry-After': String(result.body.retryAfterSeconds) } : {})
  } catch (error) {
    console.error(JSON.stringify({ event: 'prelaunch-access-failed', message: error instanceof Error ? error.message : 'unknown' }))
    return apiError('INTERNAL_ERROR', 'Přístup je dočasně nedostupný.', 500)
  }
})
