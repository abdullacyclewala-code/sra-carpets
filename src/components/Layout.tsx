import { useNavigate, NavLink, Outlet, useLocation } from 'react-router-dom'
import { useEffect, useState } from 'react'
import {
  House,
  ReceiptText,
  Boxes,
  Users,
  LayoutGrid,
  Store,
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
} from 'lucide-react'
import { useLiveQuery } from 'dexie-react-hooks'
import { clsx } from 'clsx'
import { useAppStore } from '../store/appStore'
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
  { to: '/sales/new', label: 'New bill', icon: ReceiptText, hint: 'Ring up a sale' },
  { to: '/credit', label: 'Credit book', icon: Landmark, hint: 'Regulars who pay later' },
  { to: '/consignment', label: 'Counter stock', icon: Store, hint: 'Goods out at front counters' },
  { to: '/purchases', label: 'Purchases', icon: Truck, hint: 'Goods coming in', ownerOnly: true },
  { to: '/reports', label: 'Reports', icon: BarChart3, hint: 'How the shop is doing' },
  { to: '/staff', label: 'Staff & approvals', icon: UserCog, hint: 'People and permissions', ownerOnly: true },
  { to: '/sync', label: 'Cloud & backup', icon: RefreshCw, hint: 'Every device in step' },
  { to: '/settings', label: 'Settings', icon: Settings, hint: 'Shop details', ownerOnly: true },
] as const

export function Layout() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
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
    () => db.sync_outbox.where('status').anyOf('pending', 'failed').count(),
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

  // these screens carry a sticky save bar of their own
  const hasActionBar = /^\/sales\/new|^\/inventory\/bulk/.test(path)

  // close the sheet whenever the route changes
  useEffect(() => {
    setSheetOpen(false)
  }, [path])

  function signOut() {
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
        <header className="sticky top-0 z-20 bg-page border-b border-line px-4 lg:px-7 py-3 flex items-center gap-3 no-print safe-top">
          <div className="lg:hidden min-w-0">
            <div className="text-[11px] text-muted leading-none">{settings.business_name}</div>
            <div className="text-[15px] font-bold text-ink truncate leading-tight mt-0.5">
              {location?.name ?? 'Main Shop'}
            </div>
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            <StatusPill online={effectiveOnline} pending={pendingCount ?? 0} conflicts={conflictCount ?? 0} />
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

      {/* ---------- floating new-bill button ----------
          Screens with their own sticky action bar (a bill being built, a bulk
          entry) set that bar 84px up, so the button steps out of the way. */}
      {!hasActionBar ? (
        <button
          onClick={() => navigate('/sales/new')}
          className="lg:hidden fixed right-4 bottom-[82px] z-30 h-[52px] pl-4 pr-5 rounded-full bg-accent text-[#14243a] font-bold text-[14.5px] shadow-xl shadow-black/60 ring-4 ring-page flex items-center gap-2 active:scale-95 transition no-print"
          aria-label="New bill"
        >
          <Plus size={20} strokeWidth={2.6} /> Bill
        </button>
      ) : null}

      {/* ---------- bottom tabs ---------- */}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-navy-deep/98 backdrop-blur border-t border-line safe-bottom no-print">
        <div className="grid grid-cols-5">
          {TABS.map((t) => {
            const active = t.end ? path === t.to : path.startsWith(t.to)
            return (
              <NavLink
                key={t.to}
                to={t.to}
                className={clsx(
                  'flex flex-col items-center justify-center gap-1 py-2.5 min-h-[60px] transition-colors',
                  active ? 'text-accent' : 'text-muted'
                )}
              >
                <t.icon size={21} strokeWidth={active ? 2.4 : 1.9} />
                <span className="text-[10.5px] font-semibold">{t.label}</span>
              </NavLink>
            )
          })}
          <button
            onClick={() => setSheetOpen(true)}
            className={clsx(
              'flex flex-col items-center justify-center gap-1 py-2.5 min-h-[60px] transition-colors',
              sheetOpen ? 'text-accent' : 'text-muted'
            )}
          >
            <LayoutGrid size={21} strokeWidth={1.9} />
            <span className="text-[10.5px] font-semibold">More</span>
          </button>
        </div>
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
      <span className="badge badge-warning" title="Saved here, waiting to reach the cloud">
        <Cloud size={12} /> {pending} waiting
      </span>
    )
  }
  return (
    <span className="badge badge-success" title="Everything is backed up">
      <Wifi size={12} /> Saved
    </span>
  )
}
