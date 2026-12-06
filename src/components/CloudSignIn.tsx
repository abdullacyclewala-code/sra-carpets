import { useEffect, useState } from 'react'
import { supabase } from '../services/syncEngine'
import { ErrorNote } from './ui'

/**
 * The sync engine authenticates with Supabase Auth before it will push
 * anything: `runSync` calls `auth.getSession()` and quietly stops when there is
 * no session. Without this panel there was no way to ever create one, so the
 * outbox stayed full forever.
 */
export function CloudSignIn({ onSignedIn }: { onSignedIn?: () => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signedInAs, setSignedInAs] = useState<string | null>(null)

  useEffect(() => {
    if (!supabase) return
    void supabase.auth.getSession().then(({ data }) => {
      setSignedInAs(data.session?.user.email ?? null)
    })
  }, [])

  if (!supabase) {
    return (
      <div className="text-[12.5px] text-muted">
        Cloud keys are not in this build. Set <code className="bg-panel px-1">VITE_SUPABASE_URL</code> and{' '}
        <code className="bg-panel px-1">VITE_SUPABASE_ANON_KEY</code>, then rebuild. Everything still works offline on this device.
      </div>
    )
  }

  if (signedInAs) {
    return (
      <div className="text-[12.5px] space-y-2">
        <div className="flex justify-between">
          <span className="text-muted">Signed in</span>
          <span className="font-medium">{signedInAs}</span>
        </div>
        <button
          className="btn btn-secondary w-full"
          onClick={() => {
            void (async () => {
              await supabase!.auth.signOut()
              setSignedInAs(null)
            })()
          }}
        >
          Sign out of cloud
        </button>
      </div>
    )
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        setError(null)
        setBusy(true)
        void (async () => {
          try {
            const { data, error: authError } = await supabase!.auth.signInWithPassword({ email, password })
            if (authError) throw new Error(authError.message)
            setSignedInAs(data.user?.email ?? email)
            setPassword('')
            onSignedIn?.()
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not sign in to the cloud.')
          } finally {
            setBusy(false)
          }
        })()
      }}
    >
      <p className="text-[12px] text-muted">
        Sign in with the owner's cloud account so this device can push its queue. The PIN login on this device is separate — this is
        what authorises the cloud.
      </p>
      <div>
        <label className="label">Email</label>
        <input
          className="field"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </div>
      <div>
        <label className="label">Password</label>
        <input
          className="field"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      <ErrorNote message={error} />
      <button className="btn btn-primary w-full" disabled={busy} type="submit">
        {busy ? 'Signing in…' : 'Connect this device'}
      </button>
    </form>
  )
}
