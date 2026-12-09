import { useNavigate, NavLink, Outlet, useLocation } from 'react-router-dom'
import { useEffect, useState } from 'react'
import {
  House,
  ReceiptText,
  Zap,
  TrendingUp,
  PackagePlus,
  Boxes,
  Users,
  LayoutGrid,
  Store,
  IndianRupee,
  Settings,
  BarChart3,
  RefreshCw,
  UserCog,
  Truck,
  Landmark,
  LogOut,
  X,
  Wifi,
  WifiOff,
  Plus,
  CloudOff,
  Cloud,
  ShieldCheck,
  Wallet,
} from 'lucide-react'
import { useLiveQuery } from 'dexie-react-hooks'
import { clsx } from 'clsx'
import { useAppStore } from '../store/appStore'
import { supabase } from '../services/syncEngine'
import { writeStoredSession } from '../lib/session'
import { db } from '../db/dexie'
import { Toasts } from './ui'
import { isCloudConfigured } from '../lib/network'
import { runSync } from '../services/syncEngine'
import { PinSwitchModal } from './PinSwitchModal'

/**
 * Phone-first shell.
 *
 * A counter is held in one hand, so the app puts the five things done all day
 * at thumb height: Home, Bills, Stock, Parties and a sheet of everything else.
 * On a wide screen the same items sit in a rail on the left and the bottom bar
 * disappears — no separate layout to keep in sync.
 */

const TABS: Array<{ to: string; label: string; icon: typeof House; end?: boolean }> = [
  { to: '/', label: 'Home', icon: House, end: true },
  { to: '/sales', label: 'Bills', icon: ReceiptText },
  { to: '/inventory', label: 'Stock', icon: Boxes },
  { to: '/customers', label: 'Parties', icon: Users },
] as const

/** Everything that does not earn a tab lives here. */
const MORE = [
  { to: '/quick', label: 'Quick bill', icon: Zap, hint: 'Goods not in stock yet' },
  { to: '/quick/stock', label: 'Waiting for stock', icon: PackagePlus, hint: 'Pieces to add after a quick bill' },
  { to: '/sales/new', label: 'New bill', icon: ReceiptText, hint: 'Ring up a sale' },
  { to: '/credit', label: 'Credit book', icon: Landmark, hint: 'Regulars who pay later' },
  { to: '/transfer', label: 'Send to counter', icon: Store, hint: 'Move goods from the shop to a counter', ownerOnly: true },
  { to: '/counter', label: 'Counter', icon: IndianRupee, hint: 'Payment received, profit % for the day', ownerOnly: true },
  { to: '/consignment', label: 'Counter stock (old)', icon: Store, hint: 'Goods out at front counters', ownerOnly: true },
  { to: '/counter-day', label: 'Counter day (old)', icon: IndianRupee, hint: 'Sold, his profit, payment', ownerOnly: true },
  { to: '/purchases', label: 'Purchases', icon: Truck, hint: 'Goods coming in', ownerOnly: true },
  { to: '/profit', label: 'Profit', icon: TrendingUp, hint: 'What each bill made', ownerOnly: true },
  { to: '/reports', label: 'Reports', icon: BarChart3, hint: 'How the shop is doing' },
  { to: '/staff', label: 'Staff & approvals', icon: UserCog, hint: 'People and permissions', ownerOnly: true },
  { to: '/sync', label: 'Cloud & backup', icon: RefreshCw, hint: 'Every device in step' },
  { to: '/opening', label: 'Opening balances', icon: Wallet, hint: 'Set your cash, GPay and stock once', ownerOnly: true },
  { to: '/settings', label: 'Settings', icon: Settings, hint: 'Shop details', ownerOnly: true },
] as const

