import { useMemo } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from 'recharts'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { dashboardMetrics, dailySeries, todayRange, monthRange } from '../services/reports'
import { PageHeader, Card, Stat, Badge, Money, EmptyState, SyncBadge, formatAxisINR } from '../components/ui'
import { formatNum } from '../lib/sizeAndUnits'

export function Dashboard() {
  const staff = useAppStore((s) => s.currentStaff)
  const isOwner = staff?.role === 'owner'
  const navigate = useNavigate()

  const today = useMemo(() => todayRange(), [])
  const month = useMemo(() => monthRange(), [])

  const metrics = useLiveQuery(() => dashboardMetrics(today), [], undefined)
  const monthMetrics = useLiveQuery(() => dashboardMetrics(month), [], undefined)
  const series = useLiveQuery(() => dailySeries(14), [], [])
  const recentSales = useLiveQuery(async () => {
    const rows = await db.sales.orderBy('created_at').reverse().limit(8).toArray()
    const locationNames = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((s) => ({ ...s, counter_name: locationNames.get(s.location_id) ?? 'Main Shop' }))
  }, [], [])
  const lowStock = useLiveQuery(async () => {
    const rows = await db.stock_balances.toArray()
    const variants = new Map((await db.product_variants.toArray()).map((v) => [v.id, v]))
    const products = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return rows
      .filter((b) => {
        const v = variants.get(b.variant_id)
        return !!v && v.reorder_threshold > 0 && b.sellable_qty <= v.reorder_threshold
      })
      .slice(0, 6)
      .map((b) => {
        const v = variants.get(b.variant_id)!
        return {
          id: b.id,
          name: products.get(v.product_id)?.name ?? 'Product',
          sku: v.variant_sku,
          size: v.size_display,
          qty: b.sellable_qty,
          threshold: v.reorder_threshold,
          unit: v.base_unit,
        }
      })
  }, [], [])

  return (
    <div>
      <PageHeader
        title={`Good day${staff ? `, ${staff.full_name.split(' ')[0]}` : ''}`}
        subtitle={
          isOwner
            ? 'Today at a glance — sales, profit, collections and what needs attention.'
            : 'Your counter today — sales, collections and stock.'
        }
        actions={
          <>
            <Link to="/sales/new" className="btn btn-primary">
              New Sale
            </Link>
            <Link to="/sales?tab=collect" className="btn btn-secondary">
              Add Payment
            </Link>
            {isOwner ? (
              <>
                <Link to="/purchases/new" className="btn btn-secondary">
                  Add Purchase
                </Link>
                <Link to="/inventory?tab=transfers" className="btn btn-secondary">
                  Stock Transfer
                </Link>
                <Link to="/money?tab=expenses" className="btn btn-secondary">
                  Add Expense
                </Link>
              </>
            ) : null}
          </>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat
          label="Today's net sales"
          value={<Money value={metrics?.net_sales ?? 0} />}
          hint={`${metrics?.sale_count ?? 0} bill${(metrics?.sale_count ?? 0) === 1 ? '' : 's'} today`}
        />
        {isOwner ? (
          <Stat
            label="Confirmed gross profit"
            value={<Money value={metrics?.confirmed_profit ?? 0} />}
            tone="success"
            hint={
              metrics && metrics.provisional_profit !== 0
                ? `+ ${new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(metrics.provisional_profit)} provisional (not final)`
                : 'Excludes provisional-cost bills'
            }
          />
        ) : (
          <Stat label="Bills today" value={metrics?.sale_count ?? 0} hint="At this counter" />
        )}
        <Stat label="Collections today" value={<Money value={metrics?.collections ?? 0} />} hint="Payments received" />
        <Stat
          label="Expenses today"
          value={<Money value={metrics?.expenses ?? 0} />}
          hint={isOwner ? 'Operating expenses' : 'Recorded by the shop'}
        />
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-3">
        {isOwner ? (
          <Stat label="Customer dues" value={<Money value={metrics?.receivables ?? 0} />} tone={metrics && metrics.receivables > 0 ? 'warning' : 'default'} hint="Outstanding balances" />
        ) : (
          <Stat label="Area sold today" value={`${formatNum(metrics?.items_sold_area_sqft ?? 0)} sq ft`} />
        )}
        {isOwner ? <Stat label="Supplier payables" value={<Money value={metrics?.payables ?? 0} />} hint="Unpaid purchase balances" /> : null}
        <Stat
          label="Waiting to sync"
          value={metrics?.pending_sync_count ?? 0}
          tone={(metrics?.pending_sync_count ?? 0) > 0 ? 'warning' : 'success'}
          hint="Saved on this device"
        />
        <Stat
          label="Approvals waiting"
          value={metrics?.pending_approvals ?? 0}
          tone={(metrics?.pending_approvals ?? 0) > 0 ? 'warning' : 'default'}
          hint={isOwner ? 'Held bills & returns' : 'Waiting for the owner'}
        />
      </div>

      {metrics && metrics.provisional_sales_count > 0 ? (
        <div className="mt-3 border border-warning/40 bg-[#fbf5ec] text-[#87591f] text-[12.5px] px-3 py-2 rounded-[3px]">
          {metrics.provisional_sales_count} bill{metrics.provisional_sales_count === 1 ? ' has' : 's have'} a provisional purchase cost.
          Profit on {metrics.provisional_sales_count === 1 ? 'it' : 'them'} is not final until the real cost is entered in Purchases.
        </div>
      ) : null}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-3 mt-3">
        <Card className="xl:col-span-2">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-[13px] font-bold text-navy">Last 14 days</h2>
            <div className="text-[11.5px] text-muted">
              Month to date: <Money value={monthMetrics?.net_sales ?? 0} /> sales
            </div>
          </div>
          <div className="h-[230px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={series} margin={{ top: 6, right: 8, left: -14, bottom: 0 }}>
                <CartesianGrid stroke="#e8edf1" vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#637386' }} tickFormatter={(d: string) => d.slice(5)} />
                <YAxis tick={{ fontSize: 10, fill: '#637386' }} tickFormatter={formatAxisINR} width={54} />
                <Tooltip
                  formatter={(value, name) => [
                    new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(value) || 0),
                    String(name ?? ''),
                  ]}
                  contentStyle={{ fontSize: 12, borderColor: '#d6dee6', borderRadius: 3 }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="net_sales" name="Net sales" fill="#142B4A" radius={[2, 2, 0, 0]} />
                <Bar dataKey="collections" name="Collections" fill="#3C817D" radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card padded={false}>
          <div className="px-4 py-3 border-b border-line flex items-center justify-between">
            <h2 className="text-[13px] font-bold text-navy">Low stock</h2>
            <Link to="/inventory" className="text-[11.5px] text-secondary hover:text-navy font-semibold">
              Inventory →
            </Link>
          </div>
          {lowStock.length === 0 ? (
            <EmptyState title="Nothing below its reorder level" body="Set a reorder threshold on a product to get alerts here." />
          ) : (
            <div className="divide-y divide-[#eceff2]">
              {lowStock.map((r) => (
                <div key={r.id} className="px-4 py-2 flex items-center justify-between text-[12.5px]">
                  <div className="min-w-0">
                    <div className="font-semibold text-ink truncate">{r.name}</div>
                    <div className="text-[11px] text-muted">
                      {r.sku} {r.size ? `· ${r.size}` : ''}
                    </div>
                  </div>
                  <Badge tone="warning">
                    {formatNum(r.qty)} {r.unit === 'sqft' ? 'sq ft' : r.unit} left
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card padded={false} className="mt-3">
        <div className="px-4 py-3 border-b border-line flex items-center justify-between">
          <h2 className="text-[13px] font-bold text-navy">Recent bills</h2>
          <Link to="/sales" className="text-[11.5px] text-secondary hover:text-navy font-semibold">
            All bills →
          </Link>
        </div>
        {recentSales.length === 0 ? (
          <EmptyState
            title="No bills yet"
            body="Start with a walk-in sale — it takes about 20 seconds."
            action={
              <button className="btn btn-primary" onClick={() => navigate('/sales/new')}>
                New Sale
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Bill</th>
                  <th className="th">Customer</th>
                  <th className="th">Counter</th>
                  <th className="th text-right">Total</th>
                  {isOwner ? <th className="th text-right">Profit</th> : null}
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody>
                {recentSales.map((s) => (
                  <tr key={s.id} className="row-hover">
                    <td className="td">
                      <Link className="font-semibold text-navy hover:underline" to={`/sales/${s.id}`}>
                        {s.invoice_number ?? s.local_receipt_ref}
                      </Link>
                      <div className="text-[11px] text-muted">{s.sale_date}</div>
                    </td>
                    <td className="td">{s.customer_name_snapshot}</td>
                    <td className="td text-muted">{s.counter_name}</td>
                    <td className="td text-right">
                      <Money value={s.grand_total} />
                    </td>
                    {isOwner ? (
                      <td className="td text-right">
                        {s.has_provisional_cost ? (
                          <Badge tone="warning" title="Provisional cost — profit not final">
                            Provisional
                          </Badge>
                        ) : s.status === 'posted' ? (
                          <Money value={s.gross_profit} />
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                    ) : null}
                    <td className="td">
                      {s.status === 'posted' ? <SyncBadge status={s.sync_status} /> : <Badge tone="warning">{s.status.replace('_', ' ')}</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}
