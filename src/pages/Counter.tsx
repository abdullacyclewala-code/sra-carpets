import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Store, ArrowLeft, Check, PackagePlus } from 'lucide-react'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import {
  recordCounterPayment,
  setCounterOpeningValue,
  counterStock,
  counterDays,
  DEFAULT_COUNTER_PROFIT_PCT,
  type CounterPaymentResult,
} from '../services/counterDaySimple'
import { todayISODate } from '../lib/ids'
import type { Location } from '../types/domain'

/**
 * Counter — one number a day.
 *
 * The main shop's counter hands over money. That is the whole entry:
 *   payment received  ₹1,000
 *   profit %            15%
 *   → profit ₹150, actual cost ₹850
 *   → selling inventory −1,000, actual inventory −850
 *
 * No employees, no per-item settlement, no cart.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function Counter() {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const counters = useLiveQuery(
    () => db.locations.filter((l) => l.location_type === 'counter' && l.is_active).toArray(),
    [],
    [] as Location[]
  )
  const mainShop = useLiveQuery(() => db.locations.get(SYSTEM_IDS.MAIN_SHOP_LOC), [], undefined)

  /** the counter being worked on; the main shop is the default */
  const [activeId, setActiveId] = useState<string | null>(null)

  const counter = useMemo(() => {
    const all = counters ?? []
    if (activeId) return all.find((c) => c.id === activeId) ?? null
    return null
  }, [counters, activeId])

  if (!counter) {
    return (
      <CounterPicker
        counters={counters ?? []}
        mainShopName={mainShop?.name ?? 'Main Shop'}
        onPick={setActiveId}
      />
    )
  }

  return <CounterPanel counter={counter} onBack={() => setActiveId(null)} actorRole={staff?.role} toastMessage={toast} />
}

// ---------------------------------------------------------------------------

