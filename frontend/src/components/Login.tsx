/** Login screen, shown when the deployment requires a session. */
import { useState, type FormEvent } from 'react'
import { KeyRound, Loader2 } from 'lucide-react'
import { api } from '../lib/api'
import type { SessionUser } from '../lib/types'
import { Logo } from './Shell'

export function Login({ onLogin }: { onLogin: (user: SessionUser) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true); setError('')
    try { const r = await api.login(username.trim(), password); onLogin(r.user) } catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }
  return (
    <div className="flex h-full items-center justify-center bg-bg p-4">
      <form onSubmit={submit} className="panel w-[360px] space-y-4 p-6">
        <div className="flex items-center gap-3"><Logo size={34} /><div><div className="text-sm font-semibold">ARCADIA</div><div className="text-[11px] text-fg-3">Sign in to the command centre</div></div></div>
        <label className="block text-xs text-fg-2">Username
          <input className="mt-1 w-full rounded-md border border-line-2 bg-bg px-3 py-2 text-sm text-fg outline-none focus:border-leaf" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="block text-xs text-fg-2">Password
          <input className="mt-1 w-full rounded-md border border-line-2 bg-bg px-3 py-2 text-sm text-fg outline-none focus:border-leaf" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="text-xs text-alert" role="alert">{error}</p>}
        <button className="btn btn-solid w-full" disabled={busy || !username || !password}>{busy ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}Sign in</button>
        <p className="text-[11px] text-fg-3">Demo sign-in: <span className="mono">Admin</span> / <span className="mono">@dm1n</span> (ARCADIA_ADMIN_USER / ARCADIA_ADMIN_PASSWORD in <span className="mono">.env</span>; add accounts in Alerts → Users).</p>
      </form>
    </div>
  )
}
