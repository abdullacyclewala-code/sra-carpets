import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ArrowLeft,
  Search,
  Plus,
  Minus,
  Trash2,
  User,
  ChevronDown,
  Check,
  X,
  ShoppingBag,
} from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { postSale, type SaleItemInput } from '../../services/sales'
import { formatNum } from '../../lib/sizeAndUnits'
import type { StockUnit } from '../../types/domain'

/**
 * New bill.
 *
 * One screen, no wizard. Search or tap a product, set quantity, choose who is
 * paying and how much of it is cash. The whole bill is visible as it is built,
 * which is what a counter actually needs — nobody wants to page through steps
 * while a customer waits.
 */

interface CartLine {
  variantId: string
  productName: string
  variantLabel: string
  unit: StockUnit
  unitPrice: number
  qty: number
  maxQty: number
  /** the carpet's area, so a bill can show "15 sqft each" */
  areaSqft?: number | null
  /** the ₹/sqft it was quoted at, if any */
  ratePerSqft?: number | null
}

type Buyer = 'walkin' | 'retail' | 'credit' | 'wholesale'

export function NewSale() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const [search, setSearch] = useState('')
  const [lines, setLines] = useState<CartLine[]>([])
  const [buyer, setBuyer] = useState<Buyer>('walkin')
  const [customerId, setCustomerId] = useState<string>('')
  const [amountPaid, setAmountPaid] = useState<string>('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [saving, setSaving] = useState(false)
  const [pickingCustomer, setPickingCustomer] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** products joined with their sizes and prices, computed once */
  const catalogue = useLiveQuery(async () => {
    const [products, variants, prices, balances] = await Promise.all([
      db.products.filter((p) => p.is_active).toArray(),
      db.product_variants.filter((v) => v.is_active).toArray(),
      db.product_prices.toArray(),
      location ? db.stock_balances.toArray() : Promise.resolve([]),
    ])

    // newest price per variant + price type
    const priceMap = new Map<string, number>()
    for (const p of prices) {
      if (p.price_type !== 'retail' && p.price_type !== 'wholesale') continue
      const key = `${p.variant_id}:${p.price_type}`
      if (!priceMap.has(key)) priceMap.set(key, p.new_price ?? 0) // rows come newest-first
    }

    // only the stock that is actually at the place being billed can be sold.
    // Counting another counter's shelf here would offer goods this counter
    // does not have, and the bill would fail only at the very end.
    const holderKeys = await (async () => {
      if (!location) return new Set<string>()
      if (location.stock_mode === 'shared_pool' && location.stock_pool_id) {
        return new Set([`pool:${location.stock_pool_id}`])
      }
      return new Set([`loc:${location.id}`])
    })()

    return products.map((product) => {
      const own = variants.filter((v) => v.product_id === product.id)
      return {
        product,
        variants: own.map((v) => {
          const balance = balances.find(
            (b) => b.variant_id === v.id && holderKeys.has(b.holder_key)
          ) ?? balances.find((b) => b.variant_id === v.id && b.holder_key.startsWith('loc:') && holderKeys.size === 0)
          return {
            variant: v,
            retail: priceMap.get(`${v.id}:retail`) ?? v.retail_price ?? 0,
            wholesale: priceMap.get(`${v.id}:wholesale`) ?? v.wholesale_price ?? 0,
            stock: balance?.sellable_qty ?? 0,
            // goods sent but not yet signed for are physically there; showing
            // them as sellable would overstate what the counter can hand over
            inTransit: balance?.in_transit_qty ?? 0,
          }
        }),
      }
    })
  }, [location?.id], [])

  const customers = useLiveQuery(async () => {
    const rows = await db.customers.filter((c) => c.is_active && !c.is_walk_in).toArray()
    return rows.sort((a, b) => a.name.localeCompare(b.name))
  }, [], [])

  const filtered = useMemo(() => {
    if (!catalogue) return []
    const q = search.trim().toLowerCase()
    const matches = q
      ? catalogue.filter(
          (r) =>
            r.product.name.toLowerCase().includes(q) ||
            (r.product.sku ?? '').toLowerCase().includes(q) ||
            r.variants.some((v) => (v.variant.variant_sku ?? '').toLowerCase().includes(q))
        )
      : catalogue
    return matches.slice(0, 40)
  }, [catalogue, search])

  const total = useMemo(
    () => lines.reduce((sum, l) => sum + l.qty * l.unitPrice, 0),
    [lines]
  )
  // Retail and walk-in both settle at the counter. Until an amount is actually
  // typed, treat it as paid in full rather than silently creating credit.
  const paid = amountPaid === '' ? (buyer === 'credit' ? 0 : total) : Number(amountPaid) || 0
  const due = Math.max(0, total - paid)
  const selectedCustomer = customers?.find((c) => c.id === customerId)

  function addLine(
    variantId: string,
    productName: string,
    variantLabel: string,
    unit: StockUnit,
    price: number,
    maxQty: number
  ) {
    setError(null)
    setLines((prev) => {
      const existing = prev.findIndex((l) => l.variantId === variantId)
      if (existing >= 0) {
        const next = [...prev]
        next[existing] = { ...next[existing], qty: next[existing].qty + 1 }
        return next
      }
      const variant = catalogue?.flatMap((c) => c.variants).find((v) => v.variant.id === variantId)?.variant
      return [
        ...prev,
        {
          variantId,
          productName,
          variantLabel,
          unit,
          unitPrice: price,
          qty: 1,
          maxQty,
          areaSqft: variant?.area_sqft ?? null,
          ratePerSqft: variant?.retail_rate_per_sqft ?? null,
        },
      ]
    })
  }

  function setQty(variantId: string, qty: number) {
    setLines((prev) =>
      prev
        .map((l) => (l.variantId === variantId ? { ...l, qty: Math.max(0, qty) } : l))
        .filter((l) => l.qty > 0)
    )
  }

  /**
   * Selling a carpet whole or cut to size. The price follows the unit: a
   * 3 × 5 at ₹88 a square foot is ₹1,320 as a piece, ₹88 a square foot cut,
   * and the stock leaves in the same amount of carpet either way.
   */
  function switchUnit(variantId: string, unit: StockUnit) {
    setLines((prev) =>
      prev.map((l) => {
        if (l.variantId !== variantId || l.unit === unit) return l
        const area = l.areaSqft && l.areaSqft > 0 ? l.areaSqft : null
        const rate = l.ratePerSqft && l.ratePerSqft > 0 ? l.ratePerSqft : null
        if (unit === 'sqft') {
          const perSqft = rate ?? (area ? Math.round(((l.unitPrice / area) + Number.EPSILON) * 100) / 100 : l.unitPrice)
          const newQty = area ? Math.round(l.qty * area * 100) / 100 : l.qty
          return { ...l, unit, unitPrice: perSqft, qty: newQty, maxQty: area ? l.maxQty * area : l.maxQty }
        }
        // back to whole pieces
        const newQty = area ? Math.round((l.qty / area) * 100) / 100 : l.qty
        const piecePrice = rate && area ? Math.round(rate * area * 100) / 100 : l.unitPrice
        return { ...l, unit, unitPrice: piecePrice, qty: newQty, maxQty: area ? l.maxQty / area : l.maxQty }
      })
    )
  }

  function setPrice(variantId: string, price: number) {
    setLines((prev) => prev.map((l) => (l.variantId === variantId ? { ...l, unitPrice: Math.max(0, price) } : l)))
  }

  async function save() {
    setError(null)
    if (!staff) return
    if (!location) {
      setError('Choose a counter first.')
      return
    }
    if (!lines.length) {
      setError('Add at least one item.')
      return
    }
    if (buyer !== 'walkin' && !customerId) {
      setError(
        buyer === 'credit'
          ? 'Choose the party taking goods on credit.'
          : buyer === 'wholesale'
            ? 'Choose the trade party buying at wholesale.'
            : 'Choose the retail customer.'
      )
      return
    }

    const walkin = await db.customers.filter((c) => c.is_walk_in).first()
    const resolvedCustomerId = buyer === 'walkin' ? walkin?.id : customerId
    if (!resolvedCustomerId) {
      setError('No walk-in customer found. Set up a party instead.')
      return
    }

    // A walk-in cannot leave a balance, so they always pay in full.
    const payingNow = buyer === 'walkin' ? total : paid

    setSaving(true)
    try {
      const items: SaleItemInput[] = lines.map((l) => ({
        variant_id: l.variantId,
        qty: l.qty,
        sale_unit: l.unit,
        actual_unit_price: l.unitPrice,
        price_source: 'manual_override',
      }))

      const result = await postSale(
        {
          customer_id: resolvedCustomerId,
          location_id: location.id,
          sale_type: buyer === 'wholesale' ? 'wholesale' : 'retail',
          invoice_format: buyer === 'credit' ? 'detailed_invoice' : 'cash_memo',
          items,
          payment_lines:
            payingNow > 0
              ? [{ method, amount: Math.min(payingNow, total) }]
              : [],
          notes: buyer === 'credit' ? 'Credit sale' : undefined,
        },
        staff
      )

      if (result.pendingApproval) {
        toast('warning', 'A price below the floor needs owner approval — the bill is held, not lost.')
        navigate('/staff')
        return
      }

      // report what the posted bill actually owes, never what the form guessed
      const billNo = result.sale.invoice_number ?? result.sale.local_receipt_ref
      const actuallyDue = result.sale.balance_due ?? 0
      toast(
        'success',
        actuallyDue > 0.004
          ? `Bill ${billNo} saved · ₹${Math.round(actuallyDue)} on credit.`
          : `Bill ${billNo} saved · paid in full.`
      )
      navigate(`/sales/${result.sale.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this bill.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="max-w-[720px] mx-auto pb-[210px]">
      {/* header */}
      <div className="flex items-center gap-2 mb-3">
        <button
          onClick={() => navigate('/')}
          className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[20px] font-bold text-ink leading-tight">New bill</h1>
          <div className="text-[11.5px] text-muted">{location?.name ?? 'Main Shop'}</div>
        </div>
      </div>

      {/* search */}
      <div className="relative mb-3">
        <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          className="field field-icon"
          placeholder="Search a carpet, runner, doormat…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          inputMode="search"
        />
        {search ? (
          <button
            className="absolute right-3 top-1/2 -translate-y-1/2 text-muted"
            onClick={() => setSearch('')}
            aria-label="Clear"
          >
            <X size={16} />
          </button>
        ) : null}
      </div>

      {/* product list */}
      <div className="space-y-2 mb-4">
        {filtered.length === 0 ? (
          <div className="card p-8 text-center">
            <ShoppingBag size={26} className="text-muted mx-auto mb-2" />
            <div className="text-[13.5px] font-semibold text-ink">
              {catalogue && catalogue.length === 0 ? 'No products yet' : 'Nothing matched'}
            </div>
            <div className="text-[12px] text-muted mt-1">
              {catalogue && catalogue.length === 0
                ? 'Add your stock once and every bill after that takes seconds.'
                : 'Try a shorter word.'}
            </div>
            {catalogue && catalogue.length === 0 ? (
              <button className="btn btn-primary mt-3" onClick={() => navigate('/inventory')}>
                Add products
              </button>
            ) : null}
          </div>
        ) : (
          filtered.map(({ product, variants }) =>
            variants.map((v) => {
              const inCart = lines.find((l) => l.variantId === v.variant.id)
              const label = v.variant.size_display ?? ''
              // A walk-in pays the shop's retail price, exactly like a named
              // retail customer. Wholesale is a deliberate choice, never the
              // default a counter falls into.
              const price = buyer === 'wholesale' ? v.wholesale || v.retail : v.retail
              if (price <= 0 && !inCart) {
                // nothing to sell at yet; still tappable if already priced in the cart
              }
              return (
                <div
                  key={v.variant.id}
                  className={clsx(
                    'card p-3 flex items-center gap-3 transition',
                    inCart ? 'border-accent/50 bg-panel-raised' : ''
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] font-semibold text-ink truncate leading-tight">
                      {product.name}
                      {label ? <span className="text-muted font-normal"> · {label}</span> : null}
                    </div>
                    <div className="text-[11.5px] text-muted mt-0.5 flex items-center gap-2">
                      <span className="mono">₹{formatNum(price)}</span>
                      <span className="text-muted/60">/</span>
                      <span>{v.variant.default_sale_unit}</span>
                      {v.variant.retail_rate_per_sqft && v.variant.area_sqft ? (
                        <span className="text-muted/80">
                          · ₹{formatNum(v.variant.retail_rate_per_sqft)}/sqft
                        </span>
                      ) : null}
                      {v.stock > 0 ? (
                        <span className="text-success">{formatNum(v.stock)} in stock</span>
                      ) : (
                        <span className="text-danger">out of stock</span>
                      )}
                    </div>
                  </div>

                  {inCart ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        className="w-9 h-9 rounded-lg bg-navy-deep border border-line flex items-center justify-center text-ink active:scale-95"
                        onClick={() => setQty(v.variant.id, inCart.qty - 1)}
                        aria-label="Less"
                      >
                        <Minus size={15} />
                      </button>
                      <span className="w-8 text-center text-[14px] font-bold mono">{inCart.qty}</span>
                      <button
                        className="w-9 h-9 rounded-lg bg-accent text-[#14243a] flex items-center justify-center active:scale-95"
                        onClick={() => setQty(v.variant.id, inCart.qty + 1)}
                        aria-label="More"
                      >
                        <Plus size={15} strokeWidth={2.8} />
                      </button>
                    </div>
                  ) : (
                    <button
                      className="w-10 h-10 rounded-xl bg-accent text-[#14243a] flex items-center justify-center shrink-0 active:scale-95"
                      onClick={() =>
                        addLine(
                          v.variant.id,
                          product.name,
                          label,
                          v.variant.default_sale_unit,
                          price,
                          v.stock
                        )
                      }
                      aria-label={`Add ${product.name}`}
                    >
                      <Plus size={18} strokeWidth={2.8} />
                    </button>
                  )}
                </div>
              )
            })
          )
        )}
      </div>

      {/* ---- the bill ---- */}
      {lines.length > 0 ? (
        <div className="card overflow-hidden mb-4">
          <div className="px-4 py-3 border-b border-line flex items-center justify-between">
            <span className="text-[13px] font-semibold text-ink">On this bill</span>
            <button className="text-[12px] text-danger font-semibold" onClick={() => setLines([])}>
              Clear
            </button>
          </div>
          <div className="divide-y divide-line">
            {lines.map((l) => (
              <div key={l.variantId} className="px-4 py-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold text-ink truncate">
                      {l.productName}
                      {l.variantLabel ? <span className="text-muted font-normal"> · {l.variantLabel}</span> : null}
                    </div>
                    <div className="text-[11px] text-muted">
                      {l.qty} {l.unit} × ₹{formatNum(l.unitPrice)}
                      {l.areaSqft && l.unit === 'piece' ? (
                        <span className="text-muted/70"> · {formatNum(l.areaSqft)} sqft each</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="text-[14px] font-bold text-ink mono shrink-0">₹{formatNum(l.qty * l.unitPrice)}</div>
                  <button
                    className="text-muted hover:text-danger shrink-0 ml-1"
                    onClick={() => setQty(l.variantId, 0)}
                    aria-label="Remove"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
                <div className="flex items-center gap-2 mt-2">
                  <span className="text-[11px] text-muted">Rate</span>
                  <input
                    className="field !py-1.5 !min-h-0 w-24 text-center text-[13px]"
                    inputMode="decimal"
                    value={l.unitPrice}
                    onChange={(e) => setPrice(l.variantId, Number(e.target.value) || 0)}
                  />
                  {l.areaSqft && l.areaSqft > 0 ? (
                    <div className="flex gap-1">
                      <button
                        onClick={() => switchUnit(l.variantId, 'piece')}
                        className={clsx(
                          'rounded-lg px-2 py-1 text-[10.5px] font-semibold border',
                          l.unit === 'piece' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                        )}
                      >
                        whole
                      </button>
                      <button
                        onClick={() => switchUnit(l.variantId, 'sqft')}
                        className={clsx(
                          'rounded-lg px-2 py-1 text-[10.5px] font-semibold border',
                          l.unit === 'sqft' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                        )}
                      >
                        sqft
                      </button>
                    </div>
                  ) : null}
                  <span className="text-[11px] text-muted ml-auto">
                    {l.maxQty > 0 ? `${formatNum(l.maxQty)} available` : 'no stock recorded'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* ---- who is buying ---- */}
      <div className="card p-4 mb-4">
        <div className="label">Who is buying</div>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { key: 'walkin', title: 'Walk-in', hint: 'Pays now' },
              { key: 'retail', title: 'Retail', hint: 'Named, pays now' },
              { key: 'credit', title: 'Credit', hint: 'Pays later' },
              { key: 'wholesale', title: 'Wholesale', hint: 'Trade rate' },
            ] as const
          ).map((b) => (
            <button
              key={b.key}
              onClick={() => {
                setBuyer(b.key)
                setError(null)
                setAmountPaid('')
                if (b.key === 'walkin') setCustomerId('')
              }}
              className={clsx(
                'rounded-xl px-2 py-2.5 text-center border transition active:scale-[0.98]',
                buyer === b.key
                  ? 'bg-accent text-[#14243a] border-accent'
                  : 'bg-navy-deep border-line text-muted'
              )}
            >
              <div className="text-[13px] font-bold">{b.title}</div>
              <div className={clsx('text-[10px]', buyer === b.key ? 'text-[#14243a]/70' : 'text-muted')}>
                {b.hint}
              </div>
            </button>
          ))}
        </div>

        {buyer !== 'walkin' ? (
          <button
            className="w-full mt-3 raised p-3 flex items-center gap-2.5 text-left active:scale-[0.99]"
            onClick={() => setPickingCustomer(true)}
          >
            <div className="w-9 h-9 rounded-full bg-accent/15 flex items-center justify-center shrink-0">
              <User size={16} className="text-accent" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold text-ink truncate">
                {selectedCustomer?.name ?? 'Choose a party'}
              </div>
              <div className="text-[11px] text-muted">
                {selectedCustomer ? selectedCustomer.phone || 'No phone' : 'Tap to pick who is taking the goods'}
              </div>
            </div>
            <ChevronDown size={16} className="text-muted shrink-0" />
          </button>
        ) : null}
      </div>

      {/* ---- payment ---- */}
      <div className="card p-4">
        <div className="flex items-baseline justify-between mb-3">
          <span className="text-[13px] font-semibold text-ink">Amount received</span>
          {buyer !== 'walkin' ? (
            <button className="text-[12px] text-accent font-semibold" onClick={() => setAmountPaid(String(Math.round(total)))}>
              Paid in full
            </button>
          ) : null}
        </div>

        {buyer !== 'credit' ? (
          <div className="text-[12px] text-muted mb-3">
            {buyer === 'walkin' ? 'Walk-in customers pay' : 'Retail customers pay'} the full amount now.
            Type a smaller amount only if they are paying part.
          </div>
        ) : (
          <div className="text-[12px] text-muted mb-3">
            Leave this blank to put the whole bill on credit.
          </div>
        )}

        {buyer !== 'walkin' ? (
          <input
            className="field mb-3"
            inputMode="decimal"
            placeholder={`${formatNum(paid)} of ₹${formatNum(total)}`}
            value={amountPaid}
            onChange={(e) => setAmountPaid(e.target.value.replace(/[^\d.]/g, ''))}
          />
        ) : null}

        {buyer !== 'walkin' && paid > 0 ? (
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
                  'flex-1 rounded-xl py-2 text-[12.5px] font-semibold border transition',
                  method === m.key ? 'bg-accent text-[#14243a] border-accent' : 'bg-navy-deep border-line text-muted'
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
        ) : null}

        <div className="space-y-1.5 pt-3 border-t border-line">
          <Row label="Bill total" value={`₹${formatNum(total)}`} strong />
          {buyer !== 'walkin' && paid > 0 ? <Row label="Received now" value={`₹${formatNum(Math.min(paid, total))}`} /> : null}
          {buyer !== 'walkin' && due > 0.004 ? (
            <Row label="Goes on credit" value={`₹${formatNum(due)}`} tone="warning" />
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="mt-3 rounded-xl bg-danger/10 border border-danger/30 px-3.5 py-2.5 text-[12.5px] text-danger">
          {error}
        </div>
      ) : null}

      {/* ---- sticky action bar ---- */}
      <div className="fixed bottom-[68px] lg:bottom-0 inset-x-0 z-20 bg-page border-t border-line px-4 pt-3 pb-3 shadow-[0_-8px_24px_rgba(4,12,22,0.85)] no-print">
        <div className="max-w-[720px] mx-auto flex items-center gap-3">
          <div className="min-w-0">
            <div className="text-[10.5px] text-muted leading-none">Total</div>
            <div className="text-[20px] font-bold text-ink mono leading-tight">₹{formatNum(total)}</div>
          </div>
          <button
            className="btn btn-primary flex-1 !min-h-[50px] text-[15.5px]"
            onClick={() => void save()}
            disabled={saving || lines.length === 0}
          >
            {saving ? 'Saving…' : buyer === 'credit' ? 'Save on credit' : 'Complete bill'}
            {!saving ? <Check size={17} strokeWidth={2.6} /> : null}
          </button>
        </div>
      </div>

      {/* ---- customer picker ---- */}
      {pickingCustomer ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setPickingCustomer(false)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line max-h-[80vh] flex flex-col safe-bottom">
            <div className="flex items-center justify-between px-5 py-4 border-b border-line">
              <span className="text-[16px] font-bold text-ink">Choose a party</span>
              <button onClick={() => setPickingCustomer(false)} className="text-muted" aria-label="Close">
                <X size={19} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              {customers && customers.length > 0 ? (
                customers.map((c) => (
                  <button
                    key={c.id}
                    className={clsx(
                      'w-full text-left rounded-xl px-3.5 py-3 mb-1.5 flex items-center gap-3',
                      customerId === c.id ? 'bg-accent/15 border border-accent/40' : 'raised'
                    )}
                    onClick={() => {
                      setCustomerId(c.id)
                      setPickingCustomer(false)
                    }}
                  >
                    <div className="w-9 h-9 rounded-full bg-accent/15 text-accent flex items-center justify-center text-[12px] font-bold shrink-0">
                      {c.name.slice(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-semibold text-ink truncate">{c.name}</div>
                      <div className="text-[11px] text-muted">{c.phone || 'No phone'}</div>
                    </div>
                    {customerId === c.id ? <Check size={17} className="text-accent shrink-0" /> : null}
                  </button>
                ))
              ) : (
                <div className="text-center py-8">
                  <div className="text-[13px] text-muted">No parties yet.</div>
                  <button className="btn btn-primary mt-3" onClick={() => navigate('/customers')}>
                    Add a party
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function Row({
  label,
  value,
  strong,
  tone,
}: {
  label: string
  value: string
  strong?: boolean
  tone?: 'warning'
}) {
  return (
    <div className="flex items-center justify-between">
      <span className={clsx('text-[12.5px]', tone === 'warning' ? 'text-warning font-semibold' : 'text-muted')}>
        {label}
      </span>
      <span
        className={clsx(
          'mono',
          strong ? 'text-[16px] font-bold text-ink' : 'text-[13px]',
          tone === 'warning' ? 'text-warning font-bold' : 'text-ink'
        )}
      >
        {value}
      </span>
    </div>
  )
}