function CounterPicker({
  counters,
  mainShopName,
  onPick,
}: {
  counters: Location[]
  mainShopName: string
  onPick: (id: string) => void
}) {
  return (
    <div className="max-w-[720px] mx-auto space-y-3">
      <div>
        <h1 className="text-[18px] font-bold text-ink">Counter</h1>
        <p className="text-[12px] text-muted mt-0.5">
          {mainShopName} keeps the goods. A counter hands money over; the shop keeps its percentage.
        </p>
      </div>

      {counters.length === 0 ? (
        <div className="card p-4">
          <div className="text-[14px] font-semibold text-ink">No counter yet</div>
          <p className="text-[12px] text-muted mt-1">
            Add one in Locations, then send goods to it here.
          </p>
        </div>
      ) : (
        counters.map((c) => (
          <button
            key={c.id}
            onClick={() => onPick(c.id)}
            className="card p-4 w-full text-left hover:border-accent"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Store size={16} className="text-accent" />
                <span className="text-[15px] font-bold text-ink">{c.name}</span>
              </div>
              <span className="text-[11px] text-muted">{c.code}</span>
            </div>
            <div className="text-[11.5px] text-muted mt-1">Tap to record today's money →</div>
          </button>
        ))
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

function CounterPanel({
  counter,
  onBack,
  actorRole,
  toastMessage,
}: {
  counter: Location
  onBack: () => void
  actorRole?: string
  toastMessage: (kind: 'success' | 'error' | 'warning' | 'info', message: string) => void
}) {
  const staff = useAppStore((s) => s.currentStaff)
  const [tab, setTab] = useState<'day' | 'stock'>('day')

  const [received, setReceived] = useState('')
  const [pct, setPct] = useState(String(Math.round(DEFAULT_COUNTER_PROFIT_PCT * 100)))
  const [day, setDay] = useState(todayISODate())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<CounterPaymentResult | null>(null)

  // direct stock value
  const [openingValue, setOpeningValue] = useState('')
  const [openingActual, setOpeningActual] = useState('')
  const [openingDay, setOpeningDay] = useState(todayISODate())

  const stock = useLiveQuery(() => counterStock(counter.id), [counter.id], null)
  const history = useLiveQuery(() => counterDays(counter.id), [counter.id], [])

  const receivedN = Number(received) || 0
  const pctN = Math.min(Math.max(Number(pct) || 0, 0), 99.99)
  const profitN = Math.round(receivedN * (pctN / 100) * 100) / 100
  const actualN = Math.round((receivedN - profitN) * 100) / 100

  const sellingLeft = (stock?.selling ?? 0) - receivedN
  const actualLeft = (stock?.actual ?? 0) - actualN
  const notEnough = receivedN > 0 && (receivedN > (stock?.selling ?? 0) + 0.01 || actualN > (stock?.actual ?? 0) + 0.01)

  async function submit() {
    if (!staff) return
    setBusy(true)
    setErr(null)
    try {
      const result = await recordCounterPayment(
        {
          location_id: counter.id,
          received: receivedN,
          profit_pct: pctN / 100,
          day,
        },
        staff
      )
      setDone(result)
      setReceived('')
      toastMessage('success', `${rupee(result.received)} recorded — profit ${rupee(result.profit)}.`)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not record this day.')
    } finally {
      setBusy(false)
    }
  }

  async function saveOpening() {
    if (!staff) return
    setBusy(true)
    setErr(null)
    try {
      const selling = Number(openingValue) || 0
      const actual = openingActual === '' ? undefined : Number(openingActual)
      await setCounterOpeningValue(
        { location_id: counter.id, selling_value: selling, actual_value: actual, day: openingDay },
        staff
      )
      toastMessage('success', `Counter now holds ${rupee(selling)} of stock.`)
      setOpeningValue('')
      setOpeningActual('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not save that value.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3">
      <button className="btn btn-secondary !min-h-0 !py-2 !px-3 text-[13px]" onClick={onBack}>
        <ArrowLeft size={15} /> All counters
      </button>

      <div className="card p-4">
        <div className="flex items-center justify-between">
          <div className="text-[15px] font-bold text-ink">{counter.name}</div>
          <span className="text-[11px] text-muted">{counter.code}</span>
        </div>

        {/* the two inventories, always visible */}
        <div className="grid grid-cols-2 gap-2 mt-3">
          <div className="rounded-xl border border-line p-2.5">
            <div className="text-[10.5px] text-muted leading-none">Selling inventory</div>
            <div className="text-[17px] font-bold text-accent mono mt-1">{rupee(stock?.selling ?? 0)}</div>
            <div className="text-[9.5px] text-muted mt-0.5">what the counter sells at</div>
          </div>
          <div className="rounded-xl border border-line p-2.5">
            <div className="text-[10.5px] text-muted leading-none">Actual inventory</div>
            <div className="text-[17px] font-bold text-ink mono mt-1">{rupee(stock?.actual ?? 0)}</div>
            <div className="text-[9.5px] text-muted mt-0.5">what it cost the shop</div>
          </div>
        </div>

        <div className="flex gap-1.5 mt-3">
          <button
            className={'flex-1 rounded-lg py-2 text-[12.5px] font-semibold border ' + (tab === 'day' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')}
            onClick={() => setTab('day')}
          >
            Payment received
          </button>
          <button
            className={'flex-1 rounded-lg py-2 text-[12.5px] font-semibold border ' + (tab === 'stock' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')}
            onClick={() => setTab('stock')}
          >
            Add stock value
          </button>
        </div>
      </div>

      {err ? (
        <div className="card p-3 border-danger/40">
          <div className="text-[12px] text-danger">{err}</div>
        </div>
      ) : null}

      {tab === 'day' ? (
        <>
          <div className="card p-4 space-y-3">
            <div>
              <label className="label">Money the counter handed over</label>
              <input
                className="field text-[24px] font-bold text-center"
                inputMode="decimal"
                placeholder="0"
                value={received}
                onChange={(e) => setReceived(e.target.value.replace(/[^\d.]/g, ''))}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Profit % for this day</label>
                <input
                  className="field text-[18px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder="15"
                  value={pct}
                  onChange={(e) => setPct(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <label className="label">Which day</label>
                <input
                  className="field text-[14px] font-semibold"
                  type="date"
                  value={day}
                  max={todayISODate()}
                  onChange={(e) => setDay(e.target.value || todayISODate())}
                />
              </div>
            </div>

            {/* the arithmetic, laid out plainly */}
            <div className="rounded-xl border border-line divide-y divide-line">
              <Row label="Counter sale (main shop)" value={rupee(receivedN)} strong />
              <Row label={`Profit at ${pctN}%`} value={rupee(profitN)} accent />
              <Row label="Actual cost of those goods" value={rupee(actualN)} />
              <Row label="Selling inventory after" value={rupee(sellingLeft)} />
              <Row label="Actual inventory after" value={rupee(actualLeft)} />
            </div>

            {notEnough ? (
              <div className="text-[11.5px] text-warning">
                The counter is not holding enough stock for this amount. Send goods to it first.
              </div>
            ) : null}

            <button
              className="btn btn-primary w-full !min-h-[46px] text-[15px]"
              disabled={busy || receivedN <= 0 || notEnough || actorRole !== 'owner'}
              onClick={() => void submit()}
            >
              {busy ? 'Saving…' : 'Record this payment'}
            </button>
            {actorRole !== 'owner' ? (
              <div className="text-[10.5px] text-muted text-center">Only the owner records a counter day.</div>
            ) : null}
          </div>

          {done ? (
            <div className="card p-4 border-success/40">
              <div className="flex items-center gap-2 text-success">
                <Check size={16} />
                <span className="text-[13.5px] font-bold">Saved — {done.day}</span>
              </div>
              <div className="mt-2 space-y-1 text-[12px] text-ink">
                <div>Counter handed over <b>{rupee(done.received)}</b></div>
                <div>Shop's profit <b className="text-accent">{rupee(done.profit)}</b></div>
                <div>Actual cost of goods <b>{rupee(done.actual_cost)}</b></div>
                <div className="text-muted">
                  Shelf left: {rupee(done.selling_left)} selling · {rupee(done.actual_left)} actual
                </div>
              </div>
            </div>
          ) : null}

          {history && history.length > 0 ? (
            <div className="card p-3">
              <div className="text-[12px] font-semibold text-ink mb-2">Previous days</div>
              <div className="space-y-1">
                {history.slice(0, 12).map((h) => (
                  <div key={h.id} className="flex items-center justify-between text-[11.5px] py-1 border-b border-line last:border-0">
                    <span className="text-muted">{h.day}</span>
                    <span className="mono font-semibold text-ink">{rupee(h.received)}</span>
                    <span className="mono text-accent">+{rupee(h.profit)}</span>
                    <span className="text-[10px] text-muted">{Math.round(h.profit_pct * 100)}%</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="card p-4 space-y-3">
            <div className="flex items-center gap-2">
              <PackagePlus size={16} className="text-accent" />
              <span className="text-[13.5px] font-bold text-ink">Stock value at this counter</span>
            </div>
            <p className="text-[11.5px] text-muted">
              The counter is holding goods without a transfer — for example it already has ₹1,20,000 of
              stock. The shop's cost defaults to 15% below; change it if you know it.
            </p>

            <div>
              <label className="label">Value at the selling price</label>
              <input
                className="field text-[20px] font-bold text-center"
                inputMode="decimal"
                placeholder="120000"
                value={openingValue}
                onChange={(e) => setOpeningValue(e.target.value.replace(/[^\d.]/g, ''))}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">Shop's actual cost</label>
                <input
                  className="field text-[15px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder={String(Math.round((Number(openingValue) || 0) * 0.85))}
                  value={openingActual}
                  onChange={(e) => setOpeningActual(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <label className="label">Which day</label>
                <input
                  className="field text-[14px] font-semibold"
                  type="date"
                  value={openingDay}
                  onChange={(e) => setOpeningDay(e.target.value || todayISODate())}
                />
              </div>
            </div>
            <button
              className="btn btn-primary w-full"
              disabled={busy || !(Number(openingValue) > 0) || actorRole !== 'owner'}
              onClick={() => void saveOpening()}
            >
              Add this stock to the counter
            </button>
          </div>

          {stock && stock.lines.length > 0 ? (
            <div className="card p-3">
              <div className="text-[12px] font-semibold text-ink mb-2">On the counter's shelf</div>
              <div className="space-y-1">
                {stock.lines.map((l) => (
                  <div key={l.variant_id} className="flex items-center justify-between text-[11.5px] py-1 border-b border-line last:border-0">
                    <span className="text-ink truncate max-w-[45%]">
                      {l.name}{l.size ? ` · ${l.size}` : ''}
                    </span>
                    <span className="text-muted mono">{l.qty}</span>
                    <span className="text-ink mono">{rupee(l.sell_value)}</span>
                    <span className="text-[10px] text-muted mono">{rupee(l.cost_value)}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="card p-4 text-[12px] text-muted">
              Nothing on this counter's shelf yet.
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Row({ label, value, strong, accent }: { label: string; value: string; strong?: boolean; accent?: boolean }) {
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className={'text-[11.5px] ' + (strong ? 'text-ink font-semibold' : 'text-muted')}>{label}</span>
      <span
        className={
          'mono text-[13px] ' +
          (accents(accent) ? 'text-accent font-bold' : strong ? 'text-ink font-bold' : 'text-ink font-semibold')
        }
      >
        {value}
      </span>
    </div>
  )
}

function accents(v?: boolean) {
  return Boolean(v)
}
