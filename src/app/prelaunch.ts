// Client side of the temporary pre-launch gate. The password is only ever sent to the server (Edge Function
// `prelaunch-access`); only the short-lived signed token it returns is kept here.
const STORAGE_KEY = 'tumbao:prelaunch-token'

export const getPrelaunchToken = () => localStorage.getItem(STORAGE_KEY)
export const clearPrelaunchToken = () => localStorage.removeItem(STORAGE_KEY)

export type GateStatus = { enabled: boolean; valid: boolean }
export class PrelaunchError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

async function call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = import.meta.env.VITE_SUPABASE_URL as string
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string
  const token = getPrelaunchToken()
  const response = await fetch(`${url}/functions/v1/prelaunch-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey, ...(token ? { 'x-prelaunch-token': token } : {}) },
    body: JSON.stringify(body),
  })
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) throw new PrelaunchError(String(data.code ?? 'REQUEST_FAILED'), String(data.message ?? 'Požadavek se nezdařil.'))
  return data
}

export async function fetchGateStatus(): Promise<GateStatus> {
  const data = await call({})
  return { enabled: data.enabled === true, valid: data.valid === true }
}

export async function submitPrelaunchPassword(password: string): Promise<void> {
  const data = await call({ password })
  if (typeof data.token !== 'string') throw new PrelaunchError('REQUEST_FAILED', 'Přihlášení se nezdařilo.')
  localStorage.setItem(STORAGE_KEY, data.token)
}