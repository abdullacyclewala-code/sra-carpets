import { useEffect, useState } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard,
  ReceiptText,
  Boxes,
  Users,
  Truck,
  Landmark,
  MapPin,
  BarChart3,
  UserCog,
  Settings,
  RefreshCw,
  Wifi,
  WifiOff,
  LogOut,
  Menu,
  X,
  ShieldCheck,
  Bell,
} from 'lucide-react'
import { useAppStore } from '../store/appStore'
import { db } from '../db/dexie'
import { useLiveQuery } from 'dexie-react-hooks'
import { Toasts, Badge } from './ui'
import { clsx } from 'clsx'
import { isCloudConfigured, connectionReason, isDeviceOnline } from '../lib/network'
import { runSync } from '../services/syncEngine'
import { PinSwitchModal } from './PinSwitchModal'

const NAV = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
  { to: '/sales', label: 'Sales & Bills', icon: ReceiptText },
  { to: '/inventory', label: 'Inventory', icon: Boxes },
  { to: '/customers', label: 'Customers', icon: Users },
  { to: '/purchases', label: 'Purchases', icon: Truck, ownerOnly: true },
  { to: '/money', label: 'Money & Accounts', icon: Landmark },
  { to: '/locations', label: 'Locations', icon: MapPin, ownerOnly: true },
  { to: '/reports', label: 'Reports', icon: BarChart3 },
  { to: '/staff', label: 'Staff & Approvals', icon: UserCog, ownerOnly: true },
  { to: '/sync', label: 'Sync & Conflicts', icon: RefreshCw },
  { to: '/settings', label: 'Settings', icon: Settings, ownerOnly: true },
]

