import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { Search, ReceiptText, X, ArrowRight, RotateCcw } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { formatNum } from '../../lib/sizeAndUnits'

/**
 * Bills.
 *
 * Every bill in one list, newest first, filterable by what is still unpaid.
 * A shopkeeper looks for two things here: today's takings, and who still owes.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

function isToday(date: string): boolean {
  return date === new Date().toISOString().slice(0, 10)
}

export function SalesList() {
  const staff = useAppStore((s) => s.currentStaff)
  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<'all' | 'unpaid' | 'returns'>('all')

  const bills = useLiveQuery(async () => {
    const [rows, locations, customers] = await Promise.all([
      db.sales.orderBy('created_at').reverse().toArray(),
      db.locations.toArray(),
      db.customers.toArray(),
    ])
    const lMap = new Map(locations.map((l) => [l.id, l.name]))
    const cMap = new Map(customers.map((c) => [c.id, c.name]))
    return rows.map((r) => ({
      ...r,
      counter_name: lMap.get(r.location_id) ?? '—',
      customer_name: cMap.get(r.customer_id) ?? 'Walk-in',
    }))
  }, [], [])

  const returns = useLiveQuery(async () => {
    const [rows, sales, customers] = await Promise.all([
      db.sales_returns.orderBy('created_at').reverse().toArray(),
      db.sales.toArray(),
      db.customers.toArray(),
    ])
    const sMap = new Map(sales.map((s) => [s.id, s]))
    const cMap = new Map(customers.map((c) => [c.id, c.name]))
    return rows.map((r) => ({
      ...r,
      invoice: sMap.get(r.sale_id)?.invoice_number ?? sMap.get(r.sale_id)?.local_receipt_ref ?? '—',
      customer_name: cMap.get(r.customer_id) ?? '—',
    }))
  }, [], [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (bills ?? []).filter((b) => {
      if (tab === 'unpaid' && (b.balance_due ?? 0) <= 0.004) return false
      if (!q) return true
      return (
        (b.invoice_number ?? '').toLowerCase().includes(q) ||
        (b.local_receipt_ref ?? '').toLowerCase().includes(q) ||
        b.customer_name.toLowerCase().includes(q)
      )
    })
  }, [bills, search, tab])

  const todayStats = useMemo(() => {
    const todays = (bills ?? []).filter((b) => b.status === 'posted' && isToday(b.sale_date))
    return {
      total: todays.reduce((s, b) => s + b.grand_total, 0),
      count: todays.length,
    }
  }, [bills])

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Bills</h1>
          <div className="text-[12px] text-muted">
            Today: <span className="text-accent font-semibold">{rupee(todayStats.total)}</span> · {todayStats.count} bill(s)
          </div>
        </div>
        <Link to="/sales/new" className="btn btn-primary !min-h-0 !py-2.5 !px-4 text-[13.5px]">
          New bill
        </Link>
      </div>

      <div className="flex gap-2 mb-3 overflow-x-auto">
        {(
          [
            { key: 'all', label: 'All bills' },
            { key: 'unpaid', label: 'Unpaid' },
            { key: 'returns', label: 'Returns' },
          ] as const
        ).map((t) => (
          <button key={t.key} className={clsx('tab', tab === t.key && 'active')} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      {tab !== 'returns' ? (
        <>
          <div className="relative mb-3">
            <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
            <input
              className="field field-icon"
              placeholder="Search bill number or party"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              inputMode="search"
            />
            {search ? (
              <button className="absolute right-3 top-1/2 -translate-y-1/2 text-muted" onClick={() => setSearch('')}>
                <X size={16} />
              </button>
            ) : null}
          </div>

          {filtered.length === 0 ? (
            <div className="card p-10 text-center">
              <ReceiptText size={27} className="text-muted mx-auto mb-2.5" />
              <div className="text-[15px] font-semibold text-ink">
                {tab === 'unpaid' ? 'Everything is paid up' : 'No bills yet'}
              </div>
              <div className="text-[12.5px] text-muted mt-1">
                {tab === 'unpaid'
                  ? 'No party owes you anything right now.'
                  : 'Ring up your first sale — it takes three taps.'}
              </div>
              {tab === 'all' ? (
                <Link to="/sales/new" className="btn btn-primary mt-4 inline-flex">
                  New bill <ArrowRight size={15} />
                </Link>
              ) : null}
            </div>
          ) : (
            <div className="card overflow-hidden divide-y divide-line">
              {filtered.map((b) => (
                <Link
                  key={b.id}
                  to={`/sales/${b.id}`}
                  className="px-4 py-3 flex items-center gap-3 active:bg-panel-raised transition"
                >
                  <div
                    className={clsx(
                      'w-9 h-9 rounded-lg flex items-center justify-center shrink-0',
                      (b.balance_due ?? 0) > 0.004 ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success'
                    )}
                  >
                    <ReceiptText size={16} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold text-ink truncate leading-tight">
                      {b.customer_name}
                    </div>
                    <div className="text-[11px] text-muted mt-0.5">
                      {b.invoice_number ?? b.local_receipt_ref} · {b.sale_date}
                      {!isToday(b.sale_date) ? '' : ' · today'}
                      {' · rung at '}
                      <span className="text-ink font-medium">{b.counter_name}</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[14px] font-bold text-ink mono leading-tight">{rupee(b.grand_total)}</div>
                    {(b.balance_due ?? 0) > 0.004 ? (
                      <div className="text-[10.5px] text-warning font-semibold">{rupee(b.balance_due)} due</div>
                    ) : (
                      <div className="text-[10.5px] text-success font-semibold">paid</div>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          {(returns ?? []).length === 0 ? (
            <div className="card p-10 text-center">
              <RotateCcw size={26} className="text-muted mx-auto mb-2.5" />
              <div className="text-[15px] font-semibold text-ink">No returns</div>
              <div className="text-[12.5px] text-muted mt-1">Open a bill to take items back.</div>
            </div>
          ) : (
            <div className="card overflow-hidden divide-y divide-line">
              {(returns ?? []).map((r) => (
                <Link key={r.id} to={`/sales/${r.sale_id}`} className="px-4 py-3 flex items-center gap-3 active:bg-panel-raised">
                  <div className="w-9 h-9 rounded-lg bg-warning/15 text-warning flex items-center justify-center shrink-0">
                    <RotateCcw size={16} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold text-ink truncate">{r.customer_name}</div>
                    <div className="text-[11px] text-muted">
                      Against {r.invoice} · {r.created_at.slice(0, 10)}
                    </div>
                  </div>
                  <div className="text-[14px] font-bold text-ink mono shrink-0">
                    {rupee(r.total_return_amount ?? 0)}
                  </div>
                </Link>
              ))}
            </div>
          )}
        </>
      )}

      {staff?.role === 'employee' ? (
        <div className="text-[11px] text-muted text-center mt-4">
          Showing bills for your assigned counters only.
        </div>
      ) : null}
      <div className="text-[10.5px] text-muted/70 text-center mt-4">
        {formatNum((bills ?? []).length)} bill(s) in your books
      </div>
    </div>
  )
}
