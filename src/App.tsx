import { useEffect, useState } from 'react'
import { useAutoSync } from './hooks/useAutoSync'
import { useLiveUpdates } from './hooks/useLiveUpdates'
import { HashRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ensureSystemBootstrap, getBusinessSettings, db } from './db/dexie'
import { repairMissingHolderKeys } from './services/syncPull'
import { useAppStore } from './store/appStore'
import { Layout } from './components/Layout'
import { Login } from './pages/Login'
import { Dashboard } from './pages/Dashboard'
import { SalesList } from './pages/sales/SalesList'
import { NewSale } from './pages/sales/NewSale'
import { QuickBill } from './pages/sales/QuickBill'
import { QuickStock } from './pages/inventory/QuickStock'
import { SaleDetail } from './pages/sales/SaleDetail'
import { Inventory } from './pages/inventory/Inventory'
import { Customers } from './pages/Customers'
import { Purchases } from './pages/purchases/Purchases'
import { MoneyPage } from './pages/Money'
import { Locations } from './pages/Locations'
import { Reports } from './pages/Reports'
import { Staff } from './pages/Staff'
import { SyncPage } from './pages/Sync'
import { SettingsPage } from './pages/Settings'
import { OpeningBalances } from './pages/OpeningBalances'
import { BulkAdd } from './pages/inventory/BulkAdd'
import { CreditBook } from './pages/CreditBook'
import { Consignment } from './pages/Consignment'
import { CounterDay } from './pages/CounterDay'
import { Counter } from './pages/Counter'
import { Transfer } from './pages/Transfer'
import { Profit } from './pages/Profit'
import { EmptyState, Card, Toasts } from './components/ui'

export default function App() {
  const [ready, setReady] = useState(false)
  const [bootError, setBootError] = useState<string | null>(null)
  const setSettings = useAppStore((s) => s.setSettings)

  // cloud stays in step on its own - no refresh button needed
  useAutoSync()

  // changes made on another phone appear here within a second
  useLiveUpdates()

  useEffect(() => {
    void (async () => {
      try {
        await ensureSystemBootstrap()
        // a device that pulled stock before the holder-key fix would still show
        // an empty shop; repairing on start costs nothing and cannot overwrite
        await repairMissingHolderKeys().catch(() => 0)
        const settings = await getBusinessSettings()
        setSettings(settings)
        setReady(true)
      } catch (err) {
        setBootError(err instanceof Error ? err.message : 'Could not open the local database.')
      }
    })()
  }, [setSettings])

  if (bootError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-page">
        <Card className="max-w-md">
          <h1 className="text-[16px] font-bold text-danger mb-1">Could not start</h1>
          <p className="text-[12.5px] text-muted">{bootError}</p>
          <p className="text-[12px] text-muted mt-2">
            IndexedDB may be blocked (private browsing with storage disabled). Enable site data and refresh.
          </p>
        </Card>
      </div>
    )
  }

  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-page text-[13px] text-muted">
        Preparing SRA Carpets…
      </div>
    )
  }

  return (
    <HashRouter>
      <AppRoutes />
    </HashRouter>
  )
}

function AppRoutes() {
  const staff = useAppStore((s) => s.currentStaff)
  const navigate = useNavigate()
  const approvals = useLiveQuery(() => db.approval_requests.where('status').equals('pending').count(), [], 0)

  // Keep the active location valid if an admin removes it
  useEffect(() => {
    if (!staff) return
    const state = useAppStore.getState()
    if (state.accessibleLocations.length === 0) {
      void (async () => {
        const locs = await db.locations.toArray()
        if (locs.length) {
          state.setSession({ staff, location: locs[0], locations: locs, limits: state.limits })
        }
      })()
    }
  }, [staff])

  if (!staff) {
    return (
      <>
        <Routes>
          <Route path="*" element={<Login />} />
        </Routes>
        <Toasts />
      </>
    )
  }

  return (
    <>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/sales" element={<SalesList />} />
          <Route path="/sales/new" element={<NewSale />} />
          <Route path="/quick" element={<QuickBill />} />
          <Route path="/quick/stock" element={<QuickStock />} />
          <Route path="/sales/:id" element={<SaleDetail />} />
          <Route path="/inventory" element={<Inventory />} />
          <Route path="/inventory/bulk" element={<BulkAdd />} />
          <Route path="/credit" element={<CreditBook />} />
          <Route path="/consignment" element={<Consignment />} />
          <Route path="/counter" element={<Counter />} />
          <Route path="/profit" element={<Profit />} />
          <Route path="/counter-day" element={<CounterDay />} />
          <Route path="/transfer" element={<Transfer />} />
          <Route path="/customers" element={<Customers />} />
          <Route path="/purchases" element={<Purchases />} />
          <Route path="/money" element={<MoneyPage />} />
          <Route path="/locations" element={<Locations />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/staff" element={<Staff />} />
          <Route path="/sync" element={<SyncPage />} />
          <Route path="/opening" element={<OpeningBalances />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route
            path="*"
            element={
              <Card>
                <EmptyState
                  title="Page not found"
                  body="The page you asked for does not exist."
                  action={
                    <button className="btn btn-primary" onClick={() => navigate('/')}>
                      Back to dashboard
                    </button>
                  }
                />
              </Card>
            }
          />
        </Route>
      </Routes>
      {staff.role === 'owner' && approvals > 0 ? (
        <div className="fixed bottom-4 left-4 z-[90] no-print">
          <button className="btn btn-accent shadow-lg" onClick={() => navigate('/staff')}>
            {approvals} approval{approvals === 1 ? '' : 's'} waiting
          </button>
        </div>
      ) : null}
    </>
  )
}
