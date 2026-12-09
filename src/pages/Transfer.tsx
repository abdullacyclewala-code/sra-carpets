import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowRight, Check } from 'lucide-react'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { sendValueToCounter } from '../services/counterAmounts'
import { toQty } from '../services/inventory'
import { todayISODate } from '../lib/ids'
import type { Location } from '../types/domain'

/**
 * Send value from the main shop to a counter.
 *
 * Two numbers and a button. The counter keeps amounts, not items, so there is
 * nothing to search and nothing to name: type what the goods cost the shop and
 * what they will sell for, and the shop's shelf comes down by the cost.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function Transfer() {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const counters = useLiveQuery(
    () => db.locations.filter((l) => l.location_type === 'counter' && l.is_active).toArray(),
    [],
    [] as Location[]
  )
  const shopValue = useLiveQuery(async () => {
    const lots = await db.stock_lots.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).toArray()
    return Math.round(
      lots.filter((l) => l.remaining_qty > 0.0001).reduce((n, l) => n + (l.landed_unit_cost ?? l.unit_cost ?? 0) * l.remaining_qty, 0)
    )
  }, [], 0)

  const [counterId, setCounterId] = useState('')
  const counter = useMemo(
    () => counters.find((c) => c.id === counterId) ?? counters[0] ?? null,
    [counters, counterId]
  )

  const [cost, setCost] = useState('')
  const [sell, setSell] = useState('')
  const [day, setDay] = useState(todayISODate())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<{ selling: number; actual: number } | null>(null)

  const costN = Number(cost) || 0
  const sellN = Number(sell) || 0
  const margin = sellN - costN
  const tooMuch = costN > (shopValue ?? 0) + 1

  async function send() {
    if (!staff || !counter) return
    setBusy(true)
    setErr(null)
    try {
      const r = await sendValueToCounter(
        { location_id: counter.id, cost_value: costN, selling_value: sellN, day },
        staff
      )
      setDone({ selling: r.selling, actual: r.actual })
      toast('success', `${rupee(r.selling)} of goods moved to ${counter.name}.`)
      setCost('')
      setSell('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not move that value.')
    } finally {
      setBusy(false)
    }
  }

  if (!counter) {
    return (
      <div className="max-w-[720px] mx-auto">
        <div className="card p-4 text-[12px] text-muted">No counter yet. Add one in Locations first.</div>
      </div>
    )
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3 pb-10">
      <div>
        <h1 className="text-[18px] font-bold text-ink">Send to counter</h1>
        <p className="text-[12px] text-muted mt-0.5">
          Goods leave the shop by value. Nothing is named — the counter holds amounts.
        </p>
      </div>

      <div className="card p-4 space-y-3">
        <div>
          <label className="label">Counter</label>
          <select className="field" value={counter.id} onChange={(e) => setCounterId(e.target.value)}>
            {counters.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">Cost to you</label>
            <input
              className="field text-[22px] font-bold text-center"
              inputMode="decimal"
              placeholder="0"
              value={cost}
              onChange={(e) => setCost(e.target.value.replace(/[^\d.]/g, ''))}
            />
          </div>
          <div>
            <label className="label">Will sell for</label>
            <input
              className="field text-[22px] font-bold text-center"
              inputMode="decimal"
              placeholder="0"
              value={sell}
              onChange={(e) => setSell(e.target.value.replace(/[^\d.]/g, ''))}
            />
          </div>
        </div>

        <div className="rounded-xl border border-line divide-y divide-line">
          <MiniRow label="Shop's stock at cost" value={rupee(shopValue ?? 0)} />
          <MiniRow label="Cost going to 1st · Actual" value={rupee(costN)} />
          <MiniRow label="Selling going to 2nd · Selling" value={rupee(sellN)} accent />
          <MiniRow label="Difference kept at counter" value={rupee(Math.max(margin, 0))} />
        </div>

        <div>
          <label className="label">Day</label>
          <input className="field !w-[150px] text-[14px] font-semibold" type="date" value={day} onChange={(e) => setDay(e.target.value || todayISODate())} />
        </div>

        {tooMuch ? (
          <div className="text-[11.5px] text-warning">
            The shop is holding {rupee(shopValue ?? 0)} at cost — enter a smaller value.
          </div>
        ) : null}
        {sellN > 0 && sellN < costN ? (
          <div className="text-[11.5px] text-warning">The selling value cannot be less than the cost.</div>
        ) : null}
        {err ? <div className="text-[11.5px] text-danger">{err}</div> : null}

        <button
          className="btn btn-primary w-full !min-h-[48px] text-[15px]"
          disabled={busy || costN <= 0 || sellN < costN || tooMuch}
          onClick={() => void send()}
        >
          <ArrowRight size={16} /> {busy ? 'Moving…' : `Send ${rupee(sellN)} to ${counter.name}`}
        </button>
      </div>

      {done ? (
        <div className="card p-4 border-success/40 text-[12px]">
          <div className="flex items-center gap-2 text-success font-bold text-[13px]">
            <Check size={16} /> Moved
          </div>
          <div className="mt-1.5 text-muted">
            {counter.name} now holds {rupee(done.actual)} actual · {rupee(done.selling)} selling.
          </div>
        </div>
      ) : null}
    </div>
  )
}

function MiniRow({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className="text-[11.5px] text-muted">{label}</span>
      <span className={'mono text-[13px] font-semibold ' + (accent ? 'text-accent' : 'text-ink')}>{value}</span>
    </div>
  )
}

void toQty
