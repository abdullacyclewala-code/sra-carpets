import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Store, ArrowLeft, Check, ArrowRight } from 'lucide-react'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import {
  counterAmounts,
  counterDays,
  recordCounterPayment,
  sendValueToCounter,
  setUpCounterValue,
  DEFAULT_COUNTER_PROFIT_PCT,
  type CounterPaymentResult,
} from '../services/counterAmounts'
import { todayISODate } from '../lib/ids'
import type { Location } from '../types/domain'

/**
 * Counter — amounts only.
 *
 * The counter keeps no named stock. It holds two running figures: what its
 * goods cost the shop, and what they will sell for. Everything here is money.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function Counter() {
  const counters = useLiveQuery(
    () => db.locations.filter((l) => l.location_type === 'counter' && l.is_active).toArray(),
    [],
    [] as Location[]
  )
  const [activeId, setActiveId] = useState<string | null>(null)
  const counter = useMemo(
    () => (activeId ? (counters ?? []).find((c) => c.id === activeId) ?? null : null),
    [counters, activeId]
  )

  if (!counter) {
    return (
      <div className="max-w-[720px] mx-auto space-y-3">
        <div>
          <h1 className="text-[18px] font-bold text-ink">Counter</h1>
          <p className="text-[12px] text-muted mt-0.5">
            Each counter holds two amounts — what its goods cost you, and what they sell for.
          </p>
        </div>
        {(counters ?? []).length === 0 ? (
          <div className="card p-4 text-[12px] text-muted">No counter yet. Add one in Locations.</div>
        ) : (
          (counters ?? []).map((c) => (
            <button key={c.id} onClick={() => setActiveId(c.id)} className="card p-4 w-full text-left hover:border-accent">
              <div className="flex items-center gap-2">
                <Store size={16} className="text-accent" />
                <span className="text-[15px] font-bold text-ink">{c.name}</span>
              </div>
              <div className="text-[11px] text-muted mt-1">Tap to open →</div>
            </button>
          ))
        )}
      </div>
    )
  }

  return <CounterPanel counter={counter} onBack={() => setActiveId(null)} />
}

function CounterPanel({ counter, onBack }: { counter: Location; onBack: () => void }) {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)
  const [tab, setTab] = useState<'pay' | 'stock'>('pay')

  const [received, setReceived] = useState('')
  const [pct, setPct] = useState(String(Math.round(DEFAULT_COUNTER_PROFIT_PCT * 100)))
  const [day, setDay] = useState(todayISODate())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<CounterPaymentResult | null>(null)

  /** goods from the shop, by value */
  const [costIn, setCostIn] = useState('')
  const [sellIn, setSellIn] = useState('')
  const [stockDay, setStockDay] = useState(todayISODate())
  /** the counter's own opening value */
  const [openSell, setOpenSell] = useState('')

  const held = useLiveQuery(() => counterAmounts(counter.id), [counter.id], null)
  const history = useLiveQuery(() => counterDays(counter.id), [counter.id], [])

  const receivedN = Number(received) || 0
  const pctN = Math.min(Math.max(Number(pct) || 0, 0), 99.99)
  const profitN = Math.round(receivedN * (pctN / 100) * 100) / 100
  const actualN = Math.round((receivedN - profitN) * 100) / 100
  const tooMuch = receivedN > 0 && receivedN > (held?.selling ?? 0) + 0.01

  async function pay() {
    if (!staff) return
    setBusy(true)
    setErr(null)
    try {
      const r = await recordCounterPayment(
        { location_id: counter.id, received: receivedN, profit_pct: pctN / 100, day },
        staff
      )
      setDone(r)
      setReceived('')
      toast('success', `${rupee(r.received)} received — ${rupee(r.profit)} profit.`)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not record this payment.')
    } finally {
      setBusy(false)
    }
  }

  async function sendFromShop() {
    if (!staff) return
    setBusy(true)
    setErr(null)
    try {
      await sendValueToCounter(
        {
          location_id: counter.id,
          cost_value: Number(costIn) || 0,
          selling_value: Number(sellIn) || 0,
          day: stockDay,
        },
        staff
      )
      toast('success', `Goods worth ${rupee(Number(sellIn) || 0)} moved to ${counter.name}.`)
      setCostIn('')
      setSellIn('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not move that value.')
    } finally {
      setBusy(false)
    }
  }

  async function setOpening() {
    if (!staff) return
    setBusy(true)
    setErr(null)
    try {
      await setUpCounterValue(
        { location_id: counter.id, selling_value: Number(openSell) || 0, day: stockDay },
        staff
      )
      toast('success', `Counter now holds ${rupee(Number(openSell) || 0)} of goods.`)
      setOpenSell('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not set that value.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3 pb-10">
      <button className="btn btn-secondary !min-h-0 !py-2 !px-3 text-[13px]" onClick={onBack}>
        <ArrowLeft size={15} /> All counters
      </button>

      <div className="card p-4">
        <div className="text-[15px] font-bold text-ink">{counter.name}</div>

        <div className="grid grid-cols-2 gap-2 mt-3">
          <div className="rounded-xl border border-line p-2.5">
            <div className="text-[10.5px] text-muted leading-none">1st · Actual</div>
            <div className="text-[18px] font-bold text-ink mono mt-1">{rupee(held?.actual ?? 0)}</div>
            <div className="text-[9.5px] text-muted mt-0.5">what the goods cost you</div>
          </div>
          <div className="rounded-xl border border-line p-2.5">
            <div className="text-[10.5px] text-muted leading-none">2nd · Selling</div>
            <div className="text-[18px] font-bold text-accent mono mt-1">{rupee(held?.selling ?? 0)}</div>
            <div className="text-[9.5px] text-muted mt-0.5">what they will sell for</div>
          </div>
        </div>
      </div>

      <div className="flex gap-1.5">
        <button
          className={'flex-1 rounded-lg py-2 text-[12.5px] font-semibold border ' + (tab === 'pay' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')}
          onClick={() => setTab('pay')}
        >
          Payment received
        </button>
        <button
          className={'flex-1 rounded-lg py-2 text-[12.5px] font-semibold border ' + (tab === 'stock' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')}
          onClick={() => setTab('stock')}
        >
          Goods & value
        </button>
      </div>

      {err ? <div className="card p-3 border-danger/40"><div className="text-[12px] text-danger">{err}</div></div> : null}

      {tab === 'pay' ? (
        <>
          <div className="card p-4 space-y-3">
            <div>
              <label className="label">Payment received</label>
              <input
                className="field text-[26px] font-bold text-center"
                inputMode="decimal"
                placeholder="0"
                value={received}
                onChange={(e) => setReceived(e.target.value.replace(/[^\d.]/g, ''))}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Profit %</label>
                <input
                  className="field text-[18px] font-semibold text-center"
                  inputMode="decimal"
                  value={pct}
                  onChange={(e) => setPct(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <label className="label">Day</label>
                <input
                  className="field text-[14px] font-semibold"
                  type="date"
                  value={day}
                  max={todayISODate()}
                  onChange={(e) => setDay(e.target.value || todayISODate())}
                />
              </div>
            </div>

            <div className="rounded-xl border border-line divide-y divide-line">
              <Row label="Sale (main shop)" value={rupee(receivedN)} strong />
              <Row label={`Profit at ${pctN}%`} value={rupee(profitN)} accent />
              <Row label="Cost of those goods" value={rupee(actualN)} />
              <Row label="1st · Actual after" value={rupee((held?.actual ?? 0) - actualN)} />
              <Row label="2nd · Selling after" value={rupee((held?.selling ?? 0) - receivedN)} />
            </div>

            {tooMuch ? (
              <div className="text-[11.5px] text-warning">
                The counter is only holding {rupee(held?.selling ?? 0)} of goods. Send stock to it first.
              </div>
            ) : null}

            <button
              className="btn btn-primary w-full !min-h-[48px] text-[15px]"
              disabled={busy || receivedN <= 0 || tooMuch}
              onClick={() => void pay()}
            >
              {busy ? 'Saving…' : 'Receive this payment'}
            </button>
          </div>

          {done ? (
            <div className="card p-4 border-success/40">
              <div className="flex items-center gap-2 text-success">
                <Check size={16} />
                <span className="text-[13.5px] font-bold">Received — {done.day}</span>
              </div>
              <div className="mt-2 space-y-1 text-[12px]">
                <div>Sale <b>{rupee(done.received)}</b> · profit <b className="text-accent">{rupee(done.profit)}</b></div>
                <div className="text-muted">
                  Counter now: {rupee(done.actual_left)} actual · {rupee(done.selling_left)} selling
                </div>
              </div>
            </div>
          ) : null}

          {history && history.length > 0 ? (
            <div className="card p-3">
              <div className="text-[12px] font-semibold text-ink mb-2">Past payments</div>
              {history.slice(0, 12).map((h) => (
                <div key={h.id} className="flex items-center justify-between text-[11.5px] py-1 border-b border-line last:border-0">
                  <span className="text-muted">{h.day}</span>
                  <span className="mono font-semibold">{rupee(h.received)}</span>
                  <span className="mono text-accent">+{rupee(h.profit)}</span>
                  <span className="text-[10px] text-muted">{Math.round(h.profit_pct * 100)}%</span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="card p-4 space-y-3">
            <div className="text-[13.5px] font-bold text-ink">Goods from the main shop</div>
            <p className="text-[11.5px] text-muted">
              Enter what these goods cost you and what they will sell for. The shop's stock goes down by
              the same cost. Nothing is sold, nothing is named.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Cost to you</label>
                <input
                  className="field text-[16px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder="8500"
                  value={costIn}
                  onChange={(e) => setCostIn(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <label className="label">Will sell for</label>
                <input
                  className="field text-[16px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder={String(Math.round((Number(costIn) || 0) / 0.85))}
                  value={sellIn}
                  onChange={(e) => setSellIn(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
            </div>
            <div>
              <label className="label">Day</label>
              <input
                className="field text-[14px] font-semibold !w-[150px]"
                type="date"
                value={stockDay}
                onChange={(e) => setStockDay(e.target.value || todayISODate())}
              />
            </div>
            <button
              className="btn btn-primary w-full"
              disabled={busy || !(Number(costIn) > 0) || Number(sellIn) < Number(costIn)}
              onClick={() => void sendFromShop()}
            >
              <ArrowRight size={16} /> Send to {counter.name}
            </button>
          </div>

          <div className="card p-4 space-y-3">
            <div className="text-[13.5px] font-bold text-ink">Counter's own opening value</div>
            <p className="text-[11.5px] text-muted">
              If the counter already had goods before you started using the app, enter its selling value
              once. The cost follows at {Math.round(DEFAULT_COUNTER_PROFIT_PCT * 100)}% below.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Selling value</label>
                <input
                  className="field text-[16px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder="120000"
                  value={openSell}
                  onChange={(e) => setOpenSell(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <label className="label">Cost (auto)</label>
                <div className="field text-[16px] font-semibold text-center text-muted">
                  {rupee((Number(openSell) || 0) * (1 - DEFAULT_COUNTER_PROFIT_PCT))}
                </div>
              </div>
            </div>
            <button
              className="btn btn-secondary w-full"
              disabled={busy || !(Number(openSell) > 0)}
              onClick={() => void setOpening()}
            >
              Set opening value
            </button>
          </div>

          {held && held.movements.length > 0 ? (
            <div className="card p-3">
              <div className="text-[12px] font-semibold text-ink mb-2">Every move</div>
              {held.movements.slice(0, 15).map((m) => (
                <div key={m.id} className="flex items-center justify-between text-[11px] py-1 border-b border-line last:border-0">
                  <span className="text-muted w-[70px]">{m.day.slice(5)}</span>
                  <span className="text-ink w-[90px]">
                    {m.kind === 'opening' ? 'Opening' : m.kind === 'from_shop' ? 'From shop' : 'Payment'}
                  </span>
                  <span className={'mono ' + (m.actual_delta >= 0 ? 'text-ink' : 'text-muted')}>
                    {m.actual_delta >= 0 ? '+' : ''}{rupee(m.actual_delta)}
                  </span>
                  <span className={'mono ' + (m.selling_delta >= 0 ? 'text-accent' : 'text-muted')}>
                    {m.selling_delta >= 0 ? '+' : ''}{rupee(m.selling_delta)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

function Row({ label, value, strong, accent }: { label: string; value: string; strong?: boolean; accent?: boolean }) {
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className={'text-[11.5px] ' + (strong ? 'text-ink font-semibold' : 'text-muted')}>{label}</span>
      <span className={'mono text-[13px] ' + (accent ? 'text-accent font-bold' : strong ? 'text-ink font-bold' : 'text-ink font-semibold')}>
        {value}
      </span>
    </div>
  )
}

void SYSTEM_IDS
