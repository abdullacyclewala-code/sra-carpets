import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Store, ArrowLeftRight, IndianRupee, Check, X, PackageOpen } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { createCustomer } from '../services/catalog'
import { postSale, recordCustomerCollection } from '../services/sales'
import { allCounterAccounts, payCounterAccount, type CounterAccount } from '../services/counterAccount'
import { formatNum } from '../lib/sizeAndUnits'
import type { Location, StockUnit } from '../types/domain'

/**
 * Counter stock.
 *
 * Front counters take goods from the shop and sell them their own way. There is
 * no per-item record of what they sold — only how much money they took and how
 * much they hand back. This screen runs that cycle:
 *
 *   1. give them goods (a transfer, so the shop's stock stays truthful)
 *   2. when they pay, record what they sold and settle it
 *
 * Stock they did not sell simply stays on their shelf and is carried forward,
 * which is exactly how the counter behaves in real life.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

interface CounterLine {
  variantId: string
  label: string
  onHand: number
  unit: StockUnit
  qty: string
}

export function Consignment() {
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const [active, setActive] = useState<Location | null>(null)
  const [mode, setMode] = useState<'give' | 'settle'>('settle')

  const counters = useLiveQuery(
    async () => (await db.locations.filter((l) => l.is_active && l.location_type === 'counter').toArray()),
    [],
    [] as Location[]
  )

  const stockByHolder = useLiveQuery(async () => {
    const [balances, variants, products] = await Promise.all([
      db.stock_balances.toArray(),
      db.product_variants.toArray(),
      db.products.toArray(),
    ])
    const vMap = new Map(variants.map((v) => [v.id, v]))
    const pMap = new Map(products.map((p) => [p.id, p]))
    return balances.map((b) => {
      const v = vMap.get(b.variant_id)
      const p = v ? pMap.get(v.product_id) : undefined
      return {
        holder_key: b.holder_key,
        variant_id: b.variant_id,
        // goods already on the counter's shelf
        qty: b.sellable_qty,
        // goods sent but not yet signed for — the counter has them in hand
        in_transit: b.in_transit_qty,
        unit: v?.default_sale_unit ?? ('piece' as StockUnit),
        name: p?.name ?? 'Product',
        size: v?.size_display ?? '',
        retail: v?.retail_price ?? 0,
        // what this place was charged — its own cost, not the shop's and not retail
        cost: 0,
      }
    })
  }, [], [])

  // the price each counter was charged, taken from the lots it holds
  const chargedCost = useLiveQuery(async () => {
    const lots = await db.stock_lots.toArray()
    const map = new Map<string, number>()
    for (const lot of lots) {
      if (lot.remaining_qty <= 0.0005) continue
      if (lot.unit_cost === null || lot.unit_cost === undefined) continue
      const key = `${lot.holder_key}|${lot.variant_id}`
      const prev = map.get(key)
      map.set(key, prev === undefined ? lot.unit_cost : Math.max(prev, lot.unit_cost))
    }
    return map
  }, [], new Map<string, number>())

  // what each counter still owes the shop, straight from the transfers behind it
  const accounts = useLiveQuery(async () => allCounterAccounts(), [], [] as CounterAccount[])
  const [payOpen, setPayOpen] = useState<{ counter: Location; account: CounterAccount } | null>(null)
  const [payAmount, setPayAmount] = useState('')
  const [payMethod, setPayMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [payBusy, setPayBusy] = useState(false)

  const counterRows = useMemo(() => {
    return (counters ?? []).map((c) => {
      const rows = (stockByHolder ?? []).filter(
        (s) => s.qty > 0.0005 && (s.holder_key === `loc:${c.id}` || s.holder_key.includes(c.id))
      )
      // Two different questions, never mixed into one figure:
      //   what the goods cost this counter (the price the shop charged) — the debt
      //   what they are expected to sell for — the retail value
      const priced = rows.map((r) => ({
        ...r,
        cost: chargedCost?.get(`${r.holder_key}|${r.variant_id}`) ?? r.cost ?? 0,
      }))
      const costAtCounter = priced.reduce((sum, r) => sum + (r.qty + r.in_transit) * (r.cost || 0), 0)
      const retail = priced.reduce((sum, r) => sum + (r.qty + r.in_transit) * (r.retail || 0), 0)
      return { counter: c, rows: priced, costAtCounter, retail }
    })
  }, [counters, stockByHolder, chargedCost])

  // ---------- give stock ----------
  const shopStock = useLiveQuery(async () => {
    if (!location) return []
    const balances = await db.stock_balances.toArray()
    const variants = await db.product_variants.toArray()
    const products = await db.products.toArray()
    const lots = await db.stock_lots.where('holder_key').equals(`loc:${location.id}`).toArray()
    const vMap = new Map(variants.map((v) => [v.id, v]))
    const pMap = new Map(products.map((p) => [p.id, p]))
    // what these goods actually cost the shop, averaged across the layers present
    const costByVariant = new Map<string, number | null>()
    for (const lot of lots) {
      if (lot.remaining_qty <= 0.0005) continue
      const unit = lot.landed_unit_cost ?? lot.unit_cost ?? null
      const prev = costByVariant.get(lot.variant_id)
      if (unit === null) {
        if (!costByVariant.has(lot.variant_id)) costByVariant.set(lot.variant_id, null)
        continue
      }
      if (prev === undefined || prev === null) costByVariant.set(lot.variant_id, unit)
      else costByVariant.set(lot.variant_id, Math.round(((prev + unit) / 2) * 100) / 100)
    }
    return balances
      .filter((b) => b.holder_key === `loc:${location.id}` && b.sellable_qty > 0.0005)
      .map((b) => {
        const v = vMap.get(b.variant_id)
        const p = v ? pMap.get(v.product_id) : undefined
        return {
          variant_id: b.variant_id,
          qty: b.sellable_qty,
          unit: v?.default_sale_unit ?? ('piece' as StockUnit),
          label: `${p?.name ?? 'Product'}${v?.size_display ? ` · ${v.size_display}` : ''}`,
          actual_cost: costByVariant.get(b.variant_id) ?? null,
        }
      })
  }, [location?.id], [])

  const [giveLines, setGiveLines] = useState<Record<string, string>>({})
  /**
   * What the counter is charged for each line. The owner sets this above the
   * shop's cost; it becomes the counter's own cost of goods, so the counter's
   * profit is real and the shop's margin is already inside it.
   */
  const [counterPrices, setCounterPrices] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  // ---------- settle ----------
  const [soldLines, setSoldLines] = useState<Record<string, string>>({})
  const [cashReceived, setCashReceived] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')

  async function postGive() {
    if (!staff || !location || !active) return
    const items = Object.entries(giveLines)
      .map(([variant_id, qty]) => {
        const row = (shopStock ?? []).find((s) => s.variant_id === variant_id)
        const priceText = counterPrices[variant_id]
        const counterCost =
          priceText === undefined || priceText === '' ? null : Number(priceText)
        return {
          variant_id,
          qty: Number(qty),
          unit: row?.unit ?? ('piece' as StockUnit),
          counter_unit_cost: counterCost !== null && Number.isFinite(counterCost) ? counterCost : null,
        }
      })
      .filter((i) => Number.isFinite(i.qty) && i.qty > 0)

    if (!items.length) {
      toast('warning', 'Enter how much of each item the counter is taking.')
      return
    }
    setBusy(true)
    try {
      const transfer = await dispatchTransfer(
        { from_location_id: location.id, to_location_id: active.id, items, reason: 'Goods to counter' },
        staff
      )
      // The shop hands the goods over in person, so they are received at the
      // same moment. Leaving them in transit would hide them from the counter
      // and let the employee sell nothing until someone remembered to settle.
      const sentItems = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
      try {
        await receiveTransfer(
          {
            transfer_id: transfer.id,
            lines: sentItems.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })),
          },
          staff
        )
        toast('success', `Goods moved to ${active.name}. They can sell it now.`)
      } catch (recvErr) {
        // Nothing is lost - the goods sit in transit - but say so plainly
        // instead of letting the sheet hang with no word.
        toast(
          'warning',
          `Sent to ${active.name}, but they could not be marked received: ${
            recvErr instanceof Error ? recvErr.message : 'unknown reason'
          }. The goods are safe as "in transit"; record them on the counter screen.`
        )
      }
      // the work is finished either way, so never leave the sheet sitting there
      setGiveLines({})
      setCounterPrices({})
      setActive(null)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not move this stock.')
    } finally {
      setBusy(false)
    }
  }

  const activeRows = useMemo(() => {
    if (!active) return [] as CounterLine[]
    return (stockByHolder ?? [])
      .filter(
        (s) => s.qty + (s.in_transit ?? 0) > 0.0005 && (s.holder_key === `loc:${active.id}` || s.holder_key.includes(active.id))
      )
      .map((s) => ({
        variantId: s.variant_id,
        label: `${s.name}${s.size ? ` · ${s.size}` : ''}`,
        onHand: s.qty + (s.in_transit ?? 0),
        unit: s.unit,
        qty: '',
      }))
  }, [active, stockByHolder])

  async function postSettle() {
    if (!staff || !location || !active) return
    if (!location) return

    const sold = Object.entries(soldLines)
      .map(([variantId, qty]) => ({ variantId, qty: Number(qty) }))
      .filter((s) => Number.isFinite(s.qty) && s.qty > 0)
    const cash = Number(cashReceived) || 0

    if (!sold.length && cash <= 0) {
      toast('warning', 'Enter what they sold, or the amount they paid.')
      return
    }

    setBusy(true)
    let settledInSale = false
    try {
      // 0. Goods sent to a counter sit "in transit" until somebody signs for
      //    them. Nothing can be sold off a shelf that has not been received, so
      //    settle acknowledges the delivery first — this is the moment the
      //    counter confirms it physically has the goods.
      const openTransfers = await db.stock_transfers
        .filter((t) => t.to_location_id === active.id && t.status === 'in_transit')
        .toArray()
      for (const t of openTransfers) {
        const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
        try {
          await receiveTransfer(
            { transfer_id: t.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) },
            staff
          )
        } catch {
          // a mismatched transfer is left in transit and shows in approvals
        }
      }

      // Every counter gets a named account, so anything it has not paid for
      // shows up in the credit book rather than vanishing.
      let counterCustomerId: string | null = null
      {
        const existing = (await db.customers.toArray()).find(
          (c) => !c.is_walk_in && c.name === `Counter — ${active.name}`
        )
        if (existing) {
          counterCustomerId = existing.id
        } else {
          const created = await createCustomer(
            {
              name: `Counter — ${active.name}`,
              // a shortfall needs a reachable party; fall back to a marker so
              // the account is complete instead of silently uncollectable
              phone: active.phone?.trim() || '00000',
              customer_type: 'wholesale',
              notes: 'Auto-created for counter settlement',
            },
            staff
          )
          counterCustomerId = created.id
        }
      }

      // 1. Record what they sold as a real bill against the counter, so stock
      //    leaves their shelf and the money is in the books.
      if (sold.length) {
        const priceFor = (variantId: string) => {
          const row = (stockByHolder ?? []).find((s) => s.variant_id === variantId)
          return row?.retail && row.retail > 0 ? row.retail : null
        }

        const priced = sold.filter((s) => priceFor(s.variantId) !== null)
        if (priced.length) {
          await postSale(
            {
              customer_id: counterCustomerId!,
              location_id: active.id,
              sale_type: 'wholesale',
              invoice_format: 'detailed_invoice',
              items: priced.map((s) => ({
                variant_id: s.variantId,
                qty: s.qty,
                sale_unit: activeRows.find((r) => r.variantId === s.variantId)?.unit ?? ('piece' as StockUnit),
                actual_unit_price: priceFor(s.variantId) as number,
                price_source: 'retail_default' as const,
              })),
              // A shortfall sits on the counter's account and shows up in the
              // credit book, instead of blocking the settlement.
              payment_lines: cash > 0 ? [{ method, amount: cash }] : [],
              notes: `Counter settlement — ${active.name}`,
            },
            staff
          )
          settledInSale = true
        }
      }

      // Cash handed over with nothing typed as sold is still real money — it
      // must land in the drawer against the counter's account, not vanish.
      if (cash > 0 && !settledInSale) {
        await recordCustomerCollection(
          {
            customer_id: counterCustomerId!,
            location_id: active.id,
            amount: cash,
            payment_method: method,
            allocations: [],
            notes: `Payment from ${active.name} (nothing itemised)`,
          },
          staff
        )
      }

      toast(
        'success',
        sold.length
          ? `Settled with ${active.name}. Sold items recorded, ${rupee(cash)} received.`
          : `${rupee(cash)} received from ${active.name}.`
      )
      setSoldLines({})
      setCashReceived('')
      setActive(null)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not settle with this counter.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="mb-3">
        <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Counter stock</h1>
        <div className="text-[12px] text-muted">Goods at your front counters and what they owe</div>
      </div>

      {(counters ?? []).length === 0 ? (
        <div className="card p-10 text-center">
          <Store size={26} className="text-muted mx-auto mb-2" />
          <div className="text-[14px] font-semibold text-ink">No counters set up</div>
          <div className="text-[12px] text-muted mt-1">
            Add each front counter as a location, and its stock will appear here.
          </div>
          <a href="#/locations" className="btn btn-primary mt-4 inline-flex">
            Set up a counter
          </a>
        </div>
      ) : (
        <div className="space-y-2.5">
          {counterRows.map(({ counter, rows, costAtCounter, retail }) => (
            <div key={counter.id} className="card p-3.5">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-xl bg-accent/15 flex items-center justify-center shrink-0">
                  <Store size={19} className="text-accent" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-semibold text-ink truncate leading-tight">{counter.name}</div>
                  <div className="text-[11.5px] text-muted">
                    {rows.length} item(s) with them
                    {rows.some((r) => (r.in_transit ?? 0) > 0.0005)
                      ? ` · ${formatNum(rows.reduce((n, r) => n + (r.in_transit ?? 0), 0))} just sent`
                      : ''}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-[10px] text-muted leading-none">
                    Cost to the counter
                  </div>
                  <div className="text-[15px] font-bold text-ink mono">{rupee(costAtCounter)}</div>
                  <div className="text-[10px] text-muted leading-none mt-1">Should sell for</div>
                  <div className="text-[11.5px] mono text-muted">{rupee(retail)}</div>
                </div>
              </div>

              {(() => {
                const acc = (accounts ?? []).find((a) => a.location_id === counter.id)
                if (!acc || acc.charged_total <= 0.004) return null
                return (
                  <div className="mt-2.5 rounded-xl bg-black/20 px-3 py-2 flex items-center justify-between">
                    <div>
                      <div className="text-[10px] text-muted leading-none">Owes the shop</div>
                      <div
                        className={
                          'text-[15px] font-bold mono mt-0.5 ' +
                          (acc.owed > 0.004 ? 'text-warning' : 'text-success')
                        }
                      >
                        {rupee(acc.owed)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[10px] text-muted leading-none">
                        Paid so far
                      </div>
                      <div className="text-[12px] mono text-muted mt-0.5">
                        {rupee(acc.paid_total)} of {rupee(acc.charged_total)}
                      </div>
                    </div>
                  </div>
                )
              })()}

              {rows.length > 0 ? (
                <div className="mt-2.5 panel p-2.5 max-h-[132px] overflow-y-auto">
                  {rows.slice(0, 12).map((r) => (
                    <div key={r.variant_id} className="flex items-center justify-between text-[12px] py-0.5">
                      <span className="text-muted truncate pr-2">
                        {r.name}
                        {r.size ? ` · ${r.size}` : ''}
                      </span>
                      <span className="mono text-ink shrink-0 whitespace-nowrap">
                        {formatNum(r.qty)} {r.unit}
                        {r.cost > 0 ? (
                          <span className="text-muted"> @ {rupee(r.cost)}</span>
                        ) : null}
                        {r.retail > 0 && r.retail !== r.cost ? (
                          <span className="text-muted"> → {rupee(r.retail)}</span>
                        ) : null}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="flex gap-2 mt-3">
                <button
                  className="btn btn-primary flex-1 !min-h-0 !py-2.5 text-[13.5px]"
                  onClick={() => {
                    setActive(counter)
                    setMode('settle')
                    setSoldLines({})
                    setCashReceived('')
                  }}
                >
                  <IndianRupee size={15} /> Settle up
                </button>
                {(() => {
                  const acc = (accounts ?? []).find((a) => a.location_id === counter.id)
                  if (!acc || acc.owed <= 0.004) return null
                  return (
                    <button
                      className="btn btn-secondary flex-1 !min-h-0 !py-2.5 text-[13.5px]"
                      onClick={() => {
                        setPayOpen({ counter, account: acc })
                        setPayAmount(String(Math.round(acc.owed)))
                        setPayMethod('cash')
                      }}
                    >
                      <IndianRupee size={15} /> Counter pays
                    </button>
                  )
                })()}
                <button
                  className="btn btn-secondary flex-1 !min-h-0 !py-2.5 text-[13.5px]"
                  onClick={() => {
                    setActive(counter)
                    setMode('give')
                    setGiveLines({})
                  }}
                >
                  <ArrowLeftRight size={15} /> Give goods
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ---- settle / give sheet ---- */}
      {active ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setActive(null)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line max-h-[88vh] flex flex-col safe-bottom">
            <div className="flex items-start justify-between px-4 pt-4 pb-2">
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-accent">
                  {mode === 'settle' ? 'Settle up' : 'Give goods'}
                </div>
                <div className="text-[17px] font-bold text-ink leading-tight">{active.name}</div>
              </div>
              <button onClick={() => setActive(null)} className="text-muted mt-1" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-4 pb-2">
              {mode === 'give' ? (
                <>
                  <div className="text-[11.5px] text-muted mb-3">
                    Two costs matter here. <span className="text-ink font-medium">Paid</span> is what the goods
                    actually cost you. <span className="text-ink font-medium">Counter pays</span> is what you
                    charge this counter — your cost plus your margin. The counter's profit is then measured
                    against what it paid you, so your margin is locked in and counted once.
                  </div>
                  {(shopStock ?? []).length === 0 ? (
                    <div className="text-[12.5px] text-muted py-6 text-center">
                      <PackageOpen size={22} className="mx-auto mb-2 text-muted" />
                      No stock at {location?.name ?? 'the shop'} to move.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {(shopStock ?? []).map((s) => (
                        <div key={s.variant_id} className="raised px-3 py-2.5 flex items-start gap-2">
                          <div className="min-w-0 flex-1 pt-0.5">
                            <div className="text-[13px] font-medium text-ink leading-snug break-words">{s.label}</div>
                            <div className="text-[10.5px] text-muted">
                              {formatNum(s.qty)} {s.unit} in shop ·{' '}
                              {s.actual_cost === null ? (
                                <span className="text-warning">cost not known</span>
                              ) : (
                                <>paid ₹{formatNum(s.actual_cost)}</>
                              )}
                            </div>
                            {(() => {
                              const typed = counterPrices[s.variant_id]
                              const theirCost = typed === '' || typed === undefined ? null : Number(typed)
                              if (theirCost === null || Number.isNaN(theirCost) || s.actual_cost === null) return null
                              const margin = Math.round((theirCost - s.actual_cost) * 100) / 100
                              return (
                                <div
                                  className={
                                    'text-[10.5px] mt-0.5 ' + (margin < 0 ? 'text-danger' : 'text-success')
                                  }
                                >
                                  {margin < 0 ? 'below your cost by ₹' : 'your margin ₹'}
                                  {formatNum(Math.abs(margin))} each
                                </div>
                              )
                            })()}
                          </div>
                          <div className="shrink-0 w-[56px]">
                            <div className="text-[9px] text-muted text-center mb-0.5 whitespace-nowrap">send</div>
                            <input
                              className="field !min-h-0 !py-1.5 !px-1 w-full text-center text-[14px] font-semibold"
                              inputMode="decimal"
                              placeholder="0"
                              value={giveLines[s.variant_id] ?? ''}
                              onChange={(e) =>
                                setGiveLines((prev) => ({
                                  ...prev,
                                  [s.variant_id]: e.target.value.replace(/[^\d.]/g, ''),
                                }))
                              }
                            />
                          </div>
                          <div className="shrink-0 w-[78px]">
                            <div className="text-[9px] text-muted text-center mb-0.5 whitespace-nowrap">counter pays</div>
                            <input
                              className="field !min-h-0 !py-1.5 !px-1 w-full text-center text-[14px] font-semibold"
                              inputMode="decimal"
                              placeholder="cost"
                              value={counterPrices[s.variant_id] ?? ''}
                              onChange={(e) =>
                                setCounterPrices((prev) => ({
                                  ...prev,
                                  [s.variant_id]: e.target.value.replace(/[^\d.]/g, ''),
                                }))
                              }
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="text-[11.5px] text-muted mb-2">
                    Tell me what they sold, and what they handed over. Anything unsold stays on their shelf and
                    carries forward.
                  </div>

                  {activeRows.length === 0 ? (
                    <div className="text-[12.5px] text-muted py-6 text-center">
                      <PackageOpen size={22} className="mx-auto mb-2 text-muted" />
                      This counter has no stock right now. Use “Give goods” first.
                    </div>
                  ) : (
                    <div className="space-y-1.5 mb-3">
                      {activeRows.map((r) => (
                        <div key={r.variantId} className="raised px-3 py-2.5 flex items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-medium text-ink truncate">{r.label}</div>
                            <div className="text-[10.5px] text-muted">
                              {formatNum(r.onHand)} {r.unit} with them
                            </div>
                          </div>
                          <div className="shrink-0">
                            <div className="text-[9px] text-muted text-center mb-0.5">sold</div>
                            <input
                              className="field !min-h-0 !py-1.5 !px-2 w-[68px] text-center text-[14px] font-semibold"
                              inputMode="decimal"
                              placeholder="0"
                              value={soldLines[r.variantId] ?? ''}
                              onChange={(e) =>
                                setSoldLines((prev) => ({
                                  ...prev,
                                  [r.variantId]: e.target.value.replace(/[^\d.]/g, ''),
                                }))
                              }
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <label className="label">Amount they paid you</label>
                  <input
                    className="field text-[20px] font-bold text-center"
                    inputMode="decimal"
                    placeholder="0"
                    value={cashReceived}
                    onChange={(e) => setCashReceived(e.target.value.replace(/[^\d.]/g, ''))}
                  />
                  <div className="flex gap-2 mt-2">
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
                          'flex-1 rounded-xl py-2 text-[12.5px] font-semibold border transition',
                          method === m.key ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                        )}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            <div className="px-4 py-3 border-t border-line">
              <button
                className="btn btn-primary w-full !min-h-[50px]"
                disabled={busy}
                onClick={() => void (mode === 'give' ? postGive() : postSettle())}
              >
                {busy ? 'Saving…' : mode === 'give' ? 'Send goods to counter' : 'Record settlement'}
                {!busy ? <Check size={17} strokeWidth={2.6} /> : null}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ---- what the counter pays the shop ---- */}
      {payOpen ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setPayOpen(null)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line max-h-[88vh] flex flex-col safe-bottom">
            <div className="flex items-start justify-between px-4 pt-4 pb-2">
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-accent">
                  Pays the shop
                </div>
                <div className="text-[17px] font-bold text-ink leading-tight">
                  {payOpen.counter.name}
                </div>
              </div>
              <button onClick={() => setPayOpen(null)} className="text-muted mt-1" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-4 pb-2">
              <div className="panel p-3 mb-3 space-y-1">
                <div className="flex justify-between text-[12px]">
                  <span className="text-muted">Charged for goods</span>
                  <span className="mono text-ink">{rupee(payOpen.account.charged_total)}</span>
                </div>
                <div className="flex justify-between text-[12px]">
                  <span className="text-muted">Paid so far</span>
                  <span className="mono text-ink">{rupee(payOpen.account.paid_total)}</span>
                </div>
                <div className="flex justify-between text-[13px] font-semibold border-t border-line pt-1">
                  <span className="text-ink">Still owes</span>
                  <span className="mono text-warning">{rupee(payOpen.account.owed)}</span>
                </div>
              </div>

              <label className="label">Amount paying now</label>
              <input
                className="field text-[20px] font-bold text-center"
                inputMode="decimal"
                value={payAmount}
                onChange={(e) => setPayAmount(e.target.value.replace(/[^\d.]/g, ''))}
              />
              <div className="flex gap-2 mt-2">
                {(
                  [
                    { key: 'cash', label: 'Cash' },
                    { key: 'upi', label: 'GPay' },
                    { key: 'bank_transfer', label: 'Bank' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.key}
                    onClick={() => setPayMethod(m.key)}
                    className={clsx(
                      'flex-1 rounded-xl py-2 text-[12.5px] font-semibold border transition',
                      payMethod === m.key ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                    )}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <div className="text-[11px] text-muted mt-2">
                The money leaves the counter&apos;s {payMethod === 'upi' ? 'GPay' : payMethod === 'cash' ? 'drawer' : 'bank'} and lands in the shop&apos;s. What it keeps is its own profit.
              </div>
            </div>

            <div className="px-4 py-3 border-t border-line">
              <button
                className="btn btn-primary w-full !min-h-[50px]"
                disabled={payBusy}
                onClick={() => {
                  void (async () => {
                    if (!staff) return
                    setPayBusy(true)
                    try {
                      const res = await payCounterAccount(
                        {
                          location_id: payOpen.counter.id,
                          amount: Number(payAmount) || 0,
                          method: payMethod,
                        },
                        staff
                      )
                      toast(
                        'success',
                        res.owedAfter > 0.004
                          ? `${rupee(res.paid)} recorded. ${payOpen.counter.name} still owes ${rupee(res.owedAfter)}.`
                          : `${rupee(res.paid)} recorded. ${payOpen.counter.name} has now paid for all its goods.`
                      )
                      setPayOpen(null)
                      setPayAmount('')
                    } catch (err) {
                      toast('error', err instanceof Error ? err.message : 'Could not record this payment.')
                    } finally {
                      setPayBusy(false)
                    }
                  })()
                }}
              >
                {payBusy ? 'Saving…' : 'Record payment'}
                {!payBusy ? <Check size={17} strokeWidth={2.6} /> : null}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
