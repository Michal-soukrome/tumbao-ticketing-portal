import { useEffect, useState, type FormEvent, type PropsWithChildren } from 'react'
import { releaseAnalytics } from '../analytics/analytics'
import { clearPrelaunchToken, fetchGateStatus, PrelaunchError, submitPrelaunchPassword } from '../app/prelaunch'
import { Button, Card, Input, Notice } from './ui'

// Shown before the application while the server-side PRELAUNCH_PASSWORD secret is set. The server decides;
// if the status check itself fails the app is rendered and the APIs (which enforce the gate) answer instead.
export function PrelaunchGate({ children, skip = false }: PropsWithChildren<{ skip?: boolean }>) {
  const [state, setState] = useState<'checking' | 'open' | 'locked'>(skip ? 'open' : 'checking')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (skip) return
    let active = true
    fetchGateStatus()
      .then((status) => {
        // Pre-launch / sandbox traffic (gate on) is never reported; the gate switching off marks real traffic.
        if (!status.enabled) releaseAnalytics()
        if (active) setState(status.enabled && !status.valid ? 'locked' : 'open')
      })
      .catch(() => { if (active) setState('open') })
    return () => { active = false }
  }, [skip])

  if (state === 'checking') return null
  if (state === 'open') return <>{children}</>

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await submitPrelaunchPassword(password)
      setState('open')
    } catch (failure) {
      clearPrelaunchToken()
      setPassword('')
      setError(failure instanceof PrelaunchError && failure.code === 'PRELAUNCH_RATE_LIMITED'
        ? failure.message
        : failure instanceof PrelaunchError && failure.code === 'PRELAUNCH_PASSWORD_INVALID'
          ? 'Nesprávné heslo.'
          : 'Přihlášení se nezdařilo. Zkuste to prosím znovu.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-sm px-4 py-16">
      <Card className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="mb-2 text-2xl font-bold text-slate-900">Prodej zatím není otevřen</h1>
        <p className="mb-4 text-sm text-slate-600">Zadejte přístupové heslo pro předprodejní testování.</p>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <Input
            className="rounded-full border border-slate-300 px-4 py-2.5 text-sm"
            type="password"
            placeholder="Přístupové heslo"
            aria-label="Přístupové heslo"
            data-testid="prelaunch-password"
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          {error ? (
            <Notice className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</Notice>
          ) : null}
          <Button
            className="rounded-full bg-primary px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary"
            type="submit"
            data-testid="prelaunch-submit"
            disabled={busy}
          >
            Vstoupit
          </Button>
        </form>
      </Card>
    </div>
  )
}