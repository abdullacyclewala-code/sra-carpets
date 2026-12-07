import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Delete } from 'lucide-react'
import { db, ensureSystemBootstrap } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { loadSessionForStaff } from '../components/PinSwitchModal'
import { readStoredSession } from '../lib/session'
import type { StaffMember } from '../types/domain'

/**
 * Sign in.
 *
 * A counter device is shared, so the fast path is a four-digit PIN typed on a
 * big keypad — no keyboard, no email, no scrolling. The splash carries the shop
 * name because this is the screen customers see most often.
 */

export function Login() {
  const navigate = useNavigate()
  const settings = useAppStore((s) => s.settings)
  const setSession = useAppStore((s) => s.setSession)
  const [staffList, setStaffList] = useState<StaffMember[]>([])
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [shake, setShake] = useState(false)

  useEffect(() => {
    void (async () => {
      await ensureSystemBootstrap()
      const all = await db.staff_members.toArray()
      setStaffList(all.filter((s) => s.is_active))

      // A counter device keeps its session across refreshes and restarts.
      const stored = readStoredSession()
      const previous = stored ? all.find((s) => s.id === stored.staff_id && s.is_active) : null
      if (previous) {
        const session = await loadSessionForStaff(previous)
        if (stored?.location_id) {
          const chosen = session.locations.find((l) => l.id === stored.location_id)
          if (chosen) session.location = chosen
        }
        setSession(session)
        return
      }
      setLoading(false)
    })()
  }, [setSession])

  async function signIn(member: StaffMember) {
    const session = await loadSessionForStaff(member)
    setSession(session)
    navigate('/')
  }

  function press(digit: string) {
    setError(null)
    if (pin.length >= 4) return
    const next = pin + digit
    setPin(next)
    if (next.length === 4) {
      const match = staffList.find((s) => s.pin_code === next)
      if (match) {
        void signIn(match)
      } else {
        setShake(true)
        setError('Wrong PIN, try again')
        setTimeout(() => {
          setPin('')
          setShake(false)
        }, 450)
      }
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#0B1E35] via-[#081627] to-[#050F1C] flex flex-col relative overflow-hidden">
      {/* soft glow */}
      <div className="absolute -top-24 -right-16 w-64 h-64 rounded-full bg-accent/10 blur-3xl pointer-events-none" />
      <div className="absolute bottom-0 -left-20 w-56 h-56 rounded-full bg-[#2b6fa8]/10 blur-3xl pointer-events-none" />

      <div className="flex-1 flex flex-col items-center justify-center px-6 py-8 relative">
        {/* mark */}
        <div className="w-[104px] h-[104px] rounded-[28px] bg-gradient-to-br from-[#18406E] to-[#0D2544] border border-accent/25 flex items-center justify-center mb-5 shadow-2xl shadow-black/40">
          <div className="text-center leading-none">
            <div className="text-[27px] font-black tracking-tight text-accent">SRA</div>
            <div className="text-[8.5px] font-bold tracking-[0.34em] text-ink/70 mt-1">CARPETS</div>
          </div>
        </div>

        <h1 className="text-[26px] font-bold text-ink tracking-tight text-center leading-tight">
          {settings.business_name || 'SRA Carpets'}
        </h1>
        <p className="text-[12.5px] text-accent/90 tracking-[0.16em] uppercase font-semibold mt-1.5 text-center">
          Grow · Manage · Analyze
        </p>
        <div className="w-10 h-px bg-ink/15 my-5" />

        {loading ? (
          <div className="text-[13px] text-muted py-6">Preparing your workspace…</div>
        ) : (
          <>
            <div className="text-[12px] text-muted mb-4">Enter your 4-digit PIN</div>

            {/* dots */}
            <div className={'flex gap-3.5 mb-2 ' + (shake ? 'animate-[shake_380ms_ease-in-out]' : '')}>
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className={
                    'w-3.5 h-3.5 rounded-full transition-all ' +
                    (i < pin.length ? 'bg-accent scale-110' : 'bg-ink/15')
                  }
                />
              ))}
            </div>

            <div className="h-5 mb-1">
              {error ? <div className="text-[11.5px] text-danger">{error}</div> : null}
            </div>

            {/* keypad */}
            <div className="grid grid-cols-3 gap-2.5 w-full max-w-[268px]">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
                <button
                  key={d}
                  onClick={() => press(d)}
                  className="h-[58px] rounded-2xl bg-white/[0.055] border border-white/[0.07] text-[21px] font-semibold text-ink active:bg-accent/20 active:scale-[0.96] transition"
                >
                  {d}
                </button>
              ))}
              <div />
              <button
                onClick={() => press('0')}
                className="h-[58px] rounded-2xl bg-white/[0.055] border border-white/[0.07] text-[21px] font-semibold text-ink active:bg-accent/20 active:scale-[0.96] transition"
              >
                0
              </button>
              <button
                onClick={() => setPin((p) => p.slice(0, -1))}
                className="h-[58px] rounded-2xl flex items-center justify-center text-muted active:bg-white/5 transition"
                aria-label="Delete"
              >
                <Delete size={21} />
              </button>
            </div>

            <button
              className="mt-5 inline-flex items-center gap-1.5 text-[12.5px] text-muted hover:text-accent transition"
              onClick={() => setPin('')}
            >
              First time? The owner PIN is <strong className="text-accent">0000</strong>
            </button>
          </>
        )}
      </div>

      <div className="px-6 pb-7 text-center relative">
        <div className="text-[10.5px] text-muted/60 tracking-wide">
          Works offline · Records sync when connected
        </div>
      </div>
    </div>
  )
}
