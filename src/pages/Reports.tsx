import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  PieChart,
  Pie,
  Cell,
  BarChart,
  Bar,
  Legend,
} from 'recharts'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Tabs, formatAxisINR } from '../components/ui'
import { formatNum, money } from '../lib/sizeAndUnits'
import { db } from '../db/dexie'
import {
  dailySeries,
  productPerformance,
  customerReport,
  supplierReport,
  locationReport,
  cashFlow,
  slowMovingStock,
  overdueReceivables,
  staffPerformance,
  stockReport,
} from '../services/reports'

type Tab = 'sales' | 'profit' | 'stock' | 'customers' | 'suppliers' | 'locations' | 'cash'

const COLORS = ['#142B4A', '#C49A52', '#3C817D', '#426B8A', '#A87532', '#8b9bab']

export function Reports() {
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'
  const [tab, setTab] = useState<Tab>('sales')
  const [from, setFrom] = useState(() => {
    const d = new Date()
    return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().slice(0, 10)
  })
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10))
  const range = useMemo(() => ({ from, to }), [from, to])

  const tabs: Array<{ id: Tab; label: string }> = isOwner
    ? [
        { id: 'sales', label: 'Sales & profit' },
        { id: 'stock', label: 'Stock & ageing' },
        { id: 'customers', label: 'Customers' },
        { id: 'suppliers', label: 'Suppliers' },
        { id: 'locations', label: 'Locations' },
        { id: 'cash', label: 'Cash flow' },
      ]
    : [{ id: 'sales', label: 'My sales' }, { id: 'cash', label: 'My cash' }]

  return (
    <div>
      <PageHeader
        title="Reports"
        subtitle="Every figure is computed from posted source documents. Provisional costs are never mixed into final profit."
        actions={
          <div className="flex items-center gap-2">
            <input className="field !py-1 max-w-[150px]" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            <span className="text-muted text-[12px]">to</span>
            <input className="field !py-1 max-w-[150px]" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        }
      />
      <Tabs<Tab> value={tab} onChange={setTab} tabs={tabs} />
      {tab === 'sales' ? <SalesReport range={range} isOwner={isOwner} /> : null}
      {tab === 'stock' ? <StockReportView /> : null}
      {tab === 'customers' ? <CustomersReport /> : null}
      {tab === 'suppliers' ? <SuppliersReport /> : null}
      {tab === 'locations' ? <LocationsReport range={range} /> : null}
      {tab === 'cash' ? <CashReport range={range} isOwner={isOwner} /> : null}
    </div>
  )
}

