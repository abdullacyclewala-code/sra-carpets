import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, ErrorNote, Tabs, Stat } from '../components/ui'
import { formatNum, money } from '../lib/sizeAndUnits'
import { recordExpense, createExpenseCategory } from '../services/expenses'
import { openCashSession, closeCashSession, recordCashHandover, computeSessionSummary, cashDrawerBalance, recordCounterDayPayment } from '../services/cash'
import { accountBalances, trialBalanceTotals } from '../services/journal'
import { cashFlow, todayRange, monthRange } from '../services/reports'

type Tab = 'overview' | 'expenses' | 'cash' | 'ledger' | 'journals'

export function MoneyPage() {
  const [params, setParams] = useSearchParams()
  const tab = (params.get('tab') as Tab) ?? 'overview'
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'

  return (
    <div>
      <PageHeader
        title="Money & Accounts"
        subtitle="Cash, UPI and bank movements, expenses, cash accountability and balanced double-entry journals."
      />
      <Tabs<Tab>
        value={tab}
        onChange={(id) => setParams(id === 'overview' ? {} : { tab: id })}
        tabs={[
          { id: 'overview', label: 'Overview' },
          { id: 'expenses', label: 'Expenses' },
          { id: 'cash', label: 'Cash sessions & handovers' },
          { id: 'ledger', label: 'Accounts' },
          ...(isOwner ? [{ id: 'journals' as const, label: 'Journals' }] : []),
        ]}
      />
      {tab === 'overview' ? <Overview /> : null}
      {tab === 'expenses' ? <Expenses /> : null}
      {tab === 'cash' ? <CashSessions /> : null}
      {tab === 'ledger' ? (
        isOwner ? (
          <Ledger isOwner={isOwner} />
        ) : (
          <EmptyState
            title="Owner only"
            body="The account list shows cost of goods and profit, so it stays with the owner."
          />
        )
      ) : null}
      {tab === 'journals' && isOwner ? <Journals /> : null}
    </div>
  )
}

/**
 * What the shop holds right now. Daily in/out says how the day went; this says
 * what is in the drawer and in GPay at this moment, which is the number the
 * owner reconciles against.
 */
function MoneyPosition() {
  const live = useLiveQuery(async () => {
    const [balances, accounts, customers, suppliers, sales, purchases] = await Promise.all([
      accountBalances(),
      db.financial_accounts.toArray(),
      db.customers.toArray(),
      db.suppliers.toArray(),
      db.sales.toArray(),
      db.purchases.toArray(),
    ])
    const byId = new Map(balances.map((b) => [b.account_id, b.balance]))
    const sum = (types: string[]) =>
      money(
        accounts
          .filter((a) => types.includes(a.account_type))
          .reduce((n, a) => n + (byId.get(a.id) ?? 0), 0)
      )
    // Trade dues plus any opening figure the owner entered: both sit in these
    // two accounts, so the panel and the books can never disagree.
    const owedByCustomers = money(
      Math.max(
        0,
        sales.reduce((n, x) => n + (x.status === 'posted' ? x.balance_due ?? 0 : 0), 0) +
          (byId.get(SYSTEM_IDS.ACC_AR) ?? 0)
      )
    )
    const owedToParties = money(
      purchases.reduce((n, x) => n + (x.balance_payable ?? 0), 0) +
        Math.abs(byId.get(SYSTEM_IDS.ACC_AP) ?? 0)
    )
    return {
      cash: sum(['cash_drawer']),
      upi: sum(['upi']),
      bank: sum(['bank']),
      owedByCustomers,
      owedToParties,
      customerCount: customers.length,
      supplierCount: suppliers.length,
    }
  }, [], undefined)

  if (!live) return null
  return (
    <Card padded={false}>
      <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">
        What you hold right now
      </div>
      <div className="grid grid-cols-3 gap-px bg-line">
        <div className="bg-panel px-3 py-3">
          <div className="text-[10.5px] text-muted leading-none">Cash in hand</div>
          <div className="text-[17px] font-bold text-ink mono mt-1.5">
            <Money value={live.cash} />
          </div>
        </div>
        <div className="bg-panel px-3 py-3">
          <div className="text-[10.5px] text-muted leading-none">GPay / UPI</div>
          <div className="text-[17px] font-bold text-accent mono mt-1.5">
            <Money value={live.upi} />
          </div>
        </div>
        <div className="bg-panel px-3 py-3">
          <div className="text-[10.5px] text-muted leading-none">Bank</div>
          <div className="text-[17px] font-bold text-ink mono mt-1.5">
            <Money value={live.bank} />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-px bg-line border-t border-line">
        <div className="bg-panel px-3 py-2.5">
          <div className="text-[10.5px] text-muted">Customers owe you</div>
          <div className="text-[14px] font-semibold text-success mono">
            <Money value={live.owedByCustomers} />
          </div>
        </div>
        <div className="bg-panel px-3 py-2.5">
          <div className="text-[10.5px] text-muted">You owe parties</div>
          <div className="text-[14px] font-semibold text-danger mono">
            <Money value={live.owedToParties} />
          </div>
        </div>
      </div>
    </Card>
  )
}

