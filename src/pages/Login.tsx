import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { db, ensureSystemBootstrap } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { loadSessionForStaff } from '../components/PinSwitchModal'
import { ErrorNote } from '../components/ui'
import { isCloudConfigured } from '../lib/network'
import { readStoredSession } from '../lib/session'
import type { StaffMember } from '../types/domain'

export function Login() {
  const navigate = useNavigate()
  const settings = useAppStore((s) => s.settings)
  const setSession = useAppStore((s) => s.setSession)
  const [staffList, setStaffList] = useState<StaffMember[]>([])
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    void (async () => {
      await ensureSystemBootstrap()
      const all = await db.staff_members.toArray()
      setStaffList(all.filter((s) => s.is_active))

      // A counter device keeps its session across refreshes and restarts.
      // If the person was disabled or removed since, we drop back to the PIN screen.
      const stored = readStoredSession()
      const previous = stored ? all.find((s) => s.id === stored.staff_id && s.is_active) : null
      if (previous) {
        const session = await loadSessionForStaff(previous)
        if (stored?.location_id) {
          const chosen = session.locations.find((l) => l.id === stored.location_id)
          if (chosen) session.location = chosen
        }
        // No redirect: the router re-renders against the URL that was requested,
        // so a refresh on /sales/new lands back on /sales/new.
        setSession(session)
        return
      }
      setLoading(false)
    })()
  }, [setSession])

  async function signIn(member: StaffMember) {
    setError(null)
    const session = await loadSessionForStaff(member)
    setSession(session)
    const roleLabel = member.role === 'owner' ? 'Owner' : 'Counter employee'
    const name = member.full_name.trim()
    useAppStore.getState().toast(
      'success',
      name.toLowerCase() === roleLabel.toLowerCase()
        ? `Signed in as ${roleLabel}.`
        : `Signed in as ${name} (${roleLabel}).`
    )
    navigate('/')
  }

  async function tryPin() {
    setError(null)
    if (!/^\d{4}$/.test(pin)) {
      setError('Enter the 4-digit PIN.')
      return
    }
    const match = staffList.find((s) => s.pin_code === pin)
    if (!match) {
      setError('That PIN did not match an active account.')
      return
    }
    await signIn(match)
  }

  return (
    <div className="min-h-screen bg-page flex items-center justify-center px-4">
      <div className="w-full max-w-[420px]">
        <div className="text-center mb-5">
          <div className="text-accent text-[11px] font-bold tracking-[0.22em] uppercase">SRA Carpets</div>
          <h1 className="text-[22px] font-bold text-navy mt-1 leading-tight">{settings.business_name || 'Business Management'}</h1>
          <p className="text-[12.5px] text-muted mt-1">
            {settings.tagline || 'Carpets · Doormats · Runners'}
          </p>
        </div>

        <div className="card p-5">
          {loading ? (
            <div className="py-8 text-center text-[13px] text-muted">Preparing your workspace…</div>
          ) : (
            <>
              <div className="label">Quick switch with PIN</div>
              <input
                className="field text-center text-[22px] tracking-[0.45em] mb-2"
                inputMode="numeric"
                autoFocus
                maxLength={4}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void tryPin()
                }}
                placeholder="••••"
              />
              <ErrorNote message={error} />
              <button className="btn btn-primary w-full mt-2" onClick={() => void tryPin()}>
                Sign in
              </button>

              <div className="flex items-center gap-2 my-4">
                <div className="flex-1 h-px bg-line" />
                <span className="text-[11px] text-muted">or</span>
                <div className="flex-1 h-px bg-line" />
              </div>

              <button className="btn btn-secondary w-full" onClick={() => setShowAll((s) => !s)}>
                {showAll ? 'Hide accounts' : 'Choose an account'}
              </button>

              {showAll ? (
                <div className="mt-2 border border-line rounded-[3px] divide-y divide-[#eceff2]">
                  {staffList.map((s) => (
                    <button key={s.id} className="w-full text-left px-3 py-2 hover:bg-panel" onClick={() => void signIn(s)}>
                      <div className="text-[13px] font-semibold text-ink">{s.full_name}</div>
                      <div className="text-[11px] text-muted">{s.role === 'owner' ? 'Owner — full access' : 'Counter employee'}</div>
                    </button>
                  ))}
                </div>
              ) : null}

              <p className="text-[11px] text-muted mt-4 leading-relaxed">
                Fresh install: the owner account PIN is <strong className="text-ink">0000</strong>. Change it in Settings → Owner PIN.
                Everything works fully offline on this device. {isCloudConfigured() ? 'Cloud sync is connected.' : 'Connect Supabase in Settings to enable cloud sync.'}
              </p>
            </>
          )}
        </div>

        <div className="text-center text-[11px] text-muted mt-4">
          Main shop + external counters · Offline-first · v2.3
        </div>
      </div>
    </div>
  )
}