export function Layout() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const accessible = useAppStore((s) => s.accessibleLocations)
  const settings = useAppStore((s) => s.settings)
  const online = useAppStore((s) => s.online)
  const simulatedOffline = useAppStore((s) => s.simulatedOffline)
  const setSimulatedOffline = useAppStore((s) => s.setSimulatedOffline)
  const setSession = useAppStore((s) => s.setSession)
  const setLocation = useAppStore((s) => s.setLocation)
  const toast = useAppStore((s) => s.toast)
  const sidebarOpen = useAppStore((s) => s.sidebarOpen)
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen)
  const navigate = useNavigate()
  const [pinOpen, setPinOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const pendingCount = useLiveQuery(() => db.sync_outbox.where('status').anyOf('pending', 'failed').count(), [], 0)
  const conflictCount = useLiveQuery(() => db.sync_conflicts.where('resolution_status').equals('needs_review').count(), [], 0)
  const approvalCount = useLiveQuery(() => db.approval_requests.where('status').equals('pending').count(), [], 0)

  useEffect(() => {
    const on = () => useAppStore.getState().setOnline(true)
    const off = () => useAppStore.getState().setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  useEffect(() => {
    setSidebarOpen(false)
  }, [navigate, setSidebarOpen])

  const isOwner = staff?.role === 'owner'
  const visibleNav = NAV.filter((n) => !n.ownerOnly || isOwner)
  const effectiveOnline = online && !simulatedOffline && isDeviceOnline()
  const why = connectionReason()

  async function handleSync() {
    setSyncing(true)
    try {
      const summary = await runSync()
      if (!isCloudConfigured()) {
        toast(
          'info',
          `No cloud project connected yet. ${summary.remaining} record${summary.remaining === 1 ? ' is' : 's are'} safely saved on this device and will sync once Supabase is connected in Settings.`
        )
      } else if (summary.synced > 0) {
        toast('success', `Synced ${summary.synced} record${summary.synced === 1 ? '' : 's'}. ${summary.remaining} still waiting.`)
      } else if (summary.conflicts > 0) {
        toast('warning', `${summary.conflicts} record${summary.conflicts === 1 ? '' : 's'} need review in Sync & Conflicts.`)
      } else {
        toast('info', summary.remaining > 0 ? `${summary.remaining} record(s) waiting for a signed-in session.` : 'Everything is up to date.')
      }
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Sync failed. Records remain saved locally.')
    } finally {
      setSyncing(false)
    }
  }

  async function signOut() {
    setSession({ staff: null, location: null, locations: [], limits: null })
    navigate('/')
  }

  return (
    <div className="min-h-screen flex bg-page">
      {/* Sidebar */}
      <aside
        className={clsx(
          'fixed lg:sticky top-0 z-40 h-screen w-[228px] shrink-0 bg-navy flex flex-col no-print transition-transform lg:translate-x-0',
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        )}
      >
        <div className="px-4 pt-4 pb-3 border-b border-white/10">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-accent text-[10.5px] font-bold tracking-[0.16em] uppercase">SRA Carpets</div>
              <div className="text-white text-[13.5px] font-semibold leading-tight mt-0.5 truncate max-w-[150px]">
                {settings.business_name || 'Business Manager'}
              </div>
            </div>
            <button className="lg:hidden text-white/70 hover:text-white" onClick={() => setSidebarOpen(false)} aria-label="Close menu">
              <X size={18} />
            </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-0.5">
          {visibleNav.map((item) => {
            const Icon = item.icon
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) => clsx('nav-link', isActive && 'active')}
              >
                <Icon size={15.5} className="shrink-0 opacity-90" />
                <span className="flex-1">{item.label}</span>
                {item.to === '/staff' && approvalCount > 0 ? (
                  <span className="bg-accent text-[#1d1608] text-[10px] font-bold px-1.5 rounded-[2px]">{approvalCount}</span>
                ) : null}
                {item.to === '/sync' && conflictCount > 0 ? (
                  <span className="bg-danger text-white text-[10px] font-bold px-1.5 rounded-[2px]">{conflictCount}</span>
                ) : null}
              </NavLink>
            )
          })}
        </nav>

        <div className="px-3 py-3 border-t border-white/10 space-y-2">
          <button
            onClick={() => setPinOpen(true)}
            className="w-full flex items-center gap-2 px-2 py-2 rounded-[3px] bg-white/[0.06] hover:bg-white/[0.1] text-left"
          >
            <div className="w-7 h-7 rounded-full bg-accent text-[#1d1608] flex items-center justify-center text-[11px] font-bold shrink-0">
              {initials(staff?.full_name ?? '?')}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-white text-[12px] font-semibold truncate">{staff?.full_name ?? 'Not signed in'}</div>
              <div className="text-[10.5px] text-white/55 capitalize">{staff?.role === 'owner' ? 'Owner' : 'Counter employee'}</div>
            </div>
            <ShieldCheck size={14} className="text-white/50" />
          </button>
          <button onClick={signOut} className="w-full flex items-center gap-2 px-2 py-1.5 text-[12px] text-white/60 hover:text-white">
            <LogOut size={13} /> Sign out / switch account
          </button>
        </div>
      </aside>

      {sidebarOpen ? (
        <div className="fixed inset-0 bg-[#0d1a2b]/50 z-30 lg:hidden no-print" onClick={() => setSidebarOpen(false)} />
      ) : null}

      {/* Main */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="bg-white border-b border-line px-4 lg:px-6 py-2.5 flex items-center gap-3 sticky top-0 z-20 no-print">
          <button className="lg:hidden text-muted hover:text-navy" onClick={() => setSidebarOpen(true)} aria-label="Open menu">
            <Menu size={19} />
          </button>

          <div className="flex items-center gap-1.5 text-[12px] min-w-0">
            <MapPin size={13} className="text-muted shrink-0" />
            <select
              className="bg-transparent border-none text-[12.5px] font-semibold text-ink outline-none cursor-pointer max-w-[170px]"
              value={location?.id ?? ''}
              onChange={(e) => {
                const next = accessible.find((l) => l.id === e.target.value) ?? null
                setLocation(next)
              }}
              aria-label="Active counter"
            >
              {accessible.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} {l.stock_mode === 'shared_pool' ? '(pool)' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span
              className={clsx(
                'badge',
                effectiveOnline ? 'badge-success' : 'badge-warning',
                'cursor-pointer'
              )}
              title={why}
              onClick={() => {
                if (simulatedOffline) {
                  setSimulatedOffline(false)
                  toast('info', 'Back online. Waiting records will sync when connected to Supabase.')
                }
              }}
            >
              {effectiveOnline ? <Wifi size={11} /> : <WifiOff size={11} />}
              {simulatedOffline ? 'Offline (test)' : effectiveOnline ? 'Online' : 'Local mode'}
            </span>

            {pendingCount > 0 ? (
              <span className="badge badge-warning" title="Records waiting to reach the cloud. They are safe on this device.">
                {pendingCount} waiting
              </span>
            ) : (
              <span className="badge badge-muted" title="Nothing queued — every record has reached the cloud">
                Synced
              </span>
            )}

            {conflictCount > 0 ? (
              <NavLink to="/sync" className="badge badge-danger">
                <Bell size={11} /> {conflictCount} need review
              </NavLink>
            ) : null}

            <button className="btn btn-secondary !py-1.5 !px-2.5" onClick={handleSync} disabled={syncing} title="Sync now">
              <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
              <span className="hidden sm:inline">Sync</span>
            </button>

            <button className="btn btn-primary !py-1.5" onClick={() => navigate('/sales/new')}>
              + New Sale
            </button>
          </div>
        </header>

        <main className="flex-1 px-4 lg:px-6 py-4 lg:py-5 min-w-0">
          <Outlet />
        </main>

        <footer className="px-4 lg:px-6 py-2.5 border-t border-line text-[11px] text-muted flex flex-wrap items-center gap-x-3 gap-y-1 justify-between no-print">
          <span>
            {settings.business_name} · Offline-first · Records are saved on this device and synced when connected.
          </span>
          <span className="flex items-center gap-2">
            {isCloudConfigured() ? <Badge tone="success">Cloud connected</Badge> : <Badge tone="muted">Local mode (Supabase not connected)</Badge>}
            <Badge tone="navy">{staff?.role === 'owner' ? 'Owner' : 'Employee'}</Badge>
          </span>
        </footer>
      </div>

      <PinSwitchModal open={pinOpen} onClose={() => setPinOpen(false)} />
      <Toasts />
    </div>
  )
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}