function Overview() {
  const today = useMemo(() => todayRange(), [])
  const month = useMemo(() => monthRange(), [])
  const todayFlow = useLiveQuery(() => cashFlow(today), [], undefined)
  const monthFlow = useLiveQuery(() => cashFlow(month), [], undefined)
  const payments = useLiveQuery(async () => {
    const rows = await db.payments.orderBy('created_at').reverse().limit(20).toArray()
    const customers = new Map((await db.customers.toArray()).map((c) => [c.id, c.name]))
    const suppliers = new Map((await db.suppliers.toArray()).map((s) => [s.id, s.name]))
    const locations = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((p) => ({
      ...p,
      party:
        p.party_type === 'customer'
          ? customers.get(p.customer_id ?? '') ?? 'Customer'
          : p.party_type === 'supplier'
            ? suppliers.get(p.supplier_id ?? '') ?? 'Supplier'
            : 'Expense',
      location: locations.get(p.location_id) ?? '',
    }))
  }, [], [])

  return (
    <div className="space-y-3">
      <MoneyPosition />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Cash in (today)" value={<Money value={todayFlow?.cash_in ?? 0} />} hint={`Out ₹${formatNum(todayFlow?.cash_out ?? 0)}`} />
        <Stat label="UPI in (today)" value={<Money value={todayFlow?.upi_in ?? 0} />} hint="Check against your UPI statement" />
        <Stat label="Bank in (today)" value={<Money value={todayFlow?.bank_in ?? 0} />} hint="Check against your bank statement" />
        <Stat label="Net cash flow (today)" value={<Money value={todayFlow?.net_cash_flow ?? 0} />} tone={(todayFlow?.net_cash_flow ?? 0) >= 0 ? 'success' : 'danger'} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
        <Card className="xl:col-span-2" padded={false}>
          <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Recent payments & receipts</div>
          {payments.length === 0 ? (
            <EmptyState title="No payments yet" body="Bill payments, collections, supplier payments and refunds appear here." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr>
                    <th className="th">Receipt</th>
                    <th className="th">Date</th>
                    <th className="th">Party</th>
                    <th className="th">Method</th>
                    <th className="th">Counter</th>
                    <th className="th text-right">Amount</th>
                    <th className="th">Direction</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((p) => (
                    <tr key={p.id} className="row-hover">
                      <td className="td font-semibold">{p.payment_number}</td>
                      <td className="td">{p.payment_date}</td>
                      <td className="td">{p.party}</td>
                      <td className="td capitalize">
                        {p.payment_method === 'upi' ? `UPI${p.upi_app ? ` · ${p.upi_app}` : ''}` : p.payment_method.replace('_', ' ')}
                        {p.transaction_ref ? <div className="text-[10.5px] text-muted">Ref {p.transaction_ref}</div> : null}
                      </td>
                      <td className="td text-muted">{p.location}</td>
                      <td className="td text-right"><Money value={p.amount} /></td>
                      <td className="td">
                        <Badge tone={p.direction === 'inbound' ? 'success' : 'warning'}>{p.direction === 'inbound' ? 'In' : 'Out'}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card>
          <h2 className="text-[13px] font-bold text-ink mb-2">This month</h2>
          <div className="space-y-1.5 text-[12.5px]">
            <Line label="Cash received" value={<Money value={monthFlow?.cash_in ?? 0} />} />
            <Line label="Cash paid out" value={<Money value={monthFlow?.cash_out ?? 0} />} />
            <Line label="UPI received" value={<Money value={monthFlow?.upi_in ?? 0} />} />
            <Line label="Bank received" value={<Money value={monthFlow?.bank_in ?? 0} />} />
            <div className="border-t border-line pt-1.5">
              <Line label="Net cash flow" value={<strong><Money value={monthFlow?.net_cash_flow ?? 0} /></strong>} />
            </div>
          </div>
          <p className="text-[11px] text-muted mt-3">
            A receipt is not new revenue. Sales are counted once at posting; collections only settle receivables.
          </p>
        </Card>
      </div>
    </div>
  )
}

function Line({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted">{label}</span>
      {value}
    </div>
  )
}

function Expenses() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const location = useAppStore((s) => s.currentLocation)
  const categories = useLiveQuery(() => db.expense_categories.toArray(), [], [])
  const expenses = useLiveQuery(async () => {
    const rows = await db.expenses.orderBy('created_at').reverse().toArray()
    const cats = new Map((await db.expense_categories.toArray()).map((c) => [c.id, c.name]))
    const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((e) => ({ ...e, category: cats.get(e.category_id) ?? e.category_name_snapshot, location: locs.get(e.location_id) ?? '' }))
  }, [], [])

  const [categoryId, setCategoryId] = useState('')
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [payee, setPayee] = useState('')
  const [notes, setNotes] = useState('')
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [newCat, setNewCat] = useState('')

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Record expense</h2>
        <div className="space-y-2">
          <div>
            <label className="label">Category</label>
            <select className="field" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Choose…</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Amount</label>
              <input className="field" type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div>
              <label className="label">Paid by</label>
              <select className="field" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="bank_transfer">Bank</option>
              </select>
            </div>
            <div>
              <label className="label">Date</label>
              <input className="field" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div>
              <label className="label">Payee</label>
              <input className="field" value={payee} onChange={(e) => setPayee(e.target.value)} />
            </div>
          </div>
          <div>
            <label className="label">Notes</label>
            <input className="field" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
          <div className="text-[11.5px] text-muted">Counter: {location?.name}</div>
          <ErrorNote message={error} />
          <button
            className="btn btn-primary w-full"
            disabled={busy}
            onClick={() => {
              void (async () => {
                setError(null)
                setBusy(true)
                try {
                  if (!location) throw new Error('Pick a counter first.')
                  if (!categoryId) throw new Error('Choose a category.')
                  if (!(Number(amount) > 0)) throw new Error('Enter an amount greater than zero.')
                  await recordExpense(
                    { category_id: categoryId, location_id: location.id, amount: Number(amount), payment_method: method, payee: payee || undefined, notes: notes || undefined, expense_date: date },
                    staff
                  )
                  toast('success', 'Expense recorded with a balanced journal entry.')
                  setAmount('')
                  setPayee('')
                  setNotes('')
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not record the expense.')
                } finally {
                  setBusy(false)
                }
              })()
            }}
          >
            Record expense
          </button>
          <div className="border-t border-line pt-2 mt-2">
            <label className="label">Add a category</label>
            <div className="flex gap-1">
              <input className="field" value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="e.g. Insurance" />
              <button
                className="btn btn-secondary"
                onClick={() => {
                  void (async () => {
                    try {
                      await createExpenseCategory(newCat, staff)
                      setNewCat('')
                    } catch (err) {
                      toast('error', err instanceof Error ? err.message : 'Could not add category.')
                    }
                  })()
                }}
              >
                Add
              </button>
            </div>
          </div>
        </div>
      </Card>

      <Card padded={false} className="xl:col-span-2">
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Expenses</div>
        {expenses.length === 0 ? (
          <EmptyState title="No expenses recorded" body="Rent, wages, transport, electricity and repairs all live here with a balanced journal each." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Expense</th>
                  <th className="th">Date</th>
                  <th className="th">Category</th>
                  <th className="th">Counter</th>
                  <th className="th">Paid by</th>
                  <th className="th">Payee</th>
                  <th className="th text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {expenses.map((e) => (
                  <tr key={e.id} className="row-hover">
                    <td className="td font-semibold">{e.expense_number}</td>
                    <td className="td">{e.expense_date}</td>
                    <td className="td">{e.category}</td>
                    <td className="td text-muted">{e.location}</td>
                    <td className="td capitalize">{e.payment_method.replace('_', ' ')}</td>
                    <td className="td text-muted">{e.payee ?? '—'}</td>
                    <td className="td text-right"><Money value={e.amount} /></td>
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

function CashSessions() {
  const staff = useAppStore((s) => s.currentStaff)!
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)
  const isOwner = staff.role === 'owner'

  const openSession = useLiveQuery(async () => {
    if (!location) return undefined
    return db.cash_sessions.where('location_id').equals(location.id).filter((s) => s.status === 'open').first()
  }, [location?.id], undefined)
  const summary = useLiveQuery(async () => (openSession ? computeSessionSummary(openSession.id) : null), [openSession?.id], null)
  const drawer = useLiveQuery(async () => (location ? cashDrawerBalance(location.id) : 0), [location?.id], 0)
  const history = useLiveQuery(async () => {
    const rows = await db.cash_sessions.where('status').equals('closed').reverse().sortBy('closed_at')
    const staffNames = new Map((await db.staff_members.toArray()).map((s) => [s.id, s.full_name]))
    const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.slice(0, 20).map((s) => ({ ...s, staff_name: staffNames.get(s.staff_id) ?? s.staff_name_snapshot ?? '', location: locs.get(s.location_id) ?? '' }))
  }, [], [])
  const handovers = useLiveQuery(async () => {
    const rows = await db.cash_handovers.orderBy('handed_over_at').reverse().limit(15).toArray()
    const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((h) => ({ ...h, location: locs.get(h.from_location_id) ?? '' }))
  }, [], [])

  const [openingCash, setOpeningCash] = useState('')
  const [counted, setCounted] = useState('')
  const [closingNotes, setClosingNotes] = useState('')
  const [handoverAmount, setHandoverAmount] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <Card>
          <h2 className="text-[13px] font-bold text-ink mb-1">Cash drawer · {location?.name}</h2>
          <div className="stat-value mb-3"><Money value={drawer ?? 0} /></div>
          {openSession ? (
            <div className="space-y-2">
              <div className="panel px-3 py-2 text-[12px] space-y-1">
                <Line label="Opening cash" value={<Money value={summary?.opening ?? openSession.opening_cash} />} />
                <Line label="Cash sales" value={<Money value={summary?.cash_sales ?? 0} />} />
                <Line label="Cash collections" value={<Money value={summary?.cash_collections ?? 0} />} />
                <Line label="Cash refunds" value={<Money value={-(summary?.cash_refunds ?? 0)} />} />
                <Line label="Cash expenses" value={<Money value={-(summary?.cash_expenses ?? 0)} />} />
                <Line label="Handed to owner" value={<Money value={-(summary?.handovers ?? 0)} />} />
                <div className="border-t border-line pt-1 font-semibold">
                  <Line label="Expected in drawer" value={<Money value={summary?.expected_cash ?? 0} />} />
                </div>
              </div>
              {summary && summary.handovers === 0 && (summary.cash_sales > 0 || summary.cash_collections > 0) ? (
                <div className="text-[11px] text-muted">
                  Remember to hand over cash to the owner from time to time — it is recorded separately and reduces the drawer.
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">Counted cash</label>
                  <input className="field" type="number" min={0} step="any" value={counted} onChange={(e) => setCounted(e.target.value)} />
                </div>
                <div className="flex items-end">
                  <div className="w-full">
                    <div className="label">Difference</div>
                    <div className={`field !bg-panel mono text-right font-semibold ${counted !== '' && summary ? Number(counted) - summary.expected_cash < 0 ? 'text-danger' : 'text-success' : ''}`}>
                      {counted === '' || !summary ? '—' : <Money value={money(Number(counted) - summary.expected_cash)} />}
                    </div>
                  </div>
                </div>
              </div>
              <div>
                <label className="label">Closing notes</label>
                <input className="field" value={closingNotes} onChange={(e) => setClosingNotes(e.target.value)} />
              </div>
              <ErrorNote message={error} />
              <div className="flex gap-2">
                <button
                  className="btn btn-primary flex-1"
                  disabled={busy || counted === ''}
                  onClick={() => {
                    void (async () => {
                      setError(null)
                      setBusy(true)
                      try {
                        const res = await closeCashSession({ session_id: openSession.id, counted_cash: Number(counted), notes: closingNotes || undefined }, staff)
                        toast(
                          res.difference === 0 ? 'success' : 'warning',
                          res.difference === 0
                            ? 'Cash session closed. Counted cash matched exactly.'
                            : `Cash session closed. Difference of ₹${formatNum(res.difference ?? 0)} recorded — never hidden or adjusted away.`
                        )
                        setCounted('')
                        setClosingNotes('')
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Could not close the session.')
                      } finally {
                        setBusy(false)
                      }
                    })()
                  }}
                >
                  Close session
                </button>
              </div>
              <div className="border-t border-line pt-2">
                <label className="label">Hand over to owner</label>
                <div className="flex gap-1">
                  <input className="field" type="number" min={0} step="any" value={handoverAmount} onChange={(e) => setHandoverAmount(e.target.value)} />
                  <button
                    className="btn btn-secondary"
                    onClick={() => {
                      void (async () => {
                        try {
                          if (!location) throw new Error('Pick a counter.')
                          await recordCashHandover({ location_id: location.id, cash_session_id: openSession.id, amount: Number(handoverAmount) }, staff)
                          toast('success', 'Handover recorded. The counter drawer is reduced accordingly.')
                          setHandoverAmount('')
                        } catch (err) {
                          toast('error', err instanceof Error ? err.message : 'Could not record handover.')
                        }
                      })()
                    }}
                  >
                    Record
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[12px] text-muted">No open cash session at this counter.</div>
              <div>
                <label className="label">Opening cash</label>
                <input className="field" type="number" min={0} step="any" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} />
              </div>
              <button
                className="btn btn-primary w-full"
                onClick={() => {
                  void (async () => {
                    try {
                      if (!location) throw new Error('Pick a counter.')
                      await openCashSession({ location_id: location.id, staff_id: staff.id, opening_cash: Number(openingCash) || 0 }, staff)
                      toast('success', 'Cash session opened. Counted cash will be compared with expected cash at close.')
                      setOpeningCash('')
                    } catch (err) {
                      toast('error', err instanceof Error ? err.message : 'Could not open the session.')
                    }
                  })()
                }}
              >
                Open cash session
              </button>
            </div>
          )}
        </Card>

        <CounterDayPaymentCard />

        <Card padded={false} className="lg:col-span-2">
          <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Closed sessions</div>
          {history.length === 0 ? (
            <EmptyState title="No closed sessions yet" body="Every close records counted cash, expected cash, and the exact difference." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr>
                    <th className="th">Closed</th>
                    <th className="th">Counter</th>
                    <th className="th">Staff</th>
                    <th className="th text-right">Opening</th>
                    <th className="th text-right">Expected</th>
                    <th className="th text-right">Counted</th>
                    <th className="th text-right">Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((s) => (
                    <tr key={s.id}>
                      <td className="td">{s.closed_at?.slice(0, 16).replace('T', ' ')}</td>
                      <td className="td">{s.location}</td>
                      <td className="td">{s.staff_name}</td>
                      <td className="td text-right"><Money value={s.opening_cash} /></td>
                      <td className="td text-right"><Money value={s.expected_cash} /></td>
                      <td className="td text-right"><Money value={s.counted_cash} /></td>
                      <td className="td text-right">
                        <span className={(s.cash_difference ?? 0) === 0 ? 'text-success' : (s.cash_difference ?? 0) < 0 ? 'text-danger' : 'text-warning'}>
                          <Money value={s.cash_difference} />
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Cash handovers</div>
        {handovers.length === 0 ? (
          <EmptyState title="No handovers yet" body="When counter cash is handed to the owner, record it here so the counter balance stays correct." />
        ) : (
          <div className="divide-y divide-[#eceff2]">
            {handovers.map((h) => (
              <div key={h.id} className="px-4 py-2 flex items-center justify-between text-[12.5px]">
                <div>
                  <div className="font-semibold">{h.location}</div>
                  <div className="text-[11px] text-muted">{h.handed_over_at.slice(0, 16).replace('T', ' ')} {h.notes ? `· ${h.notes}` : ''}</div>
                </div>
                <Money value={h.amount} />
              </div>
            ))}
          </div>
        )}
      </Card>
      {isOwner ? null : (
        <div className="text-[11px] text-muted">You can open and close your own session and record handovers. Owner-only reports are in Reports.</div>
      )}
    </div>
  )
}

/**
 * What a counter pays the shop at night.
 *
 * A counter takes the shop's goods and hands back the day's takings. Both kinds
 * of money matter: cash out of the counter's drawer and GPay out of its account,
 * so the shop's own figures stay true and nothing is left sitting at a counter.
 */
function CounterDayPaymentCard() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const [counterId, setCounterId] = useState('')
  const [cash, setCash] = useState('')
  const [upi, setUpi] = useState('')
  const [busy, setBusy] = useState(false)

  const counters = useLiveQuery(
    async () => db.locations.filter((l) => l.is_active && l.location_type === 'counter').toArray(),
    [],
    []
  )
  const held = useLiveQuery(
    async () => (counterId ? cashDrawerBalance(counterId) : 0),
    [counterId],
    0
  )
  const chosen = counters.find((c) => c.id === counterId)

  return (
    <Card>
      <div className="text-[13px] font-bold text-ink mb-1">Counter pays the shop</div>
      <div className="text-[11.5px] text-muted mb-3">
        At closing, record what the counter is giving back — cash, GPay, or both.
      </div>
      {counters.length === 0 ? (
        <div className="text-[12px] text-muted">No counters set up yet.</div>
      ) : (
        <div className="space-y-2">
          <div>
            <label className="label">Counter</label>
            <select className="field" value={counterId} onChange={(e) => setCounterId(e.target.value)}>
              <option value="">Choose…</option>
              {counters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          {chosen ? (
            <div className="text-[11.5px] text-muted">
              Holds <span className="text-ink font-semibold">₹{formatNum(held ?? 0)}</span> in cash right now.
            </div>
          ) : null}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Cash given</label>
              <input
                className="field"
                type="number"
                min={0}
                step="any"
                value={cash}
                onChange={(e) => setCash(e.target.value)}
                placeholder="0"
              />
            </div>
            <div>
              <label className="label">GPay given</label>
              <input
                className="field"
                type="number"
                min={0}
                step="any"
                value={upi}
                onChange={(e) => setUpi(e.target.value)}
                placeholder="0"
              />
            </div>
          </div>
          <button
            className="btn btn-primary w-full"
            disabled={busy || !counterId}
            onClick={() => {
              void (async () => {
                setBusy(true)
                try {
                  const res = await recordCounterDayPayment(
                    {
                      location_id: counterId,
                      cash_amount: Number(cash) || 0,
                      upi_amount: Number(upi) || 0,
                    },
                    staff
                  )
                  toast(
                    'success',
                    `Recorded: ₹${formatNum(res.cash)} cash and ₹${formatNum(res.upi)} GPay from ${chosen?.name ?? 'the counter'} to the shop.`
                  )
                  setCash('')
                  setUpi('')
                } catch (err) {
                  toast('error', err instanceof Error ? err.message : 'Could not record the day payment.')
                } finally {
                  setBusy(false)
                }
              })()
            }}
          >
            Record day payment
          </button>
        </div>
      )}
    </Card>
  )
}

function Ledger({ isOwner }: { isOwner: boolean }) {
  const balances = useLiveQuery(async () => {
    const rows = await accountBalances()
    const accounts = new Map((await db.financial_accounts.toArray()).map((a) => [a.id, a]))
    return rows
      .map((b) => ({ ...b, account: accounts.get(b.account_id) }))
      .filter((b) => b.account)
      .sort((a, b) => (a.account!.code < b.account!.code ? -1 : 1))
  }, [], [])
  const trial = useLiveQuery(() => trialBalanceTotals(), [], undefined)

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <Card padded={false} className="xl:col-span-2">
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Account balances</div>
        {balances.length === 0 ? (
          <EmptyState title="No financial activity yet" body="Sales, purchases, payments, expenses and opening stock post balanced journals automatically." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Code</th>
                  <th className="th">Account</th>
                  <th className="th">Type</th>
                  <th className="th text-right">Debit</th>
                  <th className="th text-right">Credit</th>
                  <th className="th text-right">Balance</th>
                </tr>
              </thead>
              <tbody>
                {balances.map((b) => (
                  <tr key={b.account_id}>
                    <td className="td mono text-[11.5px]">{b.account!.code}</td>
                    <td className="td">{b.account!.name}</td>
                    <td className="td capitalize text-muted">{b.account!.account_type.replace(/_/g, ' ')}</td>
                    <td className="td text-right"><Money value={b.debit} /></td>
                    <td className="td text-right"><Money value={b.credit} /></td>
                    <td className="td text-right font-semibold"><Money value={b.balance} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Trial balance</h2>
        <div className="space-y-1.5 text-[12.5px]">
          <Line label="Total debit" value={<Money value={trial?.debit ?? 0} />} />
          <Line label="Total credit" value={<Money value={trial?.credit ?? 0} />} />
          <div className="border-t border-line pt-1.5">
            <Badge tone={trial?.balanced ? 'success' : 'danger'}>{trial?.balanced ? 'Balanced to the paisa' : 'Out of balance'}</Badge>
          </div>
        </div>
        <p className="text-[11px] text-muted mt-3">
          Every posted event writes equal debit and credit lines. {isOwner ? 'See Journals for the full audit trail.' : ''}
        </p>
      </Card>
    </div>
  )
}

function Journals() {
  const entries = useLiveQuery(async () => {
    const rows = await db.journal_entries.orderBy('created_at').reverse().limit(100).toArray()
    const lines = await db.journal_lines.toArray()
    const accounts = new Map((await db.financial_accounts.toArray()).map((a) => [a.id, a]))
    return rows.map((e) => ({
      ...e,
      lines: lines
        .filter((l) => l.journal_entry_id === e.id)
        .map((l) => ({ ...l, account: accounts.get(l.account_id)?.name ?? l.account_id })),
    }))
  }, [], [])
  const [expanded, setExpanded] = useState<string | null>(null)

  return (
    <Card padded={false}>
      <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Journal entries (most recent 100)</div>
      {entries.length === 0 ? (
        <EmptyState title="No journals yet" body="Every posted transaction creates its own balanced journal automatically." />
      ) : (
        <div className="divide-y divide-[#eceff2]">
          {entries.map((e) => (
            <div key={e.id}>
              <button className="w-full text-left px-4 py-2.5 hover:bg-panel flex flex-wrap items-center justify-between gap-2" onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                <div>
                  <div className="text-[12.5px] font-semibold text-ink">
                    {e.entry_number} · {e.description}
                    {e.is_reversal ? <Badge tone="danger">Reversal</Badge> : null}
                  </div>
                  <div className="text-[11px] text-muted">{e.entry_date} · {e.reference_type}</div>
                </div>
                <div className="text-[12px] text-right">
                  <div>Dr <Money value={e.total_debit} /> · Cr <Money value={e.total_credit} /></div>
                  <Badge tone={Math.abs(e.total_debit - e.total_credit) < 0.005 ? 'success' : 'danger'}>
                    {Math.abs(e.total_debit - e.total_credit) < 0.005 ? 'Balanced' : 'Unbalanced!'}
                  </Badge>
                </div>
              </button>
              {expanded === e.id ? (
                <div className="px-4 pb-3 bg-panel">
                  <table className="w-full text-[12px]">
                    <thead>
                      <tr>
                        <th className="th !bg-transparent">Account</th>
                        <th className="th !bg-transparent">Memo</th>
                        <th className="th !bg-transparent text-right">Debit</th>
                        <th className="th !bg-transparent text-right">Credit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {e.lines.map((l) => (
                        <tr key={l.id}>
                          <td className="td !border-0">{l.account}</td>
                          <td className="td !border-0 text-muted">{l.memo ?? ''}</td>
                          <td className="td !border-0 text-right">{l.debit > 0 ? <Money value={l.debit} /> : ''}</td>
                          <td className="td !border-0 text-right">{l.credit > 0 ? <Money value={l.credit} /> : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}

export { SYSTEM_IDS }
