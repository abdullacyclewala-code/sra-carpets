import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Plus, Minus, Trash2, Check, PackagePlus, Search, X, Tag, Sparkles } from 'lucide-react'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { postQuickBill } from '../../services/quickBill'
import { createCategory } from '../../services/catalog'
import {
  blankNewLine,
  buildPriceRows,
  convertUnit,
  deriveCategoryPrefix,
  draftFromRow,
  draftNum,
  draftToPin,
  estimateBill,
  filterPriceRows,
  findSavedMatch,
  plainNum,
  type BillDraftLine,
  type PriceRow,
} from '../../services/quickPicker'
import { formatNum } from '../../lib/sizeAndUnits'
import type { QuickPin } from '../../services/quickBill'

/**
 * Quick bill — make a bill from the price list, stock or no stock.
 *
 * Every product/pic the shop has saved carries both prices (selling and cost)
 * under its category. Pick any of them — as many pieces as the customer takes,
 * whether or not a single piece is on the shelf. A product that is not saved
 * yet can be typed on the bill itself: name, category, selling and cost; it is
 * saved to the catalogue by the same bill, so next time it is one tap.
 *
 * The profit shown here is computed by the same planning functions the bill
 * posts with — what is on screen is what the sale records.
 */

const NEW_CATEGORY = '__new__'

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

type Method = 'cash' | 'upi'