export function Layout() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const setLocation = useAppStore((s) => s.setLocation)
  const locations = useAppStore((s) => s.accessibleLocations)
  const settings = useAppStore((s) => s.settings)
  const online = useAppStore((s) => s.online)
  const simulatedOffline = useAppStore((s) => s.simulatedOffline)
  const setSession = useAppStore((s) => s.setSession)
  const navigate = useNavigate()
  const path = useLocation().pathname

  const [sheetOpen, setSheetOpen] = useState(false)
  const [pinOpen, setPinOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const pendingCount = useLiveQuery(
    () => db.sync_outbox.where('status').anyOf('pending', 'failed', 'processing').count(),
    [],
    0
  )
  const conflictCount = useLiveQuery(
    () => db.sync_conflicts.where('resolution_status').equals('needs_review').count(),
    [],
    0
  )

  const effectiveOnline = online && !simulatedOffline
  const isOwner = staff?.role === 'owner'
  const moreItems = MORE.filter((m) => !('ownerOnly' in m) || !m.ownerOnly || isOwner)


  // close the sheet whenever the route changes
  useEffect(() => {
    setSheetOpen(false)
  }, [path])

  function signOut() {
    // clears the saved session as well as the screen, so handing the phone to
    // a counter employee actually asks for their PIN
    writeStoredSession(null, null)
    setSession(null as never)
    navigate('/login')
  }

  async function handleSync() {
    setSyncing(true)
    try {
      const res = await runSync()
      const bits: string[] = []
      if (res.synced > 0) bits.push(`sent ${res.synced}`)
      if ((res.pulled ?? 0) > 0) bits.push(`received ${res.pulled}`)
      useAppStore
        .getState()
        .toast(bits.length ? 'success' : 'info', bits.length ? `Sync complete — ${bits.join(', ')}.` : 'Everything is up to date.')
    } catch {
      useAppStore.getState().toast('error', 'Sync failed — nothing was lost, records stay on this device.')
    } finally {
      setSyncing(false)
    }
  }

  const initials = (staff?.full_name ?? '?')
    .split(' ')
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

  return (
    <div className="flex min-h-screen bg-page">
      {/* ---------- rail for wide screens ---------- */}
      <aside className="hidden lg:flex w-[248px] shrink-0 flex-col bg-navy-deep border-r border-line sticky top-0 h-screen no-print">
        <div className="px-5 py-5">
          <div className="text-[10px] font-bold tracking-[0.3em] text-accent uppercase">SRA</div>
          <div className="text-[19px] font-bold text-ink tracking-tight leading-tight">Carpets</div>
          <div className="text-[11px] text-muted mt-1">{settings.business_name}</div>
        </div>

        <nav className="flex-1 px-3 space-y-0.5 overflow-y-auto">
          {TABS.map((t) => (
            <NavLink key={t.to} to={t.to} end={t.end === true} className="nav-link">
              <t.icon size={18} /> {t.label}
            </NavLink>
          ))}
          <div className="pt-3 pb-1 px-3 text-[10px] font-bold uppercase tracking-[0.16em] text-muted/70">
            More
          </div>
          {moreItems.map((m) => (
            <NavLink key={m.to} to={m.to} className="nav-link">
              <m.icon size={18} /> {m.label}
            </NavLink>
          ))}
        </nav>

        <div className="px-3 py-3 border-t border-line space-y-2">
          <button
            onClick={() => setPinOpen(true)}
            className="w-full flex items-center gap-2 px-2 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-left"
          >
            <div className="w-8 h-8 rounded-full bg-accent text-[#14243a] flex items-center justify-center text-[11px] font-bold shrink-0">
              {initials}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-ink text-[13px] font-semibold truncate">{staff?.full_name ?? 'Not signed in'}</div>
              <div className="text-[11px] text-muted capitalize">{isOwner ? 'Owner' : 'Counter'}</div>
            </div>
            <ShieldCheck size={14} className="text-muted" />
          </button>
          <button onClick={signOut} className="w-full flex items-center gap-2 px-2 py-1.5 text-[12px] text-muted hover:text-ink">
            <LogOut size={13} /> Sign out
          </button>
        </div>
      </aside>

      {/* ---------- content ---------- */}
      <div className="flex-1 min-w-0 flex flex-col pb-[190px] lg:pb-0">
        <CloudBanner />
        <header className="sticky top-0 z-20 bg-page border-b border-line px-4 lg:px-7 py-3 flex items-center gap-3 no-print safe-top">
          <div className="min-w-0">
            <div className="text-[11px] text-muted leading-none">{settings.business_name}</div>
            {/* One person may bill at the shop or at a counter. Tapping the
                place switches it, so a customer brought to the shop can still
                have the bill put through the counter that sent them. */}
            {locations.length > 1 ? (
              <select
                className="bg-transparent text-[15px] font-bold text-ink leading-tight mt-0.5 -ml-0.5 max-w-[190px] cursor-pointer"
                value={location?.id ?? ''}
                onChange={(e) => {
                  const next = locations.find((l) => l.id === e.target.value)
                  if (next) setLocation(next)
                }}
                aria-label="Where am I billing"
              >
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            ) : (
              <div className="text-[15px] font-bold text-ink truncate leading-tight mt-0.5">
                {location?.name ?? 'Main Shop'}
              </div>
            )}
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <StatusPill online={effectiveOnline} pending={pendingCount ?? 0} conflicts={conflictCount ?? 0} />
            <button
              className="lg:hidden w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95 transition"
              onClick={() => setSheetOpen(true)}
              aria-label="More options"
            >
              <LayoutGrid size={17} />
            </button>
            <button
              className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95 transition"
              onClick={() => void handleSync()}
              disabled={syncing}
              aria-label="Sync now"
            >
              <RefreshCw size={16} className={syncing ? 'animate-spin' : ''} />
            </button>
          </div>
        </header>

        <main className="flex-1 px-4 lg:px-7 py-4 min-w-0">
          <Outlet />
        </main>
      </div>


      {/* ---------- bottom tabs ---------- */}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-navy-deep border-t border-line safe-bottom no-print">
        <div className="grid grid-cols-5">
          {[TABS[0], TABS[1]].map((t) => (
            <TabButton key={t.to} to={t.to} label={t.label} icon={t.icon} active={t.end ? path === t.to : path.startsWith(t.to)} />
          ))}
          {/* the middle slot is the raised bill button */}
          <div aria-hidden />
          {[TABS[2], TABS[3]].map((t) => (
            <TabButton key={t.to} to={t.to} label={t.label} icon={t.icon} active={path.startsWith(t.to)} />
          ))}
        </div>

        {/* the one action performed all day, raised into the bar itself */}
        <button
          onClick={() => navigate('/sales/new')}
          className="absolute left-1/2 -translate-x-1/2 -top-5 w-[58px] h-[58px] rounded-full bg-accent text-[#14243a] shadow-lg shadow-black/50 ring-4 ring-navy-deep flex items-center justify-center active:scale-95 transition no-print"
          aria-label="New bill"
        >
          <Plus size={28} strokeWidth={2.8} />
        </button>
      </nav>

      {/* ---------- more sheet ---------- */}
      {sheetOpen ? (
        <div className="fixed inset-0 z-40 lg:hidden no-print">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setSheetOpen(false)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line safe-bottom animate-[slideUp_180ms_ease-out]">
            <div className="flex items-center justify-between px-5 pt-4 pb-2">
              <div>
                <div className="text-[16px] font-bold text-ink">{staff?.full_name ?? 'Menu'}</div>
                <div className="text-[11.5px] text-muted capitalize">{isOwner ? 'Owner — full access' : 'Counter employee'}</div>
              </div>
              <button
                className="w-9 h-9 rounded-full bg-panel flex items-center justify-center text-muted"
                onClick={() => setSheetOpen(false)}
                aria-label="Close"
              >
                <X size={17} />
              </button>
            </div>
            <div className="px-3 pb-3 grid grid-cols-2 gap-2 max-h-[62vh] overflow-y-auto">
              {moreItems.map((m) => (
                <NavLink
                  key={m.to}
                  to={m.to}
                  className="raised p-3.5 flex flex-col gap-1 active:scale-[0.98] transition"
                >
                  <m.icon size={19} className="text-accent" />
                  <span className="text-[13.5px] font-semibold text-ink leading-tight">{m.label}</span>
                  <span className="text-[10.5px] text-muted leading-tight">{m.hint}</span>
                </NavLink>
              ))}
            </div>
            <div className="px-3 pb-4 flex gap-2">
              <button className="btn btn-secondary flex-1" onClick={() => setPinOpen(true)}>
                <ShieldCheck size={15} /> Switch user
              </button>
              <button className="btn btn-secondary" onClick={signOut} aria-label="Sign out">
                <LogOut size={15} />
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pinOpen ? <PinSwitchModal open={pinOpen} onClose={() => setPinOpen(false)} /> : null}
      <Toasts />
      {!isCloudConfigured() ? (
        <div className="fixed bottom-[86px] lg:bottom-4 left-1/2 -translate-x-1/2 z-20 badge badge-warning no-print hidden">
          <CloudOff size={12} /> Local only — connect the cloud in More → Cloud
        </div>
      ) : null}
    </div>
  )
}

/**
 * The phone can only share a book with the other phones while it is signed in.
 * A counter will never go hunting through tabs to discover that, so say it on
 * the screen the shop actually opens, and let them sign in right there.
 */
function CloudBanner() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const toast = useAppStore((s) => s.toast)

  useEffect(() => {
    if (!supabase) return
    let alive = true
    void supabase.auth.getSession().then(({ data }) => {
      if (alive) setSignedIn(Boolean(data.session))
    })
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => {
      if (alive) setSignedIn(Boolean(session))
    })
    return () => {
      alive = false
      sub.subscription.unsubscribe()
    }
  }, [])

  const problem = useAppStore((st) => st.syncProblem)
  const needsSignIn = problem?.kind === 'signin'

  if (!supabase) return null
  if (signedIn === null) return null
  if (signedIn && !needsSignIn) return null

  async function signIn() {
    if (!supabase) return
    setBusy(true)
    setErr(null)
    try {
      const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
      if (error) throw new Error(error.message)
      toast('success', 'Connected. This phone now shares the shop with every other phone.')
      setOpen(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not sign in.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="no-print bg-warning/15 border-b border-warning/40 px-4 lg:px-7 py-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[12.5px] font-semibold text-ink">
          This phone is working alone — changes here will not reach the other phones.
        </span>
        <button className="btn btn-primary !min-h-0 !py-1.5 !px-3 text-[12px]" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide' : 'Connect it'}
        </button>
      </div>
      {open ? (
        <div className="mt-2 grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
          <div>
            <label className="label">Email</label>
            <input
              className="field"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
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
            />
          </div>
          <button className="btn btn-primary" disabled={busy} onClick={() => void signIn()}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
          {err ? <div className="text-[12px] text-danger sm:col-span-3">{err}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function StatusPill({ online, pending, conflicts }: { online: boolean; pending: number; conflicts: number }) {
  if (conflicts > 0) {
    return (
      <NavLink to="/sync" className="badge badge-danger">
        {conflicts} need review
      </NavLink>
    )
  }
  if (!online) {
    return (
      <span className="badge badge-warning">
        <WifiOff size={12} /> Offline
      </span>
    )
  }
  if (pending > 0) {
    return (
      <span className="badge badge-warning" title="Saved on this phone. It goes to the cloud by itself in a few seconds - tap to send now.">
        <Cloud size={12} /> {pending} sending…
      </span>
    )
  }
  return (
    <span className="badge badge-success" title="Everything is backed up">
      <Wifi size={12} /> Saved
    </span>
  )
}

function TabButton({
  to,
  label,
  icon: Icon,
  active,
}: {
  to: string
  label: string
  icon: typeof House
  active: boolean
}) {
  return (
    <NavLink
      to={to}
      className={clsx(
        'flex flex-col items-center justify-center gap-1 py-2.5 min-h-[62px] transition-colors',
        active ? 'text-accent' : 'text-muted'
      )}
    >
      <Icon size={21} strokeWidth={active ? 2.4 : 1.9} />
      <span className="text-[10.5px] font-semibold">{label}</span>
    </NavLink>
  )
}
