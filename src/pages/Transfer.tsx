import { useEffect, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Search, ArrowRight, Check, PackagePlus, X } from 'lucide-react'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { counterStock, DEFAULT_COUNTER_PROFIT_PCT } from '../services/counterDaySimple'
import { toQty } from '../services/inventory'
import type { Location, StockUnit } from '../types/domain'

/**
 * Send goods from the main shop to a counter.
 *
 * Built for speed on a phone:
 *  - one search box, tap a row, type the pieces
 *  - the counter's margin fills itself in (the shop's cost + %) and can be
 *    overwritten per line
 *  - the running value of what is going, and what the counter will hold after,
 *    is always on screen
 *  - goods land immediately: no second "receive" step to remember
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

interface ShopLine {
  variant_id: string
  name: string
  size: string
  qty: number
  unit: StockUnit
  cost: number | null
}

export function Transfer() {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const counters = useLiveQuery(
    () => db.locations.filter((l) => l.location_type === 'counter' && l.is_active).toArray(),
    [],
    [] as Location[]
  )
  const [toId, setToId] = useState<string>('')
  const [search, setSearch] = useState('')
  const [lines, setLines] = useState<Record<string, string>>({})
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [marginPct, setMarginPct] = useState(String(Math.round(DEFAULT_COUNTER_PROFIT_PCT * 100)))
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<{ pieces: number; value: number; counter: string } | null>(null)

  const target = counters?.find((c) => c.id === toId) ?? null

  const shopStock = useLiveQuery(async () => {
    const balances = await db.stock_balances
      .where('holder_key')
      .equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`)
      .toArray()
    const variants = new Map((await db.product_variants.toArray()).map((v) => [v.id, v]))
    const products = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    const lots = await db.stock_lots
      .where('holder_key')
      .equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`)
      .toArray()
    const costByVariant = new Map<string, { qty: number; value: number }>()
    for (const l of lots) {
      if (l.remaining_qty <= 0.0001) continue
      const unit = l.landed_unit_cost ?? l.unit_cost ?? 0
      const cur = costByVariant.get(l.variant_id) ?? { qty: 0, value: 0 }
      cur.qty += l.remaining_qty
      cur.value += unit * l.remaining_qty
      costByVariant.set(l.variant_id, cur)
    }
    const out: ShopLine[] = []
    for (const b of balances) {
      const v = variants.get(b.variant_id)
      const p = v ? products.get(v.product_id) : undefined
      const qty = toQty(b.sellable_qty)
      if (qty <= 0.0001) continue
      const c = costByVariant.get(b.variant_id)
      out.push({
        variant_id: b.variant_id,
        name: p?.name ?? 'Product',
        size: v?.size_display ?? '',
        qty,
        unit: (v?.default_sale_unit ?? 'piece') as StockUnit,
        cost: c && c.qty > 0 ? c.value / c.qty : (v?.net_rate_reference ?? null),
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.size.localeCompare(b.size))
  }, [], [] as ShopLine[])

  const counterNow = useLiveQuery(
    () => (toId ? counterStock(toId) : Promise.resolve(null)),
    [toId],
    null
  )

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    const all = shopStock ?? []
    if (!q) return all
    return all.filter(
      (l) =>
        l.name.toLowerCase().includes(q) ||
        l.size.toLowerCase().includes(q)
    )
  }, [shopStock, search])

  const pct = Math.min(Math.max(Number(marginPct) || 0, 0), 200) / 100

  /** price for a line: what was typed, else the shop's cost plus the margin */
  function priceFor(line: ShopLine): string {
    const typed = prices[line.variant_id]
    if (typed !== undefined && typed !== '') return typed
    if (line.cost === null) return ''
    return String(Math.round(line.cost * (1 + pct) * 100) / 100)
  }

  const chosen = Object.entries(lines)
    .map(([variant_id, qtyText]) => {
      const line = (shopStock ?? []).find((l) => l.variant_id === variant_id)
      const qty = Number(qtyText)
      if (!line || !Number.isFinite(qty) || qty <= 0) return null
      const price = Number(priceFor(line))
      return { line, qty: Math.min(qty, line.qty), price: Number.isFinite(price) ? price : 0 }
    })
    .filter((x): x is { line: ShopLine; qty: number; price: number } => Boolean(x))

  const goingValue = chosen.reduce((n, c) => n + c.qty * c.price, 0)
  const goingPieces = chosen.reduce((n, c) => n + c.qty, 0)

  useEffect(() => {
    if (!sent) return
  }, [sent])

  async function send() {
    if (!staff || !target || !chosen.length) return
    setBusy(true)
    try {
      const transfer = await dispatchTransfer(
        {
          from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          to_location_id: target.id,
          items: chosen.map((c) => ({
            variant_id: c.line.variant_id,
            qty: c.qty,
            unit: c.line.unit,
            counter_unit_cost: c.price > 0 ? c.price : null,
          })),
          reason: 'Shop to counter',
        },
        staff
      )
      // the shop hands the goods over in person: land them at once
      const items = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
      await receiveTransfer(
        {
          transfer_id: transfer.id,
          lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })),
        },
        staff
      )
      setSent({ pieces: toQty(goingPieces), value: goingValue, counter: target.name })
      setLines({})
      setPrices({})
      setSearch('')
      toast('success', `${toQty(goingPieces)} pieces sent to ${target.name}.`)
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not send this stock.')
    } finally {
      setBusy(false)
    }
  }

  if (!counters || counters.length === 0) {
    return (
      <div className="max-w-[720px] mx-auto card p-4">
        <div className="text-[14px] font-semibold text-ink">No counter to send to yet</div>
        <p className="text-[12px] text-muted mt-1">Add a counter in Locations first.</p>
      </div>
    )
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3 pb-24">
      <div>
        <h1 className="text-[18px] font-bold text-ink">Send goods to a counter</h1>
        <p className="text-[12px] text-muted mt-0.5">
          Goods move from the main shop instantly. Nothing to receive afterwards.
        </p>
      </div>

      {/* where to */}
      <div className="card p-3">
        <label className="label">Send to</label>
        <div className="flex gap-1.5 flex-wrap">
          {counters.map((c) => (
            <button
              key={c.id}
              onClick={() => setToId(c.id)}
              className={
                'rounded-lg px-3 py-2 text-[12.5px] font-semibold border ' +
                (toId === c.id ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')
              }
            >
              {c.name}
            </button>
          ))}
        </div>
        {counterNow ? (
          <div className="mt-2 text-[11px] text-muted">
            Holding now: <b className="text-ink">{rupee(counterNow.selling)}</b> selling ·{' '}
            <b className="text-ink">{rupee(counterNow.actual)}</b> actual
          </div>
        ) : null}
      </div>

      {/* the margin, once, for every line */}
      <div className="card p-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <label className="label !mb-0">Counter price = shop cost + %</label>
            <div className="text-[10.5px] text-muted">Every line below is filled in from this. Change any line you like.</div>
          </div>
          <input
            className="field !w-[78px] text-center text-[16px] font-bold"
            inputMode="decimal"
            value={marginPct}
            onChange={(e) => setMarginPct(e.target.value.replace(/[^\d.]/g, ''))}
          />
        </div>
      </div>

      {/* find an item */}
      <div className="card p-3">
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            className="field !pl-9"
            placeholder="Search carpet, doormat, runner…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="mt-2 max-h-[46vh] overflow-y-auto">
          {visible.length === 0 ? (
            <div className="text-[12px] text-muted py-3 text-center">Nothing in the shop matches that.</div>
          ) : (
            visible.map((l) => {
              const qty = lines[l.variant_id] ?? ''
              const on = qty !== ''
              return (
                <div
                  key={l.variant_id}
                  className={
                    'flex items-center gap-2 py-2 border-b border-line last:border-0 ' +
                    (on ? 'bg-accent/5' : '')
                  }
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-[12.5px] font-semibold text-ink truncate">
                      {l.name}{l.size ? ` · ${l.size}` : ''}
                    </div>
                    <div className="text-[10.5px] text-muted">
                      {l.qty} in shop
                      {l.cost !== null ? ` · cost ${rupee(l.cost)}` : ' · cost unknown'}
                      {on ? ` · ${priceFor(l) ? rupee(Number(priceFor(l))) : '—'} to counter` : ''}
                    </div>
                  </div>
                  <input
                    className="field !w-[56px] text-center text-[14px] font-bold !py-1"
                    inputMode="numeric"
                    placeholder="0"
                    value={qty}
                    onChange={(e) =>
                      setLines((prev) => ({ ...prev, [l.variant_id]: e.target.value.replace(/[^\d.]/g, '') }))
                    }
                  />
                  {on ? (
                    <button
                      className="p-1 text-muted"
                      onClick={() =>
                        setLines((prev) => {
                          const next = { ...prev }
                          delete next[l.variant_id]
                          return next
                        })
                      }
                    >
                      <X size={14} />
                    </button>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* what is going, and what the counter will hold */}
      <div className="card p-3">
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-muted">Going now</span>
          <span className="mono font-bold text-ink">
            {toQty(goingPieces)} pcs · {rupee(goingValue)}
          </span>
        </div>
        {target && counterNow ? (
          <div className="flex items-center justify-between text-[12px] mt-1">
            <span className="text-muted">{target.name} after</span>
            <span className="mono font-bold text-accent">
              {rupee(counterNow.selling + goingValue)}
            </span>
          </div>
        ) : null}
      </div>

      {sent ? (
        <div className="card p-3 border-success/40">
          <div className="flex items-center gap-2 text-success text-[12.5px] font-bold">
            <Check size={15} /> {sent.pieces} pieces · {rupee(sent.value)} sent to {sent.counter}
          </div>
        </div>
      ) : null}

      {/* the action, always reachable */}
      <div className="fixed bottom-[68px] left-0 right-0 px-4">
        <div className="max-w-[720px] mx-auto">
          <button
            className="btn btn-primary w-full !min-h-[48px] shadow-lg"
            disabled={busy || !target || chosen.length === 0}
            onClick={() => void send()}
          >
            {busy
              ? 'Sending…'
              : target
                ? `Send ${toQty(goingPieces)} pcs to ${target.name}`
                : 'Pick a counter above'}
            {target && chosen.length > 0 ? <ArrowRight size={16} /> : <PackagePlus size={16} />}
          </button>
        </div>
      </div>
    </div>
  )
}
