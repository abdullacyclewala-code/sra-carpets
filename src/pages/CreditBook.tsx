import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { Phone, ArrowRight, X, Check, Wallet, TrendingDown } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { recordCustomerCollection } from '../services/sales'

/**
 * Credit book.
 *
 * The regulars. One card per party showing what they owe, what they last took,
 * and a single button to record whatever they hand over today. Collections
 * spread across their oldest bills first, which is what the shop expects.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

interface PartyRow {
  id: string
  name: string
  phone: string
  outstanding: number
  billCount: number
  oldestDue: string | null
  lines: Array<{ saleId: string; label: string; date: string; due: number }>
}

export function CreditBook() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const [collectFor, setCollectFor] = useState<PartyRow | null>(null)
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState<'owing' | 'all'>('owing')

  const parties = useLiveQuery(async () => {
    const [customers, sales] = await Promise.all([
      db.customers.filter((c) => c.is_active && !c.is_walk_in).toArray(),
      db.sales.where('status').equals('posted').toArray(),
    ])

    const map = new Map<string, PartyRow>()
    for (const c of customers) {
      map.set(c.id, {
        id: c.id,
        name: c.name,
        phone: c.phone ?? '',
        outstanding: 0,
        billCount: 0,
        oldestDue: null,
        lines: [],
      })
    }

    for (const s of sales) {
      if ((s.balance_due ?? 0) <= 0.004) continue
      const row = map.get(s.customer_id)
      if (!row) continue
      row.outstanding += s.balance_due
      row.billCount++
      row.lines.push({
        saleId: s.id,
        label: s.invoice_number ?? s.local_receipt_ref,
        date: s.sale_date,
        due: s.balance_due,
      })
      if (!row.oldestDue || s.sale_date < row.oldestDue) row.oldestDue = s.sale_date
    }

    const list = Array.from(map.values())
    for (const p of list) p.lines.sort((a, b) => a.date.localeCompare(b.date))
    return list.sort((a, b) => b.outstanding - a.outstanding || a.name.localeCompare(b.name))
  }, [], [] as PartyRow[])

  const visible = useMemo(() => {
    if (!parties) return []
    return filter === 'owing' ? parties.filter((p) => p.outstanding > 0.004) : parties
  }, [parties, filter])

  const totals = useMemo(() => {
    const owing = (parties ?? []).filter((p) => p.outstanding > 0.004)
    return {
      amount: owing.reduce((s, p) => s + p.outstanding, 0),
      parties: owing.length,
    }
  }, [parties])

  async function collect() {
    if (!collectFor || !staff || !location) return
    const value = Number(amount)
    if (!Number.isFinite(value) || value <= 0) {
      toast('warning', 'Enter the amount received.')
      return
    }
    setBusy(true)
    try {
      // oldest bills first
      let left = value
      const allocations: Array<{ sale_id: string; amount: number }> = []
      for (const line of collectFor.lines) {
        if (left <= 0.004) break
        const take = Math.min(left, line.due)
        allocations.push({ sale_id: line.saleId, amount: take })
        left -= take
      }

      if (left > 0.004) {
        toast('warning', `That is more than they owe (${rupee(collectFor.outstanding)}). Extra was not recorded.`)
      }

      await recordCustomerCollection(
        {
          customer_id: collectFor.id,
          location_id: location.id,
          amount: value - Math.max(0, left),
          payment_method: method,
          allocations,
        },
        staff
      )
      toast('success', `${rupee(value - Math.max(0, left))} received from ${collectFor.name}.`)
      setCollectFor(null)
      setAmount('')
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not record this payment.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="mb-3">
        <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Credit book</h1>
        <div className="text-[12px] text-muted">Regulars who take goods now and settle later</div>
      </div>

      {/* summary */}
      <div className="rounded-[20px] bg-gradient-to-br from-[#173F6B] to-[#0F2742] border border-line p-4 mb-4">
        <div className="text-[11.5px] text-muted">Outstanding across all parties</div>
        <div className="text-[30px] font-bold text-ink mono leading-none mt-1">{rupee(totals.amount)}</div>
        <div className="flex items-center gap-3 mt-2 text-[11.5px] text-muted">
          <span className="inline-flex items-center gap-1">
            <Wallet size={12} /> {totals.parties} part{totals.parties === 1 ? 'y' : 'ies'}
          </span>
          <span className="inline-flex items-center gap-1">
            <TrendingDown size={12} /> spread over open bills
          </span>
        </div>
      </div>

      <div className="flex gap-2 mb-3">
        {(
          [
            { key: 'owing', label: 'Who owes' },
            { key: 'all', label: 'All parties' },
          ] as const
        ).map((f) => (
          <button key={f.key} className={clsx('tab', filter === f.key && 'active')} onClick={() => setFilter(f.key)}>
            {f.label}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <div className="card p-10 text-center">
          <Wallet size={26} className="text-muted mx-auto mb-2" />
          <div className="text-[14px] font-semibold text-ink">
            {filter === 'owing' ? 'Nobody owes you anything' : 'No parties yet'}
          </div>
          <div className="text-[12px] text-muted mt-1">
            {filter === 'owing'
              ? 'Credit bills you create will show up here with what is still due.'
              : 'Add the people and shops you sell to.'}
          </div>
          <Link to="/customers" className="btn btn-primary mt-4 inline-flex">
            Parties <ArrowRight size={15} />
          </Link>
        </div>
      ) : (
        <div className="space-y-2">
          {visible.map((p) => (
            <div key={p.id} className="card p-3.5">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-accent/15 text-accent flex items-center justify-center text-[13px] font-bold shrink-0">
                  {p.name.slice(0, 2).toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-semibold text-ink truncate leading-tight">{p.name}</div>
                  <div className="text-[11.5px] text-muted flex items-center gap-2 mt-0.5">
                    {p.phone ? (
                      <a href={`tel:${p.phone}`} className="inline-flex items-center gap-1 text-accent">
                        <Phone size={11} /> {p.phone}
                      </a>
                    ) : (
                      <span>No phone</span>
                    )}
                    {p.billCount > 0 ? <span>· {p.billCount} open bill(s)</span> : null}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-[16px] font-bold text-ink mono leading-tight">
                    {p.outstanding > 0.004 ? rupee(p.outstanding) : '—'}
                  </div>
                  {p.oldestDue ? <div className="text-[10px] text-muted">since {p.oldestDue}</div> : null}
                </div>
              </div>

              {p.outstanding > 0.004 ? (
                <div className="flex gap-2 mt-3">
                  <button
                    className="btn btn-primary flex-1 !min-h-0 !py-2.5 text-[13.5px]"
                    onClick={() => {
                      setCollectFor(p)
                      setAmount('')
                    }}
                  >
                    <Check size={15} strokeWidth={2.6} /> Received payment
                  </button>
                  {p.lines.length === 1 ? (
                    <Link to={`/sales/${p.lines[0].saleId}`} className="btn btn-secondary !min-h-0 !py-2.5 !px-3">
                      <ArrowRight size={15} />
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {/* ---- collect sheet ---- */}
      {collectFor ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setCollectFor(null)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line p-4 safe-bottom">
            <div className="flex items-start justify-between mb-1">
              <div>
                <div className="text-[16px] font-bold text-ink">{collectFor.name}</div>
                <div className="text-[11.5px] text-muted">
                  Owes {rupee(collectFor.outstanding)} across {collectFor.lines.length} bill(s)
                </div>
              </div>
              <button onClick={() => setCollectFor(null)} className="text-muted" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            <div className="my-3">
              <label className="label">Amount received</label>
              <input
                className="field text-[20px] font-bold text-center"
                inputMode="decimal"
                autoFocus
                placeholder="0"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
              />
              <div className="flex gap-2 mt-2">
                <button
                  className="btn btn-secondary !min-h-0 !py-2 flex-1 text-[12.5px]"
                  onClick={() => setAmount(String(Math.round(collectFor.outstanding)))}
                >
                  Full {rupee(collectFor.outstanding)}
                </button>
                {[500, 1000, 2000].map((v) => (
                  <button
                    key={v}
                    className="btn btn-secondary !min-h-0 !py-2 flex-1 text-[12.5px]"
                    onClick={() => setAmount(String(v))}
                  >
                    {v >= 1000 ? `${v / 1000}k` : v}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex gap-2 mb-3">
              {(
                [
                  { key: 'cash', label: 'Cash' },
                  { key: 'upi', label: 'UPI' },
                  { key: 'bank_transfer', label: 'Bank' },
                ] as const
              ).map((m) => (
                <button
                  key={m.key}
                  onClick={() => setMethod(m.key)}
                  className={clsx(
                    'flex-1 rounded-xl py-2.5 text-[13px] font-semibold border transition',
                    method === m.key ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {collectFor.lines.length > 0 ? (
              <div className="panel p-2.5 mb-3 max-h-[26vh] overflow-y-auto">
                <div className="text-[10.5px] font-semibold text-muted uppercase tracking-wide mb-1.5">
                  Applied oldest first
                </div>
                {collectFor.lines.map((l) => (
                  <div key={l.saleId} className="flex items-center justify-between text-[12px] py-0.5">
                    <span className="text-muted">
                      {l.label} · {l.date}
                    </span>
                    <span className="mono text-ink">{rupee(l.due)}</span>
                  </div>
                ))}
              </div>
            ) : null}

            <button className="btn btn-primary w-full !min-h-[50px]" onClick={() => void collect()} disabled={busy}>
              {busy ? 'Saving…' : 'Record payment'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
