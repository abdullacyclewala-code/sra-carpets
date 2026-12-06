import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, SYSTEM_IDS } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, SyncBadge, Tabs, Modal, ErrorNote } from '../../components/ui'
import { formatNum, money } from '../../lib/sizeAndUnits'
import { recordCustomerCollection } from '../../services/sales'
import { customerReport } from '../../services/reports'

type Tab = 'bills' | 'collect' | 'returns'

export function SalesList() {
  const [params, setParams] = useSearchParams()
  const tab = (params.get('tab') as Tab) ?? 'bills'
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'posted' | 'pending_approval' | 'reversed'>('all')

  const bills = useLiveQuery(async () => {
    const rows = await db.sales.orderBy('created_at').reverse().toArray()
    const locations = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((r) => ({ ...r, counter_name: locations.get(r.location_id) ?? '—' }))
  }, [], [])
  const returns = useLiveQuery(async () => {
    const rows = await db.sales_returns.orderBy('created_at').reverse().toArray()
    const sales = new Map((await db.sales.toArray()).map((s) => [s.id, s]))
    const customers = new Map((await db.customers.toArray()).map((c) => [c.id, c.name]))
    return rows.map((r) => ({
      ...r,
      invoice: sales.get(r.sale_id)?.invoice_number ?? sales.get(r.sale_id)?.local_receipt_ref ?? '—',
      customer_name: customers.get(r.customer_id) ?? '—',
    }))
  }, [], [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return bills.filter((b) => {
      if (statusFilter !== 'all' && b.status !== statusFilter) return false
      if (!q) return true
      return (
        (b.invoice_number ?? '').toLowerCase().includes(q) ||
        b.local_receipt_ref.toLowerCase().includes(q) ||
        b.customer_name_snapshot.toLowerCase().includes(q) ||
        (b.customer_phone_snapshot ?? '').includes(q) ||
        b.created_by_name.toLowerCase().includes(q)
      )
    })
  }, [bills, search, statusFilter])

  const totals = useMemo(() => {
    let total = 0
    let due = 0
    let collected = 0
    for (const b of filtered) {
      if (b.status === 'posted') {
        total = money(total + b.grand_total)
        due = money(due + b.balance_due)
        collected = money(collected + b.total_collected)
      }
    }
    return { total, due, collected }
  }, [filtered])

  return (
    <div>
      <PageHeader
        title="Sales & Bills"
        subtitle="Posted bills are permanent. Corrections happen through linked returns or cancellations, never by editing."
        actions={<Link to="/sales/new" className="btn btn-primary">+ New Sale</Link>}
      />

      <Tabs<Tab>
        value={tab}
        onChange={(id) => setParams(id === 'bills' ? {} : { tab: id })}
        tabs={[
          { id: 'bills', label: 'Bills' },
          { id: 'collect', label: 'Customer collection' },
          { id: 'returns', label: 'Returns & cancellations', count: returns.filter((r) => r.status === 'requested').length },
        ]}
      />

      {tab === 'bills' ? (
        <>
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <input className="field max-w-xs" placeholder="Search invoice, local ref, customer, staff" value={search} onChange={(e) => setSearch(e.target.value)} />
            <select className="field max-w-[190px]" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}>
              <option value="all">All statuses</option>
              <option value="posted">Posted</option>
              <option value="pending_approval">Pending approval</option>
              <option value="reversed">Reversed</option>
            </select>
            <div className="ml-auto flex gap-4 text-[12px]">
              <span className="text-muted">Total <strong className="text-navy"><Money value={totals.total} /></strong></span>
              <span className="text-muted">Collected <strong className="text-success"><Money value={totals.collected} /></strong></span>
              <span className="text-muted">Outstanding <strong className={totals.due > 0 ? 'text-warning' : 'text-navy'}><Money value={totals.due} /></strong></span>
            </div>
          </div>

          <Card padded={false}>
            {filtered.length === 0 ? (
              <EmptyState
                title="No bills match"
                body="Every posted bill keeps a permanent number, its exact price snapshots and payment history."
                action={<Link className="btn btn-primary" to="/sales/new">New Sale</Link>}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="th">Bill</th>
                      <th className="th">Customer</th>
                      <th className="th">Counter · Staff</th>
                      <th className="th">Type</th>
                      <th className="th text-right">Total</th>
                      <th className="th text-right">Paid</th>
                      <th className="th text-right">Due</th>
                      {isOwner ? <th className="th text-right">Profit</th> : null}
                      <th className="th">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((b) => (
                      <tr key={b.id} className="row-hover">
                        <td className="td">
                          <Link to={`/sales/${b.id}`} className="font-semibold text-navy hover:underline">
                            {b.invoice_number ?? b.local_receipt_ref}
                          </Link>
                          <div className="text-[11px] text-muted">{b.sale_date} · {b.created_at.slice(11, 16)}</div>
                        </td>
                        <td className="td">{b.customer_name_snapshot}</td>
                        <td className="td text-muted">
                          {b.counter_name}
                          <div className="text-[11px]">{b.created_by_name}</div>
                        </td>
                        <td className="td">
                          <Badge tone={b.sale_type === 'wholesale' ? 'navy' : 'muted'}>{b.sale_type}</Badge>{' '}
                          {b.invoice_format === 'cash_memo' ? <Badge tone="muted">Memo</Badge> : <Badge tone="muted">Invoice</Badge>}
                        </td>
                        <td className="td text-right"><Money value={b.grand_total} /></td>
                        <td className="td text-right"><Money value={b.total_collected} /></td>
                        <td className="td text-right">{b.balance_due > 0 ? <span className="text-warning font-semibold"><Money value={b.balance_due} /></span> : <Money value={0} />}</td>
                        {isOwner ? (
                          <td className="td text-right">
                            {b.status !== 'posted' ? <span className="text-muted">—</span> : b.has_provisional_cost ? <Badge tone="warning">Provisional</Badge> : <Money value={b.gross_profit} />}
                          </td>
                        ) : null}
                        <td className="td">
                          {b.status === 'posted' ? <SyncBadge status={b.sync_status} /> : <Badge tone={b.status === 'pending_approval' ? 'warning' : 'danger'}>{b.status.replace('_', ' ')}</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : null}

      {tab === 'collect' ? <CollectionTab /> : null}

      {tab === 'returns' ? (
        <Card padded={false}>
          {returns.length === 0 ? (
            <EmptyState
              title="No returns yet"
              body="Returns are linked to the original bill, inspected into sellable or damaged stock, and only touch payments through a recorded refund or customer credit."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr>
                    <th className="th">Return</th>
                    <th className="th">Original bill</th>
                    <th className="th">Customer</th>
                    <th className="th">Reason</th>
                    <th className="th">Settlement</th>
                    <th className="th text-right">Amount</th>
                    <th className="th">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {returns.map((r) => (
                    <tr key={r.id} className="row-hover">
                      <td className="td font-semibold">{r.return_number}</td>
                      <td className="td">
                        <Link to={`/sales/${r.sale_id}`} className="text-navy hover:underline">{r.invoice}</Link>
                      </td>
                      <td className="td">{r.customer_name}</td>
                      <td className="td text-muted max-w-[220px]">{r.reason}</td>
                      <td className="td capitalize">{r.settlement_mode.replace('_', ' ')}</td>
                      <td className="td text-right"><Money value={r.total_return_amount} /></td>
                      <td className="td">
                        <Badge tone={r.status === 'posted' ? 'success' : r.status === 'requested' ? 'warning' : 'danger'}>{r.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : null}
    </div>
  )
}

function CollectionTab() {
  const staff = useAppStore((s) => s.currentStaff)!
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)
  const [rows] = [useLiveQuery(() => customerReport(), [], [])]
  const [selectedCustomer, setSelectedCustomer] = useState<string>('')
  const [openBills, setOpenBills] = useState<Array<{ id: string; label: string; due: number }>>([])
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [upiApp, setUpiApp] = useState('GPay')
  const [ref, setRef] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [receiptOpen, setReceiptOpen] = useState(false)
  const [lastReceipt, setLastReceipt] = useState<{ number: string; amount: number; allocated: number; advance: number } | null>(null)

  async function pickCustomer(id: string) {
    setSelectedCustomer(id)
    const sales = await db.sales.where('customer_id').equals(id).toArray()
    setOpenBills(
      sales
        .filter((s) => s.status === 'posted' && s.balance_due > 0.004)
        .map((s) => ({ id: s.id, label: `${s.invoice_number ?? s.local_receipt_ref} · ${s.sale_date}`, due: s.balance_due }))
    )
  }

  async function submit() {
    setError(null)
    setBusy(true)
    try {
      if (!location) throw new Error('Choose a counter first.')
      const amt = Number(amount)
      if (!(amt > 0)) throw new Error('Enter the amount received.')
      let remaining = amt
      const allocations: Array<{ sale_id: string; amount: number }> = []
      for (const b of openBills) {
        if (remaining <= 0) break
        const alloc = Math.min(remaining, b.due)
        if (alloc > 0) {
          allocations.push({ sale_id: b.id, amount: money(alloc) })
          remaining = money(remaining - alloc)
        }
      }
      const payment = await recordCustomerCollection(
        {
          customer_id: selectedCustomer,
          location_id: location.id,
          amount: amt,
          payment_method: method,
          upi_app: method === 'upi' ? upiApp : undefined,
          transaction_ref: ref || undefined,
          allocations,
        },
        staff
      )
      setLastReceipt({
        number: payment.payment_number,
        amount: payment.amount,
        allocated: money(amt - payment.unallocated_amount),
        advance: payment.unallocated_amount,
      })
      setReceiptOpen(true)
      setAmount('')
      setRef('')
      if (selectedCustomer) await pickCustomer(selectedCustomer)
      toast('success', 'Collection recorded as a new payment. The original bill is unchanged.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the collection.')
    } finally {
      setBusy(false)
    }
  }

  const totalDue = openBills.reduce((s, b) => s + b.due, 0)

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <Card>
        <h2 className="text-[13px] font-bold text-navy mb-2">Customers with balances</h2>
        <div className="divide-y divide-[#eceff2] max-h-[420px] overflow-y-auto border border-line rounded-[3px]">
          {rows.filter((r) => !r.is_walk_in && (r.outstanding > 0 || r.advance > 0)).length === 0 ? (
            <div className="px-3 py-6 text-[12.5px] text-muted text-center">
              No outstanding balances. Credit bills and part payments appear here.
            </div>
          ) : (
            rows
              .filter((r) => !r.is_walk_in && (r.outstanding > 0 || r.advance > 0))
              .map((r) => (
                <button
                  key={r.customer_id}
                  className={`w-full text-left px-3 py-2 hover:bg-panel ${selectedCustomer === r.customer_id ? 'bg-[#e7edf4]' : ''}`}
                  onClick={() => void pickCustomer(r.customer_id)}
                >
                  <div className="flex justify-between gap-2 text-[12.5px]">
                    <div>
                      <div className="font-semibold text-ink">{r.name}</div>
                      <div className="text-[11px] text-muted">{r.phone ?? 'No phone'} · Last {r.last_purchase ?? '—'}</div>
                    </div>
                    <div className="text-right">
                      {r.outstanding > 0 ? <div className="text-warning font-semibold"><Money value={r.outstanding} /></div> : null}
                      {r.advance > 0 ? <div className="text-success text-[11px]">Advance <Money value={r.advance} /></div> : null}
                    </div>
                  </div>
                </button>
              ))
          )}
        </div>
      </Card>

      <Card>
        <h2 className="text-[13px] font-bold text-navy mb-2">Record a collection</h2>
        {!selectedCustomer ? (
          <div className="text-[12.5px] text-muted py-6 text-center">Pick a customer with a balance on the left.</div>
        ) : (
          <div className="space-y-3">
            <div className="text-[12px] text-muted">
              Outstanding: <strong className="text-navy"><Money value={totalDue} /></strong> across {openBills.length} bill{openBills.length === 1 ? '' : 's'}.
              Allocations settle oldest bills first.
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Amount received</label>
                <input type="number" min={0} step="any" className="field" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </div>
              <div>
                <label className="label">Method</label>
                <select className="field" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                  <option value="cash">Cash</option>
                  <option value="upi">UPI</option>
                  <option value="bank_transfer">Bank transfer</option>
                </select>
              </div>
            </div>
            {method === 'upi' ? (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">UPI app</label>
                  <select className="field" value={upiApp} onChange={(e) => setUpiApp(e.target.value)}>
                    {['GPay', 'PhonePe', 'Paytm', 'BHIM', 'Other UPI'].map((a) => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label">Reference</label>
                  <input className="field" value={ref} onChange={(e) => setRef(e.target.value)} />
                </div>
              </div>
            ) : null}
            <ErrorNote message={error} />
            <button className="btn btn-success" disabled={busy} onClick={() => void submit()}>
              {busy ? 'Recording…' : 'Record collection'}
            </button>
            <p className="text-[11px] text-muted">
              A collection never changes the original invoice. Anything above the outstanding balance stays as a customer advance.
            </p>
          </div>
        )}
      </Card>

      <Modal open={receiptOpen} onClose={() => setReceiptOpen(false)} title="Collection recorded" width={420}>
        {lastReceipt ? (
          <div className="space-y-2 text-[12.5px]">
            <div className="flex justify-between"><span className="text-muted">Receipt</span><strong>{lastReceipt.number}</strong></div>
            <div className="flex justify-between"><span className="text-muted">Amount received</span><Money value={lastReceipt.amount} /></div>
            <div className="flex justify-between"><span className="text-muted">Allocated to bills</span><Money value={lastReceipt.allocated} /></div>
            {lastReceipt.advance > 0 ? (
              <div className="flex justify-between"><span className="text-muted">Kept as advance</span><Money value={lastReceipt.advance} /></div>
            ) : null}
            <div className="text-[11px] text-muted pt-2">The bills keep their original totals and numbers. This receipt is a separate record.</div>
            <div className="flex justify-end pt-2">
              <button className="btn btn-primary" onClick={() => setReceiptOpen(false)}>Done</button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}

export const __walkin = SYSTEM_IDS.WALKIN_CUSTOMER
export { formatNum }
