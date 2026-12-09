import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ShoppingCart,
  Boxes,
  BarChart3,
  LayoutGrid,
  ArrowRight,
  TrendingUp,
  Landmark,
  Store,
  ChevronRight,
  PackageOpen,
  Zap,
} from 'lucide-react'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { Card } from '../components/ui'
import { dashboardMetrics, dailySeries, todayRange, monthRange } from '../services/reports'
import { formatNum } from '../lib/sizeAndUnits'

/**
 * Home.
 *
 * Answers three questions on sight, in the order a shopkeeper asks them:
 * how much did I sell, what am I owed, and what needs my attention. Everything
 * below the fold is a shortcut into the four jobs done every day.
 */

function rupee(n: number, compact = false): string {
  if (compact && Math.abs(n) >= 100000) return `₹${(n / 100000).toFixed(1)}L`
  if (compact && Math.abs(n) >= 1000) return `₹${(n / 1000).toFixed(1)}k`
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

function greeting(): string {
  const h = new Date().getHours()
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  return 'Good evening'
}

export function Dashboard() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  // every place that can ring a bill, so the headline never pretends to be
  // the shop alone when the money came from a counter
  const allLocations = useLiveQuery(
    () => db.locations.filter((l) => l.is_active).toArray(),
    [],
    [] as Array<{ id: string; name: string; location_type: string; is_active: boolean }>
  )
  const navigate = useNavigate()
  const [range, setRange] = useState<'today' | 'month'>('today')

  const isOwner = staff?.role === 'owner'
  const today = useMemo(() => todayRange(), [])
  const month = useMemo(() => monthRange(), [])
  const window = range === 'today' ? today : month

  const metrics = useLiveQuery(() => dashboardMetrics(window), [window.from, window.to], undefined)
  const series = useLiveQuery(() => dailySeries(7), [], [])
  const recent = useLiveQuery(async () => {
    const rows = await db.sales.orderBy('created_at').reverse().limit(4).toArray()
    return rows
  }, [], [])

  const creditTotal = useLiveQuery(async () => {
    const sales = await db.sales.where('status').equals('posted').toArray()
    return sales.reduce((sum, s) => sum + (s.balance_due ?? 0), 0)
  }, [], 0)

  const setup = useLiveQuery(async () => {
    const [locations, staff, assignments, products, opening] = await Promise.all([
      db.locations.toArray(),
      db.staff_members.toArray(),
      db.staff_counter_assignments.toArray(),
      db.products.count(),
      db.journal_entries.where('reference_type').equals('opening_balance').count(),
    ])
    const counters = locations.filter((l) => l.location_type === 'counter')
    const employees = staff.filter((s) => s.role === 'employee' && s.is_active)
    return {
      openingDone: opening > 0,
      hasStock: products > 0,
      hasCounter: counters.length > 0,
      hasEmployee: employees.length > 0,
      employeeAssigned: employees.some((e) => assignments.some((a) => a.staff_id === e.id)),
    }
  }, [], undefined)

  const lowStock = useLiveQuery(async () => {
    const balances = await db.stock_balances.toArray()
    const variants = new Map((await db.product_variants.toArray()).map((v) => [v.id, v]))
    const products = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    const seen = new Set<string>()
    const out: Array<{ name: string; qty: number; unit: string }> = []
    for (const b of balances) {
      const v = variants.get(b.variant_id)
      if (!v || v.reorder_threshold <= 0) continue
      if (b.sellable_qty > v.reorder_threshold) continue
      const p = products.get(v.product_id)
      const key = p?.name ?? v.id
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ name: p?.name ?? 'Product', qty: b.sellable_qty, unit: v.default_sale_unit })
    }
    return out.slice(0, 3)
  }, [], [])

  const m = metrics
  const sparkMax = Math.max(1, ...series.map((p) => p.net_sales))

  const primary = [
    { to: '/quick', label: 'Quick Bill', hint: 'Stock not in the book yet', icon: Zap },
    { to: '/sales/new', label: 'New Bill', hint: 'Record a sale', icon: ShoppingCart },
    { to: '/inventory', label: 'Stock', hint: 'View & add goods', icon: Boxes },
    { to: '/profit', label: 'Profit', hint: 'Bill by bill', icon: TrendingUp },
    { to: '/reports', label: 'Reports', hint: 'Insights', icon: BarChart3 },
    { to: '/credit', label: 'Credit Book', hint: 'Who owes you', icon: Landmark },
  ]

  return (
    <div className="max-w-[980px] mx-auto space-y-4">
      {/* ---- greeting ---- */}
      <div className="rise">
        <div className="text-[12.5px] text-muted">{greeting()},</div>
        <h1 className="text-[25px] font-bold text-ink leading-tight tracking-tight">
          {staff?.full_name?.split(' ')[0] ?? 'Welcome'}
          <span className="text-accent">.</span>
        </h1>
        <div className="text-[12px] text-muted mt-0.5">{location?.name ?? 'Main Shop'} · here is today at a glance</div>
      </div>

      {/* ---- headline card ---- */}
      <div className="rounded-[20px] bg-gradient-to-br from-[#173F6B] to-[#0F2742] p-4 border border-line rise relative overflow-hidden">
        <div className="absolute -right-10 -top-10 w-40 h-40 rounded-full bg-accent/10 blur-2xl pointer-events-none" />
        <div className="flex items-center justify-between relative">
          <div className="flex gap-1.5 bg-black/25 p-1 rounded-full">
            {(['today', 'month'] as const).map((r) => (
              <button
                key={r}
                onClick={() => setRange(r)}
                className={
                  'px-3 py-1 rounded-full text-[11.5px] font-semibold transition ' +
                  (range === r ? 'bg-accent text-[#14243a]' : 'text-muted')
                }
              >
                {r === 'today' ? 'Today' : 'This month'}
              </button>
            ))}
          </div>
          <TrendingUp size={18} className="text-accent" />
        </div>

        <div className="mt-4 relative">
          <div className="text-[11.5px] text-muted font-medium">
            {(() => {
              // One honest caption: this figure is every counter plus the shop.
              // Calling it "the shop's sales" is what makes ₹1,500 look wrong.
              const counters = allLocations.filter((l) => l.location_type === 'counter' && l.is_active)
              if (!counters.length) return 'Total sales · the shop'
              return `Total sales · the shop + ${counters.length} counter${counters.length === 1 ? '' : 's'}`
            })()}
          </div>
          <div className="text-[34px] font-bold text-ink tracking-tight leading-none mt-1 mono">
            {m ? rupee(m.net_sales) : '—'}
          </div>
        </div>

        {/* sparkline */}
        <div className="flex items-end gap-1.5 h-14 mt-4 relative">
          {series.map((p, i) => {
            const height = sparkMax > 0 ? Math.max(8, (p.net_sales / sparkMax) * 100) : 12
            return (
              <div key={i} className="flex-1 flex flex-col justify-end h-full">
                <div
                  className={
                    'w-full rounded-t-[3px] transition-all ' +
                    (p.net_sales > 0 ? 'bg-accent' : 'bg-white/8')
                  }
                  style={{ height: `${height}%` }}
                  title={`${p.date}: ₹${Math.round(p.net_sales)}`}
                />
              </div>
            )
          })}
        </div>
        <div className="flex justify-between text-[10px] text-muted mt-1.5 relative">
          <span>7 days ago</span>
          <span>today</span>
        </div>

        <div className="grid grid-cols-3 gap-2 mt-4 relative">
          {isOwner ? (
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10.5px] text-muted">Profit</div>
              <div className="text-[14.5px] font-bold text-ink mono">{m ? rupee(m.gross_profit, true) : '—'}</div>
            </div>
          ) : (
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10.5px] text-muted">Today</div>
              <div className="text-[14.5px] font-bold text-ink mono">{m ? rupee(m.net_sales, true) : '—'}</div>
            </div>
          )}
          {isOwner && m && m.counter_margin !== 0 ? (
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10.5px] text-muted">Shop&apos;s counter margin</div>
              <div className="text-[14.5px] font-bold text-success mono">{rupee(m.counter_margin, true)}</div>
            </div>
          ) : (
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10.5px] text-muted">Bills</div>
              <div className="text-[14.5px] font-bold text-ink mono">{m?.sale_count ?? '—'}</div>
            </div>
          )}
          <div className="rounded-xl bg-black/20 px-3 py-2">
            <div className="text-[10.5px] text-muted">Items out</div>
            <div className="text-[14.5px] font-bold text-ink mono">{m ? formatNum(m.items_sold_area_sqft) : '—'}</div>
          </div>
        </div>
      </div>

      {/* ---- money owed ---- */}
      <Link
        to="/credit"
        className="card p-4 flex items-center gap-3 active:scale-[0.99] transition rise"
      >
        <div className="w-11 h-11 rounded-xl bg-accent/15 flex items-center justify-center shrink-0">
          <Landmark size={20} className="text-accent" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[12px] text-muted">Money owed to you</div>
          <div className="text-[19px] font-bold text-ink mono leading-tight">{rupee(creditTotal ?? 0)}</div>
        </div>
        <ChevronRight size={18} className="text-muted shrink-0" />
      </Link>

      {/* ---- four jobs ---- */}
      <div className="grid grid-cols-2 gap-2.5 rise">
        {primary.map((p) => (
          <button
            key={p.to}
            onClick={() => navigate(p.to)}
            className="card p-4 text-left active:scale-[0.98] transition flex flex-col gap-2.5"
          >
            <div className="w-10 h-10 rounded-xl bg-accent/12 flex items-center justify-center">
              <p.icon size={19} className="text-accent" />
            </div>
            <div>
              <div className="text-[14.5px] font-semibold text-ink leading-tight">{p.label}</div>
              <div className="text-[11px] text-muted mt-0.5">{p.hint}</div>
            </div>
          </button>
        ))}
      </div>

      {/* ---- low stock ---- */}
      {lowStock && lowStock.length > 0 ? (
        <div className="card p-4 rise">
          <div className="flex items-center justify-between mb-2.5">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
              <PackageOpen size={15} className="text-warning" /> Running low
            </div>
            <Link to="/inventory" className="text-[12px] text-accent font-semibold">
              See all
            </Link>
          </div>
          <div className="space-y-2">
            {lowStock.map((s, i) => (
              <div key={i} className="flex items-center justify-between text-[13px]">
                <span className="text-ink truncate pr-2">{s.name}</span>
                <span className="badge badge-warning shrink-0">
                  {formatNum(s.qty)} {s.unit} left
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* ---- recent bills ---- */}
      <div className="card rise overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-line">
          <div className="text-[13px] font-semibold text-ink">Recent bills</div>
          <Link to="/sales" className="text-[12px] text-accent font-semibold inline-flex items-center gap-0.5">
            All bills <ArrowRight size={13} />
          </Link>
        </div>
        {recent && recent.length > 0 ? (
          <div className="divide-y divide-line">
            {recent.map((s) => (
              <Link key={s.id} to={`/sales/${s.id}`} className="flex items-center gap-3 px-4 py-3 active:bg-panel-raised">
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold text-ink truncate">
                    {s.invoice_number ?? s.local_receipt_ref}
                  </div>
                  <div className="text-[11px] text-muted">
                    {s.sale_date} · {s.sale_type}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-[13.5px] font-bold text-ink mono">{rupee(s.grand_total)}</div>
                  {s.balance_due > 0.004 ? (
                    <div className="text-[10.5px] text-warning font-semibold">{rupee(s.balance_due)} due</div>
                  ) : (
                    <div className="text-[10.5px] text-success font-semibold">paid</div>
                  )}
                </div>
              </Link>
            ))}
          </div>
        ) : (
          <div className="px-4 py-8 text-center">
            <div className="text-[13px] text-muted">No bills yet.</div>
            <Link to="/sales/new" className="btn btn-primary mt-3 inline-flex">
              Create the first bill <ArrowRight size={15} />
            </Link>
          </div>
        )}
      </div>

      {/* ---- owner extras ---- */}
      <div className="h-14 lg:hidden" aria-hidden />
      {isOwner && setup ? <SetupChecklist setup={setup} /> : null}

      {isOwner ? (
        <div className="grid grid-cols-2 gap-2.5 rise">
          <Link to="/counter" className="card p-3.5 flex items-center gap-2.5 active:scale-[0.98]">
            <Store size={17} className="text-accent shrink-0" />
            <span className="text-[13px] font-medium text-ink">Counter</span>
          </Link>
          <Link to="/reports" className="card p-3.5 flex items-center gap-2.5 active:scale-[0.98]">
            <LayoutGrid size={17} className="text-accent shrink-0" />
            <span className="text-[13px] font-medium text-ink">All reports</span>
          </Link>
        </div>
      ) : null}
    </div>
  )
}

/**
 * A short, plain setup list for a shop that has just started using this. It
 * disappears once every step is done, so it never becomes clutter.
 */
function SetupChecklist({
  setup,
}: {
  setup: {
    openingDone: boolean
    hasStock: boolean
    hasCounter: boolean
    hasEmployee: boolean
    employeeAssigned: boolean
  }
}) {
  const steps: Array<{ done: boolean; label: string; hint: string; to: string }> = [
    {
      done: setup.openingDone,
      label: 'Set your opening cash, GPay and stock',
      hint: 'So the app starts from today’s real figures',
      to: '/opening',
    },
    {
      done: setup.hasStock,
      label: 'Add your products and stock',
      hint: 'Paste a whole list at once from Stock → Add many',
      to: '/inventory/bulk',
    },
    {
      done: setup.hasCounter,
      label: 'Create your counter',
      hint: 'Locations & counters → + New counter',
      to: '/locations',
    },
    {
      done: setup.hasEmployee && setup.employeeAssigned,
      label: 'Add the person who works there',
      hint: 'They get a PIN and their own counter, and never see your profit',
      to: '/staff',
    },
  ]
  const remaining = steps.filter((s) => !s.done)
  if (!remaining.length) return null

  return (
    <Card className="mb-3">
      <div className="flex items-baseline justify-between mb-2">
        <div className="text-[13px] font-bold text-ink">Finish setting up</div>
        <div className="text-[11px] text-muted">
          {steps.length - remaining.length} of {steps.length} done
        </div>
      </div>
      <div className="space-y-1.5">
        {steps.map((s) => (
          <Link
            key={s.label}
            to={s.to}
            className={
              'flex items-start gap-2.5 rounded-xl px-3 py-2 ' +
              (s.done ? 'bg-white/[0.03]' : 'bg-white/[0.06] active:scale-[0.99]')
            }
          >
            <span
              className={
                'mt-0.5 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 text-[10px] font-bold ' +
                (s.done
                  ? 'bg-success border-success text-[#0b1a2b]'
                  : 'border-accent text-accent')
              }
            >
              {s.done ? '✓' : '•'}
            </span>
            <div className="min-w-0">
              <div
                className={
                  'text-[12.5px] font-medium ' + (s.done ? 'text-muted line-through' : 'text-ink')
                }
              >
                {s.label}
              </div>
              {!s.done ? <div className="text-[11px] text-muted">{s.hint}</div> : null}
            </div>
          </Link>
        ))}
      </div>
    </Card>
  )
}