export function QuickBill() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)
  const isOwner = staff?.role === 'owner'

  const [lines, setLines] = useState<BillDraftLine[]>([])
  const [search, setSearch] = useState('')
  const [categoryId, setCategoryId] = useState('all')
  const [showAll, setShowAll] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState('')
  const [paid, setPaid] = useState('')
  const [method, setMethod] = useState<Method>('cash')
  const [customerId, setCustomerId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ id: string; no: string; total: number; profit: number; saved: number } | null>(null)

  const holderKey = location ? `loc:${location.id}` : null

  const data = useLiveQuery(async () => {
    const [products, variants, prices, lots, categories, balances] = await Promise.all([
      db.products.toArray(),
      db.product_variants.toArray(),
      db.product_prices.toArray(),
      db.stock_lots.toArray(),
      db.categories.filter((c) => c.is_active).toArray(),
      db.stock_balances.toArray(),
    ])
    return { products, variants, prices, lots, categories, balances }
  }, [], undefined)

  const customers = useLiveQuery(
    async () => (await db.customers.filter((c) => c.is_active && !c.is_walk_in).toArray()).sort((a, b) => a.name.localeCompare(b.name)),
    [],
    []
  )

  const categories = useMemo(
    () => [...(data?.categories ?? [])].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name)),
    [data]
  )

  const rows = useMemo<PriceRow[]>(() => {
    if (!data) return []
    return buildPriceRows({
      products: data.products,
      variants: data.variants,
      prices: data.prices,
      lots: data.lots,
      categories: data.categories,
      balances: data.balances,
      holderKey,
    })
  }, [data, holderKey])

  const visible = useMemo(() => {
    const list = filterPriceRows(rows, { categoryId, search })
    // a short first page keeps "Add a new product" within thumb reach; searching
    // shows more at once because the list is already narrowed
    const page = search.trim() ? 40 : 12
    return showAll ? list : list.slice(0, page)
  }, [rows, categoryId, search, showAll])
  const visibleTotal = useMemo(
    () => filterPriceRows(rows, { categoryId, search }).length,
    [rows, categoryId, search]
  )

  const countByCategory = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of rows) m.set(r.categoryId, (m.get(r.categoryId) ?? 0) + 1)
    return m
  }, [rows])

  const estimate = useMemo(
    () =>
      estimateBill(lines, {
        rows,
        holderKey: holderKey ?? '',
        snapshot: { balances: data?.balances ?? [], lots: data?.lots ?? [] },
      }),
    [lines, rows, holderKey, data]
  )

  const total = estimate.total
  const cost = estimate.cost
  const profit = estimate.profit
  const paidN = paid === '' ? total : draftNum(paid)
  const due = Math.max(0, total - paidN)

  const everyLineOk = lines.length > 0 && lines.every((l) => estimate.perLine[l.key]?.ok)
  const canPost = everyLineOk && total > 0 && (due <= 0.004 || Boolean(customerId))

  /** the category a new line starts in: the chip in view, else the first one */
  const defaultNewCategory = categoryId !== 'all' ? categoryId : (categories[0]?.id ?? '')

  function update(key: string, patch: Partial<BillDraftLine>) {
    setError(null)
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  }

  /** Tap a saved product: add it, or one more piece of it. */
  function pick(row: PriceRow) {
    setError(null)
    setLines((prev) => {
      const existing = prev.find((l) => l.kind === 'saved' && l.variantId === row.variantId)
      if (existing) {
        return prev.map((l) =>
          l.key === existing.key ? { ...l, qty: plainNum(Math.max(0, draftNum(l.qty)) + 1) } : l
        )
      }
      return [...prev, draftFromRow(row)]
    })
  }

  function setQty(key: string, qty: number) {
    if (qty <= 0) {
      setLines((prev) => prev.filter((l) => l.key !== key))
    } else {
      update(key, { qty: plainNum(qty) })
    }
  }

  function useSavedProduct(line: BillDraftLine, row: PriceRow) {
    setLines((prev) =>
      prev.map((l) =>
        l.key === line.key
          ? { ...draftFromRow(row, l.key), qty: l.qty && draftNum(l.qty) > 0 ? l.qty : '1' }
          : l
      )
    )
  }

  async function post() {
    if (!staff || !location) return
    setBusy(true)
    setError(null)
    try {
      // a category invented on this bill is created first, so the product can
      // be saved under it with everything else
      let newCatId: string | null = null
      const wantsNewCategory = lines.some((l) => l.kind === 'new' && l.categoryId === NEW_CATEGORY)
      if (wantsNewCategory) {
        const name = newCategoryName.trim()
        if (!name) throw new Error('Name the new category first.')
        const allCategories = data?.categories ?? []
        const same = allCategories.find((c) => c.name.trim().toLowerCase() === name.toLowerCase())
        if (same) {
          // the category already exists under this name — use it, never duplicate
          newCatId = same.id
        } else {
          const prefix = deriveCategoryPrefix(name, allCategories.map((c) => c.sku_prefix))
          if (!prefix) throw new Error('The category name needs at least two letters.')
          const cat = await createCategory(
            { name, sku_prefix: prefix, default_base_unit: 'piece' },
            staff
          )
          newCatId = cat.id
        }
      }

      const pins: QuickPin[] = lines.map((l) => {
        const pin = draftToPin(l)
        if (l.kind === 'new' && l.categoryId === NEW_CATEGORY && newCatId) {
          return { ...pin, category_id: newCatId }
        }
        return pin
      })

      const res = await postQuickBill(
        {
          location_id: location.id,
          customer_id: customerId || undefined,
          payment_lines: paidN > 0 ? [{ method, amount: Math.min(paidN, total) }] : [],
          lines: pins,
        },
        staff
      )
      const saved = res.lines.filter((l) => l.qty_unknown > 0).length
      setDone({
        id: res.sale.id,
        no: res.sale.invoice_number ?? res.sale.local_receipt_ref,
        total: res.sale.grand_total,
        profit: res.sale.gross_profit,
        saved,
      })
      toast('success', `Bill ${res.sale.invoice_number ?? res.sale.local_receipt_ref} saved · ${rupee(res.sale.gross_profit)} profit.`)
      setLines([])
      setPaid('')
      setCustomerId('')
      setNewCategoryName('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save this bill.')
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="max-w-[720px] mx-auto space-y-3 pb-10">
        <div className="card p-5 text-center">
          <div className="w-12 h-12 rounded-full bg-success/15 text-success flex items-center justify-center mx-auto">
            <Check size={24} strokeWidth={3} />
          </div>
          <div className="text-[16px] font-bold text-ink mt-3">Bill {done.no} saved</div>
          <div className="text-[12.5px] text-muted mt-1">
            Sale {rupee(done.total)} · profit <b className="text-accent">{rupee(done.profit)}</b> — in today's figures already.
          </div>
        </div>

        {done.saved > 0 ? (
          <button className="card p-4 w-full text-left flex items-center gap-3 active:scale-[0.99]" onClick={() => navigate('/quick/stock')}>
            <PackagePlus size={20} className="text-accent shrink-0" />
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-ink">Add the pieces that arrived to stock</div>
              <div className="text-[11px] text-muted">Billed without stock — put the pieces on the shelf when counted.</div>
            </div>
          </button>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          <button className="btn btn-secondary" onClick={() => { setDone(null) }}>
            <Plus size={16} /> Another bill
          </button>
          <button className="btn btn-primary" onClick={() => navigate(`/sales/${done.id}`)}>
            See the bill
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3 pb-[210px]">
      <div className="flex items-center gap-2">
        <button
          onClick={() => navigate('/')}
          className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95 shrink-0"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0">
          <div className="text-[17px] font-bold text-ink leading-tight flex items-center gap-1.5">
            <Sparkles size={15} className="text-accent" /> Quick bill
          </div>
          <div className="text-[11px] text-muted">Pick from the price list, or add a new pic — stock doesn't stop a bill.</div>
        </div>
      </div>

      {/* ---- the price list: pick any saved product ---- */}
      <div className="space-y-2">
        <div className="relative">
          <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            className="field field-icon"
            placeholder="Search a product by name, size or code"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setShowAll(false) }}
            inputMode="search"
          />
          {search ? (
            <button className="absolute right-3 top-1/2 -translate-y-1/2 text-muted" onClick={() => setSearch('')} aria-label="Clear">
              <X size={16} />
            </button>
          ) : null}
        </div>

        {categories.length > 0 ? (
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 -mx-1 px-1">
            <button
              className={
                'shrink-0 rounded-full border px-3 py-1.5 text-[11.5px] font-semibold ' +
                (categoryId === 'all' ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')
              }
              onClick={() => { setCategoryId('all'); setShowAll(false) }}
            >
              All · {rows.length}
            </button>
            {categories.map((c) => (
              <button
                key={c.id}
                className={
                  'shrink-0 rounded-full border px-3 py-1.5 text-[11.5px] font-semibold ' +
                  (categoryId === c.id ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')
                }
                onClick={() => { setCategoryId(c.id); setShowAll(false) }}
              >
                {c.name} · {countByCategory.get(c.id) ?? 0}
              </button>
            ))}
          </div>
        ) : null}

        {!data ? (
          <div className="card p-6 text-center text-[12px] text-muted">Loading the price list…</div>
        ) : rows.length === 0 ? (
          <div className="card p-6 text-center">
            <div className="text-[13px] font-semibold text-ink">No products saved yet</div>
            <div className="text-[11.5px] text-muted mt-1">Add the first one below — it stays saved for the next bill.</div>
          </div>
        ) : visible.length === 0 ? (
          <div className="card p-5 text-center text-[12.5px] text-muted">
            Nothing matched “{search}”. You can still add it as a new product below.
          </div>
        ) : (
          <div className="card overflow-hidden divide-y divide-line">
            {visible.map((r) => {
              const onBill = lines.find((l) => l.kind === 'saved' && l.variantId === r.variantId)
              return (
                <div key={r.variantId} className="flex items-center gap-2 px-3.5 py-2.5">
                  <button className="min-w-0 flex-1 text-left active:opacity-70" onClick={() => pick(r)}>
                    <div className="text-[13.5px] font-semibold text-ink truncate leading-tight">
                      {r.name}
                      {r.size ? <span className="text-muted font-normal"> · {r.size}</span> : null}
                    </div>
                    <div className="text-[11px] mt-0.5 flex items-center gap-1.5 flex-wrap">
                      <span className="mono font-semibold text-accent">{rupee(r.sell)}</span>
                      <span className="text-muted/60">sells</span>
                      {isOwner ? (
                        <>
                          <span className="text-muted/50">·</span>
                          <span className="mono text-muted">cost {r.cost > 0 ? rupee(r.cost) : '—'}</span>
                        </>
                      ) : null}
                      <span className="text-muted/50">·</span>
                      <span className={r.stock > 0 ? 'text-success' : 'text-warning'}>
                        {r.stock > 0 ? `${formatNum(r.stock)} in stock` : 'no stock'}
                      </span>
                    </div>
                  </button>
                  {onBill ? (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        className="w-8 h-8 rounded-lg bg-navy-deep border border-line flex items-center justify-center text-ink active:scale-95"
                        onClick={() => setQty(onBill.key, draftNum(onBill.qty) - 1)}
                        aria-label={`One less ${r.name}`}
                      >
                        <Minus size={14} />
                      </button>
                      <span className="w-7 text-center text-[13px] font-bold mono">{formatNum(draftNum(onBill.qty))}</span>
                      <button
                        className="w-8 h-8 rounded-lg bg-accent text-[#14243a] flex items-center justify-center active:scale-95"
                        onClick={() => pick(r)}
                        aria-label={`One more ${r.name}`}
                      >
                        <Plus size={15} strokeWidth={2.8} />
                      </button>
                    </div>
                  ) : (
                    <button
                      className="w-9 h-9 rounded-xl bg-accent text-[#14243a] flex items-center justify-center shrink-0 active:scale-95"
                      onClick={() => pick(r)}
                      aria-label={`Add ${r.name}`}
                    >
                      <Plus size={17} strokeWidth={2.8} />
                    </button>
                  )}
                </div>
              )
            })}
            {!showAll && visibleTotal > visible.length ? (
              <button
                className="w-full px-3.5 py-2.5 text-[11.5px] font-semibold text-accent"
                onClick={() => setShowAll(true)}
              >
                Show all {visibleTotal} — or type to narrow it
              </button>
            ) : null}
          </div>
        )}
      </div>

      {/* ---- the bill ---- */}
      {lines.length > 0 ? (
        <div className="flex items-center justify-between px-1 pt-1">
          <span className="text-[13px] font-bold text-ink">On this bill</span>
          <button className="text-[11.5px] font-semibold text-danger" onClick={() => setLines([])}>
            Clear
          </button>
        </div>
      ) : null}

      {lines.map((l) => {
        const est = estimate.perLine[l.key]
        const problem = est?.error ?? null
        const area = est?.areaSqft ?? l.areaSqft ?? null
        const saved = l.kind === 'saved'
        const match = !saved ? findSavedMatch(rows, { name: l.name, size: l.size, sizeUnit: l.sizeUnit }) : null
        return (
          <div key={l.key} className={'card p-3 space-y-2.5 ' + (saved ? 'border-accent/40' : '')}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-ink leading-tight truncate">
                  {saved ? l.name : (l.name.trim() || 'New product')}
                </div>
                <div className="text-[10.5px] text-muted mt-0.5">
                  {saved ? (
                    <>
                      {categories.find((c) => c.id === l.categoryId)?.name
                        ? `${categories.find((c) => c.id === l.categoryId)?.name} · `
                        : ''}
                      {l.size ? `${l.size} · ` : ''}saved product
                    </>
                  ) : (
                    'new — will be saved to the catalogue'
                  )}
                </div>
              </div>
              {saved ? (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    className="w-8 h-8 rounded-lg bg-navy-deep border border-line flex items-center justify-center text-ink active:scale-95"
                    onClick={() => setQty(l.key, draftNum(l.qty) - 1)}
                    aria-label="One less"
                  >
                    <Minus size={14} />
                  </button>
                  <input
                    className="field !w-[52px] !min-h-0 !py-1.5 text-center text-[14px] font-bold"
                    inputMode="decimal"
                    value={l.qty}
                    onChange={(e) => update(l.key, { qty: e.target.value.replace(/[^\d.]/g, '') })}
                    aria-label="Pieces"
                  />
                  <button
                    className="w-8 h-8 rounded-lg bg-accent text-[#14243a] flex items-center justify-center active:scale-95"
                    onClick={() => setQty(l.key, draftNum(l.qty) + 1)}
                    aria-label="One more"
                  >
                    <Plus size={15} strokeWidth={2.8} />
                  </button>
                </div>
              ) : (
                <button
                  className="w-9 h-9 rounded-lg bg-panel border border-line flex items-center justify-center text-muted shrink-0"
                  onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                  aria-label="Remove"
                >
                  <Trash2 size={15} />
                </button>
              )}
            </div>

            {!saved ? (
              <>
                <input
                  className="field text-[14px] font-semibold"
                  placeholder="Product name, e.g. New Doormat"
                  value={l.name}
                  onChange={(e) => update(l.key, { name: e.target.value })}
                />
                {match ? (
                  <button
                    className="w-full text-left rounded-lg bg-accent/10 border border-accent/40 px-2.5 py-2 text-[11.5px] text-ink active:scale-[0.99]"
                    onClick={() => useSavedProduct(l, match)}
                  >
                    <b>Already saved:</b> {match.name}
                    {match.size ? ` · ${match.size}` : ''} — sells {rupee(match.sell)}, cost {rupee(match.cost)}. Tap to use it.
                  </button>
                ) : null}
                <div className="grid grid-cols-[1fr,84px] gap-2">
                  <div>
                    <div className="flex items-end justify-between mb-1">
                      <label className="label !mb-0">Size (optional)</label>
                      <div className="flex rounded-md overflow-hidden border border-line">
                        {(['ft', 'inch'] as const).map((u) => (
                          <button
                            key={u}
                            className={
                              'px-1.5 py-0.5 text-[9.5px] font-semibold ' +
                              (l.sizeUnit === u ? 'bg-accent text-[#14243a]' : 'bg-panel text-muted')
                            }
                            onClick={() => update(l.key, { sizeUnit: u })}
                          >
                            {u === 'ft' ? 'feet' : 'inches'}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      className="field text-[15px] font-semibold"
                      placeholder={l.sizeUnit === 'ft' ? '4*6' : '22/16'}
                      value={l.size}
                      onChange={(e) => update(l.key, { size: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="label">Pieces</label>
                    <input
                      className="field text-[15px] font-semibold text-center"
                      inputMode="decimal"
                      value={l.qty}
                      onChange={(e) => update(l.key, { qty: e.target.value.replace(/[^\d.]/g, '') })}
                    />
                  </div>
                </div>
                <div>
                  <label className="label">Category</label>
                  <select
                    className="field"
                    aria-label="Category"
                    value={l.categoryId}
                    onChange={(e) => update(l.key, { categoryId: e.target.value })}
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                    <option value={NEW_CATEGORY}>＋ New category…</option>
                  </select>
                  {l.categoryId === NEW_CATEGORY ? (
                    <input
                      className="field mt-1.5 text-[13.5px]"
                      placeholder="New category name, e.g. Prayer Mat"
                      value={newCategoryName}
                      onChange={(e) => setNewCategoryName(e.target.value)}
                    />
                  ) : null}
                </div>
              </>
            ) : null}

            <div className="grid grid-cols-2 gap-2">
              <div>
                <div className="flex items-end justify-between mb-1">
                  <label className="label !mb-0">Cost</label>
                  <div className="flex rounded-md overflow-hidden border border-line">
                    {(['piece', 'sqft'] as const).map((u) => (
                      <button
                        key={u}
                        className={
                          'px-1.5 py-0.5 text-[9.5px] font-semibold ' +
                          (l.costUnit === u ? 'bg-accent text-[#14243a]' : 'bg-panel text-muted')
                        }
                        onClick={() => update(l.key, convertUnit(l, 'cost', u))}
                      >
                        {u === 'piece' ? '/pic' : '/sqft'}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  className="field text-[17px] font-bold text-center"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label="Cost"
                  value={l.cost}
                  onChange={(e) => update(l.key, { cost: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </div>
              <div>
                <div className="flex items-end justify-between mb-1">
                  <label className="label !mb-0">Selling</label>
                  <div className="flex rounded-md overflow-hidden border border-line">
                    {(['piece', 'sqft'] as const).map((u) => (
                      <button
                        key={u}
                        className={
                          'px-1.5 py-0.5 text-[9.5px] font-semibold ' +
                          (l.sellUnit === u ? 'bg-accent text-[#14243a]' : 'bg-panel text-muted')
                        }
                        onClick={() => update(l.key, convertUnit(l, 'sell', u))}
                      >
                        {u === 'piece' ? '/pic' : '/sqft'}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  className="field text-[17px] font-bold text-center"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label="Selling"
                  value={l.sell}
                  onChange={(e) => update(l.key, { sell: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </div>
            </div>

            {(l.sellUnit === 'sqft' || l.costUnit === 'sqft') && area !== null && area > 0 && area < 10 ? (
              <div className="text-[10.5px] text-warning leading-snug">
                This mat is {formatNum(area)} sq ft — a doormat is sold by the pic. At ₹{formatNum(draftNum(l.sell))}/sqft the
                whole mat comes to ₹{formatNum(draftNum(l.sell) * area)}. Tap /pic if you are selling it whole.
              </div>
            ) : null}

            {est && (est.total > 0 || problem) ? (
              <div className="text-[11px] leading-snug">
                {problem ? (
                  <span className="text-warning">{problem}</span>
                ) : (
                  <span className="text-muted">
                    {area ? <span className="text-ink/80">{formatNum(area)} sq ft</span> : null}
                    {area ? ' · ' : ''}
                    {est.fromStock > 0 ? (
                      <span className="text-success">{formatNum(est.fromStock)} from stock</span>
                    ) : null}
                    {est.fromStock > 0 && est.unknown > 0 ? ' · ' : ''}
                    {est.unknown > 0 ? (
                      <span className="text-warning">{formatNum(est.unknown)} not in stock</span>
                    ) : null}
                    {' · '}line <b className="text-ink">{rupee(est.total)}</b> · cost {rupee(est.cost)} · profit{' '}
                    <b className="text-accent">{rupee(est.profit)}</b>
                  </span>
                )}
              </div>
            ) : null}
          </div>
        )
      })}

      <button
        className="btn btn-secondary w-full"
        onClick={() => setLines((prev) => [...prev, blankNewLine(defaultNewCategory)])}
      >
        <Tag size={15} /> Add a new product
      </button>

      {due > 0.004 ? (
        <div className="card p-3 space-y-2">
          <div className="text-[12px] font-semibold text-ink">
            {rupee(due)} is being taken on credit — who is it?
          </div>
          <select className="field" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Choose the party…</option>
            {(customers ?? []).map((c) => (
              <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ''}</option>
            ))}
          </select>
        </div>
      ) : null}

      {error ? <div className="card p-3 border-danger/40 text-[12px] text-danger">{error}</div> : null}

      {/* fixed bottom bar — total, payment, go. On a phone it sits ABOVE the
          bottom nav (68px), the same way the New Bill bar does — at bottom-0 it
          was hidden behind the nav and the Bill button could not be reached. */}
      <div className="fixed bottom-[68px] lg:bottom-0 inset-x-0 z-20 bg-navy-deep/95 backdrop-blur border-t border-line no-print">
        <div className="max-w-[720px] mx-auto px-3 pt-2.5 pb-3 space-y-2">
          <div className="flex items-center justify-between text-[11.5px]">
            <span className="text-muted">
              {lines.length === 0 ? 'Pick from the list above' : `Cost ${rupee(cost)} · `}
              {lines.length > 0 ? <span className="text-accent font-semibold">profit {rupee(profit)}</span> : null}
            </span>
            <span className="text-[16px] font-bold mono text-ink">{rupee(total)}</span>
          </div>
          <div className="flex gap-2">
            <div className="flex rounded-lg overflow-hidden border border-line shrink-0">
              {(['cash', 'upi'] as const).map((m) => (
                <button
                  key={m}
                  className={'px-3 text-[12px] font-semibold ' + (method === m ? 'bg-accent text-[#14243a]' : 'bg-panel text-muted')}
                  onClick={() => setMethod(m)}
                >
                  {m === 'cash' ? 'Cash' : 'UPI'}
                </button>
              ))}
            </div>
            <input
              className="field flex-1 text-[15px] font-semibold text-center"
              inputMode="decimal"
              placeholder={`Paid ${rupee(total)}`}
              value={paid}
              onChange={(e) => setPaid(e.target.value.replace(/[^\d.]/g, ''))}
            />
            <button
              className="btn btn-primary px-4 !min-h-[44px] text-[14px] shrink-0"
              disabled={busy || !canPost}
              onClick={() => void post()}
            >
              {busy ? 'Saving…' : 'Bill'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