function SalesReport({ range, isOwner }: { range: { from: string; to: string }; isOwner: boolean }) {
  const days = useLiveQuery(() => dailySeries(30), [], [])
  const perf = useLiveQuery(() => productPerformance(range), [], [])
  const sales = useLiveQuery(async () => {
    const rows = await db.sales.where('status').equals('posted').toArray()
    return rows.filter((s) => s.sale_date >= range.from && s.sale_date <= range.to)
  }, [range.from, range.to], [])

  const totals = useMemo(() => {
    let net = 0
    let cogs = 0
    let confirmed = 0
    let provisional = 0
    let provisionalCount = 0
    for (const s of sales) {
      net = money(net + s.subtotal - s.discount_total)
      cogs = money(cogs + s.total_cogs)
      if (s.has_provisional_cost) {
        provisional = money(provisional + s.gross_profit)
        provisionalCount++
      } else {
        confirmed = money(confirmed + s.gross_profit)
      }
    }
    return { net, cogs, confirmed, provisional, provisionalCount, count: sales.length }
  }, [sales])

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card><div className="stat-label">Net sales</div><div className="stat-value"><Money value={totals.net} /></div><div className="text-[11px] text-muted">{totals.count} posted bills</div></Card>
        {isOwner ? (
          <>
            <Card><div className="stat-label">COGS (FIFO)</div><div className="stat-value"><Money value={totals.cogs} /></div></Card>
            <Card>
              <div className="stat-label">Confirmed gross profit</div>
              <div className="stat-value text-success"><Money value={totals.confirmed} /></div>
              <div className="text-[11px] text-muted">{totals.net > 0 ? `${((totals.confirmed / totals.net) * 100).toFixed(1)}% margin` : ''}</div>
            </Card>
            <Card>
              <div className="stat-label">Provisional profit</div>
              <div className="stat-value text-warning"><Money value={totals.provisional} /></div>
              <div className="text-[11px] text-muted">{totals.provisionalCount} bill(s) awaiting verified cost</div>
            </Card>
          </>
        ) : (
          <Card><div className="stat-label">Your bills</div><div className="stat-value">{totals.count}</div></Card>
        )}
      </div>

      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Daily sales (last 30 days)</h2>
        <div className="h-[240px]">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={days} margin={{ top: 6, right: 10, left: -16, bottom: 0 }}>
              <CartesianGrid stroke="#e8edf1" vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#637386' }} tickFormatter={(d: string) => d.slice(5)} />
              <YAxis tick={{ fontSize: 10, fill: '#637386' }} tickFormatter={formatAxisINR} width={54} />
              <Tooltip formatter={(v, n) => [new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(v) || 0), String(n ?? '')]} contentStyle={{ fontSize: 12, borderColor: '#d6dee6', borderRadius: 3 }} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Line type="monotone" dataKey="net_sales" name="Net sales" stroke="#142B4A" strokeWidth={2} dot={false} />
              {isOwner ? <Line type="monotone" dataKey="gross_profit" name="Gross profit" stroke="#3C817D" strokeWidth={2} dot={false} /> : null}
              <Line type="monotone" dataKey="collections" name="Collections" stroke="#C49A52" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Product performance</div>
        {perf.length === 0 ? (
          <EmptyState title="No sales in this range" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Product</th>
                  <th className="th">Size</th>
                  <th className="th text-right">Qty sold</th>
                  <th className="th text-right">Net revenue</th>
                  {isOwner ? <th className="th text-right">COGS</th> : null}
                  {isOwner ? <th className="th text-right">Margin</th> : null}
                  <th className="th text-right">Returns</th>
                </tr>
              </thead>
              <tbody>
                {perf.map((p) => (
                  <tr key={p.variant_id} className="row-hover">
                    <td className="td">
                      <div className="font-semibold">{p.product_name}</div>
                      <div className="text-[11px] text-muted mono">{p.sku} {p.provisional ? <Badge tone="warning">Provisional cost</Badge> : null}</div>
                    </td>
                    <td className="td">{p.size ?? '—'}</td>
                    <td className="td text-right">{formatNum(p.qty_sold, 3)} {p.base_unit === 'sqft' ? 'sq ft' : p.base_unit}</td>
                    <td className="td text-right"><Money value={p.net_revenue} /></td>
                    {isOwner ? <td className="td text-right"><Money value={p.cogs} /></td> : null}
                    {isOwner ? <td className="td text-right"><Money value={p.margin} /></td> : null}
                    <td className="td text-right">{p.returns > 0 ? <span className="text-danger"><Money value={p.returns} /></span> : <span className="text-muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {isOwner ? <StaffPerformance range={range} /> : null}
    </div>
  )
}

function StaffPerformance({ range }: { range: { from: string; to: string } }) {
  const rows = useLiveQuery(() => staffPerformance(range), [range.from, range.to], [])
  return (
    <Card padded={false}>
      <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Counter staff</div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead>
            <tr>
              <th className="th">Staff</th>
              <th className="th">Role</th>
              <th className="th text-right">Bills</th>
              <th className="th text-right">Sales</th>
              <th className="th text-right">Discounts given</th>
              <th className="th text-right">Cash difference (all shifts)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.staff_id}>
                <td className="td font-semibold">{r.name}</td>
                <td className="td capitalize">{r.role} {!r.is_active ? <Badge tone="danger">Disabled</Badge> : null}</td>
                <td className="td text-right">{r.sale_count}</td>
                <td className="td text-right"><Money value={r.sales_total} /></td>
                <td className="td text-right"><Money value={r.discounts} /></td>
                <td className="td text-right">
                  <span className={r.cash_difference === 0 ? 'text-success' : 'text-danger'}><Money value={r.cash_difference} /></span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function StockReportView() {
  const rows = useLiveQuery(() => stockReport(), [], [])
  const slow = useLiveQuery(() => slowMovingStock(), [], [])
  const totalValue = useMemo(() => rows.reduce((s, r) => s + (r.value ?? 0), 0), [rows])
  const damaged = useMemo(() => rows.filter((r) => r.damaged > 0), [rows])

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card><div className="stat-label">Stock value (by lots)</div><div className="stat-value"><Money value={totalValue} /></div></Card>
        <Card><div className="stat-label">Variants with stock</div><div className="stat-value">{rows.length}</div></Card>
        <Card><div className="stat-label">Damaged lines</div><div className="stat-value text-warning">{damaged.length}</div></Card>
        <Card><div className="stat-label">Slow / dead stock lines</div><div className="stat-value text-warning">{slow.length}</div></Card>
      </div>

      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">On-hand by location</div>
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr>
                <th className="th">Product</th>
                <th className="th">Size</th>
                <th className="th">Location / pool</th>
                <th className="th text-right">Sellable</th>
                <th className="th text-right">Damaged</th>
                <th className="th text-right">In transit</th>
                <th className="th text-right">Value</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.variant_id}-${r.holder_name}-${i}`}>
                  <td className="td"><div className="font-medium">{r.product_name}</div><div className="text-[11px] text-muted mono">{r.sku}</div></td>
                  <td className="td">{r.size ?? '—'}</td>
                  <td className="td">{r.holder_name}</td>
                  <td className="td text-right">{formatNum(r.sellable, 3)}</td>
                  <td className="td text-right">{r.damaged > 0 ? formatNum(r.damaged, 3) : '—'}</td>
                  <td className="td text-right">{r.in_transit > 0 ? formatNum(r.in_transit, 3) : '—'}</td>
                  <td className="td text-right">{r.value === null ? <Badge tone="warning">Provisional</Badge> : <Money value={r.value} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Slow-moving & aged stock (60+ days)</div>
        {slow.length === 0 ? (
          <EmptyState title="Nothing older than 60 days" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Product</th>
                  <th className="th text-right">Qty left</th>
                  <th className="th text-right">Age (days)</th>
                  <th className="th text-right">Value</th>
                </tr>
              </thead>
              <tbody>
                {slow.map((s, i) => (
                  <tr key={i}>
                    <td className="td"><div className="font-medium">{s.product_name}</div><div className="text-[11px] text-muted mono">{s.sku}</div></td>
                    <td className="td text-right">{formatNum(s.qty, 3)}</td>
                    <td className="td text-right">{s.days_old}</td>
                    <td className="td text-right">{s.estimated_value === null ? <Badge tone="warning">Provisional</Badge> : <Money value={s.estimated_value} />}</td>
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

function CustomersReport() {
  const rows = useLiveQuery(() => customerReport(), [], [])
  const overdue = useLiveQuery(() => overdueReceivables(30), [], [])
  const top = rows.filter((r) => !r.is_walk_in).slice(0, 20)

  return (
    <div className="space-y-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Top customers by lifetime value</h2>
        <div className="h-[250px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={top.slice(0, 10)} margin={{ top: 6, right: 10, left: -10, bottom: 30 }}>
              <CartesianGrid stroke="#e8edf1" vertical={false} />
              <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#637386' }} angle={-25} textAnchor="end" interval={0} height={50} />
              <YAxis tick={{ fontSize: 10, fill: '#637386' }} tickFormatter={formatAxisINR} width={54} />
              <Tooltip formatter={(v) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(v) || 0)} contentStyle={{ fontSize: 12, borderColor: '#d6dee6', borderRadius: 3 }} />
              <Bar dataKey="lifetime_purchases" name="Lifetime" fill="#142B4A" radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card padded={false}>
          <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Outstanding balances</div>
          <div className="overflow-x-auto max-h-[360px]">
            <table className="w-full text-[12.5px]">
              <tbody>
                {rows.filter((r) => r.outstanding > 0).length === 0 ? (
                  <tr><td className="td text-muted">No outstanding balances.</td></tr>
                ) : (
                  rows.filter((r) => r.outstanding > 0).map((r) => (
                    <tr key={r.customer_id}>
                      <td className="td font-medium">{r.name}<div className="text-[11px] text-muted">{r.phone}</div></td>
                      <td className="td text-right text-warning font-semibold"><Money value={r.outstanding} /></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card padded={false}>
          <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Overdue (older than 30 days)</div>
          <div className="overflow-x-auto max-h-[360px]">
            <table className="w-full text-[12.5px]">
              <tbody>
                {overdue.length === 0 ? (
                  <tr><td className="td text-muted">Nothing overdue.</td></tr>
                ) : (
                  overdue.map((o) => (
                    <tr key={o.sale_id}>
                      <td className="td font-medium">{o.invoice}<div className="text-[11px] text-muted">{o.customer} · {o.days_outstanding} days</div></td>
                      <td className="td text-right text-danger font-semibold"><Money value={o.balance} /></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  )
}

function SuppliersReport() {
  const rows = useLiveQuery(() => supplierReport(), [], [])
  const pie = rows.filter((r) => r.purchase_total > 0).slice(0, 6).map((r) => ({ name: r.name, value: r.purchase_total }))

  return (
    <div className="space-y-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Purchase share by supplier</h2>
        {pie.length === 0 ? (
          <EmptyState title="No purchases yet" />
        ) : (
          <div className="h-[240px]">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={pie} dataKey="value" nameKey="name" innerRadius={50} outerRadius={85} paddingAngle={2}>
                  {pie.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                </Pie>
                <Tooltip formatter={(v) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(v) || 0)} contentStyle={{ fontSize: 12, borderColor: '#d6dee6', borderRadius: 3 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        )}
      </Card>
      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Supplier dues</div>
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr>
                <th className="th">Supplier</th>
                <th className="th text-right">Purchases</th>
                <th className="th text-right">Paid</th>
                <th className="th text-right">Payable</th>
                <th className="th">Last purchase</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.supplier_id}>
                  <td className="td font-medium">{r.name} {r.unknowns ? <Badge tone="warning">Reconcile</Badge> : null}</td>
                  <td className="td text-right"><Money value={r.purchase_total} /></td>
                  <td className="td text-right"><Money value={r.paid_total} /></td>
                  <td className="td text-right">{r.payable > 0 ? <span className="text-warning font-semibold"><Money value={r.payable} /></span> : <span className="text-muted">—</span>}</td>
                  <td className="td">{r.last_purchase ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  )
}

function LocationsReport({ range }: { range: { from: string; to: string } }) {
  const rows = useLiveQuery(() => locationReport(range), [range.from, range.to], [])
  return (
    <Card padded={false}>
      <div className="px-4 py-2.5 border-b border-line flex items-baseline gap-2">
        <span className="text-[13px] font-bold text-ink">Each place, on its own</span>
        <span className="text-[11px] text-muted">
          What it sold, what the goods cost it, what it earned, and what it still owes the shop
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead>
            <tr>
              <th className="th">Place</th>
              <th className="th text-right">Bills</th>
              <th className="th text-right">Sales</th>
              <th className="th text-right">Cost of goods</th>
              <th className="th text-right">Its profit</th>
              <th className="th text-right">Shop&apos;s margin on it</th>
              <th className="th text-right">Owes shop</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.location_id}>
                <td className="td font-medium">
                  {r.name} <span className="text-muted">({r.code})</span>
                  {r.location_type === 'counter' ? (
                    <span className="ml-1 badge badge-navy">counter</span>
                  ) : null}
                </td>
                <td className="td text-right">{r.sale_count}</td>
                <td className="td text-right"><Money value={r.sales_total} /></td>
                <td className="td text-right text-muted"><Money value={r.cogs} /></td>
                <td className="td text-right font-semibold">
                  <span className={r.profit >= 0 ? 'text-success' : 'text-danger'}>
                    <Money value={r.profit} />
                  </span>
                </td>
                <td className="td text-right">
                  {r.shop_margin_on_this_counter > 0.004 ? (
                    <span className="text-accent"><Money value={r.shop_margin_on_this_counter} /></span>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className="td text-right">
                  {r.owes_shop > 0.004 ? (
                    <span className="text-warning font-semibold"><Money value={r.owes_shop} /></span>
                  ) : r.location_type === 'counter' ? (
                    <span className="text-success">settled</span>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-2.5 border-t border-line text-[11px] text-muted leading-relaxed">
        A counter&apos;s <span className="text-ink font-medium">sales</span> are its own bills, and its
        <span className="text-ink font-medium"> profit</span> is what is left after the price the shop
        charged it. The <span className="text-ink font-medium">shop&apos;s margin</span> is the extra the
        shop added on top of cost — counted once, when the goods left the shop. Adding a counter&apos;s sale
        and its shop margin together gives the whole profit on those goods, with nothing counted twice.
      </div>
    </Card>
  )
}

function CashReport({ range, isOwner }: { range: { from: string; to: string }; isOwner: boolean }) {
  const flow = useLiveQuery(() => cashFlow(range), [range.from, range.to], undefined)
  const sessions = useLiveQuery(async () => {
    const rows = await db.cash_sessions.where('status').equals('closed').toArray()
    return rows.filter((s) => (s.closed_at ?? '').slice(0, 10) >= range.from && (s.closed_at ?? '').slice(0, 10) <= range.to)
  }, [range.from, range.to], [])

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card><div className="stat-label">Cash in / out</div><div className="stat-value"><Money value={flow?.cash_in ?? 0} /></div><div className="text-[11px] text-muted">Out: <Money value={flow?.cash_out ?? 0} /></div></Card>
        <Card><div className="stat-label">UPI in / out</div><div className="stat-value"><Money value={flow?.upi_in ?? 0} /></div><div className="text-[11px] text-muted">Out: <Money value={flow?.upi_out ?? 0} /></div></Card>
        <Card><div className="stat-label">Bank in / out</div><div className="stat-value"><Money value={flow?.bank_in ?? 0} /></div><div className="text-[11px] text-muted">Out: <Money value={flow?.bank_out ?? 0} /></div></Card>
        <Card><div className="stat-label">Net cash flow</div><div className="stat-value"><Money value={flow?.net_cash_flow ?? 0} /></div></Card>
      </div>
      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Cash sessions in range {isOwner ? '' : '(your shifts)'}</div>
        {sessions.length === 0 ? (
          <EmptyState title="No closed sessions in this range" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Closed</th>
                  <th className="th text-right">Opening</th>
                  <th className="th text-right">Expected</th>
                  <th className="th text-right">Counted</th>
                  <th className="th text-right">Difference</th>
                  <th className="th">Notes</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td className="td">{s.closed_at?.slice(0, 16).replace('T', ' ')}</td>
                    <td className="td text-right"><Money value={s.opening_cash} /></td>
                    <td className="td text-right"><Money value={s.expected_cash} /></td>
                    <td className="td text-right"><Money value={s.counted_cash} /></td>
                    <td className="td text-right"><span className={(s.cash_difference ?? 0) === 0 ? 'text-success' : 'text-danger'}><Money value={s.cash_difference} /></span></td>
                    <td className="td text-muted">{s.closing_notes ?? ''}</td>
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
