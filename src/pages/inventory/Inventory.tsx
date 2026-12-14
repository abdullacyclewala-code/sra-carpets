import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { Search, Plus, Package, Layers, X, Calculator, AlertTriangle } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { adjustStockByHand, postOpeningStock } from '../../services/stockOps'
import { runSync } from '../../services/syncEngine'
import { resetPullCheckpoints } from '../../services/syncPull'
import { createProduct, updateProduct } from '../../services/catalog'
import { formatNum, parseSizeExpression } from '../../lib/sizeAndUnits'
import type { StockUnit } from '../../types/domain'

/**
 * Stock.
 *
 * One list of everything sellable, with the two actions that matter at a
 * glance: add a single product (rare) and add a whole delivery at once (common).
 * Tapping a row opens quantity and price without leaving the screen.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

interface Row {
  variantId: string
  productId: string
  name: string
  size: string
  sku: string
  unit: StockUnit
  retail: number
  wholesale: number
  cost: number
  stock: number
}

export function Inventory() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const isOwner = staff?.role === 'owner'
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const [search, setSearch] = useState('')
  const [fetching, setFetching] = useState(false)
  const [openRow, setOpenRow] = useState<Row | null>(null)
  const [qty, setQty] = useState('')
  const [cost, setCost] = useState('')
  const [busy, setBusy] = useState(false)
  /** which job the sheet is doing for the tapped item */
  const [panel, setPanel] = useState<'add' | 'correct' | 'edit'>('add')
  const [correction, setCorrection] = useState<'plus' | 'minus'>('plus')
  const [correctQty, setCorrectQty] = useState('')
  const [correctReason, setCorrectReason] = useState('')
  const [editName, setEditName] = useState('')
  const [editSize, setEditSize] = useState('')
  const [editRetail, setEditRetail] = useState('')
  const [editCost, setEditCost] = useState('')

  // single-product quick add
  const [addOpen, setAddOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newSize, setNewSize] = useState('')
  const [newRetail, setNewRetail] = useState('')
  const [newRateSqft, setNewRateSqft] = useState('')
  const [newWholesale, setNewWholesale] = useState('')
  const [newQty, setNewQty] = useState('')
  const [newCost, setNewCost] = useState('')

  /**
   * Fetch the whole shop again.
   *
   * The phone normally keeps itself in step, but when it has fallen behind
   * there must be one plain button that fixes it and says what happened -
   * rather than asking the shop to go digging through menus.
   */
  async function getLatest() {
    setFetching(true)
    try {
      // forget the "last seen" marks: a full pull cannot skip anything
      await resetPullCheckpoints()
      const res = await runSync(db)
      if (res.needsSignIn) {
        toast('error', 'This phone is not signed in to the shop cloud. Use the amber bar at the top to sign in, then tap again.')
      } else if (res.pullError) {
        toast('error', `Could not reach the cloud: ${res.pullError}`)
      } else {
        toast('success', (res.pulled ?? 0) > 0 ? `Up to date — ${res.pulled} rows came down.` : 'Up to date. Nothing new on the cloud.')
      }
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not fetch.')
    } finally {
      setFetching(false)
    }
  }

  const categories = useLiveQuery(() => db.categories.filter((c) => c.is_active).toArray(), [], [])

  const rows = useLiveQuery(async () => {
    const [products, variants, prices, balances, lots] = await Promise.all([
      db.products.filter((p) => p.is_active).toArray(),
      db.product_variants.filter((v) => v.is_active).toArray(),
      db.product_prices.toArray(),
      db.stock_balances.toArray(),
      db.stock_lots.toArray(),
    ])

    const priceMap = new Map<string, number>()
    for (const p of prices) {
      if (p.price_type !== 'retail' && p.price_type !== 'wholesale') continue
      const key = `${p.variant_id}:${p.price_type}`
      if (!priceMap.has(key)) priceMap.set(key, p.new_price ?? 0)
    }

    const pMap = new Map(products.map((p) => [p.id, p]))
    const holder = location ? `loc:${location.id}` : null

    // cost of what is still on the shelf: remaining qty x landed (or plain) unit cost
    const costMap = new Map<string, { value: number; qty: number }>()
    for (const lot of lots) {
      if (holder && lot.holder_key !== holder) continue
      const left = lot.remaining_qty ?? 0
      if (left <= 0) continue
      const unit = lot.landed_unit_cost ?? lot.unit_cost ?? 0
      const cur = costMap.get(lot.variant_id) ?? { value: 0, qty: 0 }
      cur.value += left * unit
      cur.qty += left
      costMap.set(lot.variant_id, cur)
    }

    return variants
      .map((v): Row => {
        const product = pMap.get(v.product_id)
        const balance = holder ? balances.find((b) => b.variant_id === v.id && b.holder_key === holder) : undefined
        return {
          variantId: v.id,
          productId: v.product_id,
          name: product?.name ?? 'Product',
          size: v.size_display ?? '',
          sku: v.variant_sku,
          unit: v.default_sale_unit,
          retail: priceMap.get(`${v.id}:retail`) ?? v.retail_price ?? 0,
          wholesale: priceMap.get(`${v.id}:wholesale`) ?? v.wholesale_price ?? 0,
          cost: (() => {
            const c = costMap.get(v.id)
            // the lots on this shelf give the true paid price; if they are missing
            // (an older download, or the goods are elsewhere) fall back to the
            // reference cost rather than showing nothing
            if (c && c.qty > 0) return c.value / c.qty
            if (v.net_rate_reference) return v.net_rate_reference
            const lastNetRate = prices
              .filter((p) => p.variant_id === v.id && p.price_type === 'net_rate')
              .sort((a, b) => String(b.effective_from).localeCompare(String(a.effective_from)))[0]
            return lastNetRate?.new_price ?? 0
          })(),
          stock: balance?.sellable_qty ?? 0,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.size.localeCompare(b.size))
  }, [location?.id], [] as Row[])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows ?? []
    return (rows ?? []).filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.size.toLowerCase().includes(q) ||
        r.sku.toLowerCase().includes(q)
    )
  }, [rows, search])

  const summary = useMemo(() => {
    const all = rows ?? []
    const pieces = all.reduce((s, r) => s + r.stock, 0)
    const value = all.reduce((s, r) => s + r.stock * (r.retail || 0), 0)
    const costValue = all.reduce((s, r) => s + r.stock * (r.cost || 0), 0)
    const low = all.filter((r) => r.stock <= 0).length
    return { count: all.length, pieces, value, costValue, margin: value - costValue, low }
  }, [rows])

  /** add or remove pieces to fix a counting mistake */
  async function correctStock() {
    if (!openRow || !staff || !location) return
    const n = Number(correctQty)
    if (!Number.isFinite(n) || n <= 0) {
      toast('warning', 'Enter how many to add or remove.')
      return
    }
    if (!correctReason.trim()) {
      toast('warning', 'Say why — a correction without a reason is a mystery later.')
      return
    }
    setBusy(true)
    try {
      const res = await adjustStockByHand(
        {
          location_id: location.id,
          variant_id: openRow.variantId,
          delta_qty: correction === 'plus' ? n : -n,
          unit_cost: openRow.cost || null,
          reason: correctReason.trim(),
        },
        staff
      )
      toast('success', `Corrected. ${formatNum(res.newQty)} ${openRow.unit} now on the shelf.`)
      setOpenRow(null)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not correct the stock.')
    } finally {
      setBusy(false)
    }
  }

  /** fix a name, size or price after it was saved */
  async function saveEdit() {
    if (!openRow || !staff) return
    if (!editName.trim()) {
      toast('warning', 'The name cannot be empty.')
      return
    }
    setBusy(true)
    try {
      await updateProduct(
        {
          product_id: openRow.productId,
          name: editName.trim(),
          variants: [
            {
              id: openRow.variantId,
              size_input: editSize.trim() || undefined,
              retail_price: editRetail === '' ? null : Number(editRetail),
              net_rate_reference: editCost === '' ? null : Number(editCost),
            },
          ],
        },
        staff
      )
      toast('success', 'Saved. Past bills keep their own copy — only new bills use this.')
      setOpenRow(null)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not save the change.')
    } finally {
      setBusy(false)
    }
  }

  /**
   * Take a product off the shelf without erasing its history.
   *
   * A sold carpet's bill must keep naming it, so nothing is ever hard-deleted.
   * The product simply stops being offered: it leaves Stock, the bill screen
   * and every picker, and the change syncs like any other.
   */
  async function deactivateProduct() {
    if (!openRow || !staff) return
    setBusy(true)
    try {
      await updateProduct({ product_id: openRow.productId, is_active: false }, staff)
      toast('success', `${openRow.name} taken off the shelf. Past bills keep it.`)
      setOpenRow(null)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not remove it.')
    } finally {
      setBusy(false)
    }
  }

  async function addStock() {
    if (!openRow || !staff || !location) return
    const n = Number(qty)
    if (!Number.isFinite(n) || n <= 0) {
      toast('warning', 'Enter how many arrived.')
      return
    }
    setBusy(true)
    try {
      await postOpeningStock(
        {
          variant_id: openRow.variantId,
          location_id: location.id,
          qty: n,
          unit: openRow.unit,
          unit_cost: cost ? Number(cost) : null,
          notes: 'Stock added from the Stock screen',
        },
        staff
      )
      toast('success', `${formatNum(n)} ${openRow.unit} added to ${openRow.name}.`)
      setOpenRow(null)
      setQty('')
      setCost('')
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not add this stock.')
    } finally {
      setBusy(false)
    }
  }

  async function quickAddProduct() {
    if (!staff) return
    const category = categories.find((c) => /carpet/i.test(c.name)) ?? categories[0]
    if (!category) {
      toast('warning', 'No categories set up yet.')
      return
    }
    if (!newName.trim()) {
      toast('warning', 'Give the product a name.')
      return
    }
    setBusy(true)
    try {
      const created = await createProduct(
        {
          name: newName.trim(),
          category_id: category.id,
          track_rolls: false,
          variants: [
            {
              size_input: newSize.trim(),
              shape: 'rectangle',
              base_unit: 'piece',
              default_sale_unit: 'piece',
              retail_price: newRetail ? Number(newRetail) : null,
              wholesale_price: newWholesale ? Number(newWholesale) : null,
              // "₹88 a square foot" — the piece price is derived from the size
              retail_rate_per_sqft: newRateSqft ? Number(newRateSqft) : null,
              // the cost is kept on the product itself — both prices live on the
              // price list even before (or after) any stock passes through
              net_rate_reference: newCost ? Number(newCost) : null,
            },
          ],
        },
        staff
      )
      const variant = created.variants[0]
      if (variant && location && newQty && Number(newQty) > 0) {
        await postOpeningStock(
          {
            variant_id: variant.id,
            location_id: location.id,
            qty: Number(newQty),
            unit: 'piece',
            unit_cost: newCost ? Number(newCost) : null,
          },
          staff
        )
      }
      toast('success', `${created.product.name} added.`)
      setAddOpen(false)
      setNewName('')
      setNewSize('')
      setNewRetail('')
      setNewRateSqft('')
      setNewWholesale('')
      setNewQty('')
      setNewCost('')
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not add this product.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Stock</h1>
          <div className="text-[12px] text-muted">{location?.name ?? 'Main Shop'}</div>
        </div>
        <div className="flex gap-1.5">
          <button
            className="btn btn-secondary !min-h-0 !py-2 !px-3"
            onClick={() => setAddOpen(true)}
            aria-label="Add one product"
          >
            <Plus size={16} />
          </button>
          <button className="btn btn-primary !min-h-0 !py-2 !px-3 text-[13px]" onClick={() => navigate('/inventory/bulk')}>
            <Layers size={15} /> Add many
          </button>
        </div>
      </div>

      {/* summary strip */}
      <div className="grid grid-cols-3 gap-2 mb-3">
        <div className="card px-3 py-2.5">
          <div className="text-[10.5px] text-muted leading-none">Items</div>
          <div className="text-[16px] font-bold text-ink mono mt-1">{formatNum(summary.count)}</div>
        </div>
        <div className="card px-3 py-2.5">
          <div className="text-[10.5px] text-muted leading-none">In stock</div>
          <div className="text-[16px] font-bold text-ink mono mt-1">{formatNum(summary.pieces)}</div>
        </div>
        <div className="card px-3 py-2.5">
          <div className="text-[10.5px] text-muted leading-none">{isOwner ? 'Retail value' : 'On the shelf'}</div>
          <div className="text-[16px] font-bold text-accent mono mt-1">
            {isOwner ? rupee(summary.value) : formatNum(summary.count)}
          </div>
        </div>
      </div>

      {isOwner ? (
        <div className="card px-3 py-2.5 mb-3">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <div className="text-[10.5px] text-muted leading-none">Cost of stock</div>
              <div className="text-[15px] font-bold text-ink mono mt-1">{rupee(summary.costValue)}</div>
              <div className="text-[9.5px] text-muted mt-0.5">what you paid</div>
            </div>
            <div>
              <div className="text-[10.5px] text-muted leading-none">Retail value</div>
              <div className="text-[15px] font-bold text-accent mono mt-1">{rupee(summary.value)}</div>
              <div className="text-[9.5px] text-muted mt-0.5">what it sells for</div>
            </div>
            <div>
              <div className="text-[10.5px] text-muted leading-none">Profit in stock</div>
              <div className={clsx('text-[15px] font-bold mono mt-1', summary.margin >= 0 ? 'text-success' : 'text-danger')}>
                {rupee(summary.margin)}
              </div>
              <div className="text-[9.5px] text-muted mt-0.5">if all sold</div>
            </div>
          </div>
        </div>
      ) : null}

      <div className="flex gap-2 mb-3">
        <button
          className="btn btn-secondary !min-h-0 !py-2 !px-3 text-[12.5px] shrink-0"
          disabled={fetching}
          onClick={() => void getLatest()}
        >
          {fetching ? 'Fetching…' : 'Get latest'}
        </button>
        <div className="relative flex-1">
        <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          className="field field-icon"
          placeholder="Search by name, size or code"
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
      </div>

      {(rows ?? []).length === 0 ? (
        <div className="card p-10 text-center">
          <Package size={28} className="text-muted mx-auto mb-2.5" />
          <div className="text-[15px] font-semibold text-ink">No stock yet</div>
          <div className="text-[12.5px] text-muted mt-1 max-w-[300px] mx-auto">
            Add your whole range in one go — paste a list or type rows — and billing gets fast from then on.
          </div>
          <button className="btn btn-primary mt-4" onClick={() => navigate('/inventory/bulk')}>
            <Layers size={16} /> Add many products
          </button>
          <button className="btn btn-secondary mt-2" disabled={fetching} onClick={() => void getLatest()}>
            {fetching ? 'Fetching…' : 'Or pull the shop from the cloud'}
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="card p-8 text-center text-[13px] text-muted">Nothing matched “{search}”.</div>
      ) : (
        <div className="card overflow-hidden divide-y divide-line">
          {filtered.map((r) => (
            <button
              key={r.variantId}
              className="w-full text-left px-4 py-3 flex items-center gap-3 active:bg-panel-raised transition"
              onClick={() => {
                setOpenRow(r)
                setQty('')
                setCost('')
                setPanel('add')
                setCorrectQty('')
                setCorrectReason('')
                setEditName(r.name)
                // Prefill with plain dimensions, but keep the unit the shop
                // wrote. Dropping "in" made an inches doormat come back as a
                // feet carpet the moment anyone corrected its price.
                setEditSize(
                  r.size
                    .replace(/\s*(round|dia)\s*/gi, ' ')
                    .replace(/[×*]/g, 'x')
                    .replace(/\s+/g, ' ')
                    .trim()
                )
                setEditRetail(String(r.retail || ''))
                setEditCost(r.cost ? String(Math.round(r.cost * 100) / 100) : '')
              }}
            >
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-ink truncate leading-tight">
                  {r.name}
                  {r.size ? <span className="text-muted font-normal"> · {r.size}</span> : null}
                </div>
                <div className="text-[11.5px] mt-0.5 flex items-center gap-2 flex-wrap">
                  <span className="text-muted">Sells</span>
                  <span className="mono font-semibold text-accent">{rupee(r.retail)}</span>
                  {isOwner ? (
                    <>
                      <span className="text-muted/50">·</span>
                      <span className="text-muted">Cost</span>
                      <span className="mono text-ink">{r.cost > 0 ? rupee(r.cost) : '—'}</span>
                    </>
                  ) : null}
                </div>
                <div className="text-[10px] text-muted mt-0.5 mono">{r.sku}</div>
              </div>
              <div className="text-right shrink-0">
                <div
                  className={clsx(
                    'text-[14px] font-bold mono leading-tight',
                    r.stock <= 0 ? 'text-danger' : r.stock <= 3 ? 'text-warning' : 'text-ink'
                  )}
                >
                  {formatNum(r.stock)}
                </div>
                <div className="text-[10px] text-muted">{r.unit}</div>
              </div>
            </button>
          ))}
        </div>
      )}

      {/* ---- add stock to one item ---- */}
      {openRow ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setOpenRow(null)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line p-4 safe-bottom">
            <div className="flex items-start justify-between mb-3">
              <div className="min-w-0">
                <div className="text-[16px] font-bold text-ink truncate">
                  {openRow.name}
                  {openRow.size ? ` · ${openRow.size}` : ''}
                </div>
                <div className="text-[11.5px] text-muted">
                  {formatNum(openRow.stock)} {openRow.unit} on hand · retail {rupee(openRow.retail)}
                </div>
              </div>
              <button onClick={() => setOpenRow(null)} className="text-muted" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            {/* three jobs on one item */}
            <div className="grid grid-cols-3 gap-1.5 mb-3">
              {(
                [
                  ['add', 'More arrived'],
                  ['correct', 'Correct count'],
                  ['edit', 'Edit item'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setPanel(key)}
                  className={clsx(
                    'rounded-lg px-2 py-2 text-[11.5px] font-semibold border',
                    panel === key ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {panel === 'add' ? (
              <>
                <label className="label">How many arrived</label>
                <input
                  className="field text-[20px] font-bold text-center mb-3"
                  inputMode="decimal"
                  autoFocus
                  placeholder="0"
                  value={qty}
                  onChange={(e) => setQty(e.target.value.replace(/[^\d.]/g, ''))}
                />

                <label className="label">Cost per {openRow.unit} (optional)</label>
                <div className="relative mb-4">
                  <Calculator size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
                  <input
                    className="field field-icon"
                    inputMode="decimal"
                    placeholder="Leave blank if you do not track cost"
                    value={cost}
                    onChange={(e) => setCost(e.target.value.replace(/[^\d.]/g, ''))}
                  />
                </div>

                <button className="btn btn-primary w-full !min-h-[50px]" disabled={busy} onClick={() => void addStock()}>
                  {busy ? 'Saving…' : 'Add to stock'}
                </button>
              </>
            ) : null}

            {panel === 'correct' ? (
              <>
                <div className="text-[11.5px] text-muted mb-2">
                  Use this when the shelf does not match the app — pieces added by mistake, or more than you
                  entered. It is not a sale and not a purchase.
                </div>
                <div className="grid grid-cols-2 gap-1.5 mb-2">
                  <button
                    onClick={() => setCorrection('plus')}
                    className={clsx(
                      'rounded-lg px-2 py-2 text-[12px] font-semibold border',
                      correction === 'plus' ? 'bg-success/20 text-success border-success/50' : 'bg-panel border-line text-muted'
                    )}
                  >
                    Add pieces
                  </button>
                  <button
                    onClick={() => setCorrection('minus')}
                    className={clsx(
                      'rounded-lg px-2 py-2 text-[12px] font-semibold border',
                      correction === 'minus' ? 'bg-danger/20 text-danger border-danger/50' : 'bg-panel border-line text-muted'
                    )}
                  >
                    Remove pieces
                  </button>
                </div>
                <label className="label">How many</label>
                <input
                  className="field text-[20px] font-bold text-center mb-3"
                  inputMode="decimal"
                  placeholder="0"
                  value={correctQty}
                  onChange={(e) => setCorrectQty(e.target.value.replace(/[^\d.]/g, ''))}
                />
                <label className="label">Why</label>
                <input
                  className="field mb-4"
                  placeholder="For example: entered twice by mistake"
                  value={correctReason}
                  onChange={(e) => setCorrectReason(e.target.value)}
                />
                <button
                  className="btn btn-primary w-full !min-h-[50px]"
                  disabled={busy}
                  onClick={() => void correctStock()}
                >
                  {busy
                    ? 'Saving…'
                    : correction === 'plus'
                      ? 'Add these pieces to the shelf'
                      : 'Take these pieces off the shelf'}
                </button>
              </>
            ) : null}

            {panel === 'edit' ? (
              <>
                <div className="text-[11.5px] text-muted mb-2">
                  Fix a mistake in the name, size or price. Past bills keep their own copy — only new bills change.
                </div>
                <label className="label">Product name</label>
                <input className="field mb-2" value={editName} onChange={(e) => setEditName(e.target.value)} />
                <label className="label">Size</label>
                <input
                  className="field mb-2"
                  placeholder="For example 5x7"
                  value={editSize}
                  onChange={(e) => setEditSize(e.target.value)}
                />
                <div className="grid grid-cols-2 gap-2 mb-4">
                  <div>
                    <label className="label">Sells at</label>
                    <input
                      className="field"
                      inputMode="decimal"
                      value={editRetail}
                      onChange={(e) => setEditRetail(e.target.value.replace(/[^\d.]/g, ''))}
                    />
                  </div>
                  <div>
                    <label className="label">Cost</label>
                    <input
                      className="field"
                      inputMode="decimal"
                      value={editCost}
                      onChange={(e) => setEditCost(e.target.value.replace(/[^\d.]/g, ''))}
                    />
                  </div>
                </div>
                <button className="btn btn-primary w-full !min-h-[50px]" disabled={busy} onClick={() => void saveEdit()}>
                  {busy ? 'Saving…' : 'Save changes'}
                </button>
                <button
                  className="btn btn-secondary w-full mt-2 !text-danger !border-danger/40"
                  disabled={busy}
                  onClick={() => void deactivateProduct()}
                >
                  Remove from the shelf
                </button>
                <div className="text-[11px] text-muted mt-1.5 text-center">
                  It disappears from Stock and from new bills. Old bills still name it.
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ---- quick add one product ---- */}
      {addOpen ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setAddOpen(false)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line p-4 max-h-[88vh] overflow-y-auto safe-bottom">
            <div className="flex items-start justify-between mb-3">
              <div>
                <div className="text-[16px] font-bold text-ink">Add one product</div>
                <div className="text-[11.5px] text-muted">For a single item — use “Add many” for a delivery</div>
              </div>
              <button onClick={() => setAddOpen(false)} className="text-muted" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            <div className="space-y-2.5">
              <input
                className="field"
                placeholder="Product name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                autoFocus
              />
              <input
                className="field"
                placeholder="Size / design (optional)"
                value={newSize}
                onChange={(e) => setNewSize(e.target.value)}
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  className="field"
                  placeholder="Retail ₹ / piece"
                  inputMode="decimal"
                  value={newRetail}
                  onChange={(e) => setNewRetail(e.target.value.replace(/[^\d.]/g, ''))}
                />
                <input
                  className="field"
                  placeholder="Wholesale ₹"
                  inputMode="decimal"
                  value={newWholesale}
                  onChange={(e) => setNewWholesale(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
              <div>
                <input
                  className="field"
                  placeholder="Rate ₹ per sq ft (e.g. 88)"
                  inputMode="decimal"
                  value={newRateSqft}
                  onChange={(e) => setNewRateSqft(e.target.value.replace(/[^\d.]/g, ''))}
                />
                {(() => {
                  const rate = Number(newRateSqft)
                  if (!newRateSqft || !(rate > 0)) return null
                  const parsed = newSize.trim() ? parseSizeExpression(newSize.trim()) : null
                  if (!parsed?.valid || !parsed.areaSqft) {
                    return (
                      <div className="text-[10.5px] text-warning mt-1">
                        Enter the size like 3/5 or 3x5 to work out the whole price.
                      </div>
                    )
                  }
                  const whole = Math.round(rate * parsed.areaSqft * 100) / 100
                  return (
                    <div className="text-[10.5px] text-success mt-1">
                      {parsed.display} = {parsed.areaSqft} sq ft × ₹{rate} = ₹
                      {whole.toLocaleString('en-IN')} for the whole piece
                    </div>
                  )
                })()}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  className="field"
                  placeholder="Opening qty"
                  inputMode="decimal"
                  value={newQty}
                  onChange={(e) => setNewQty(e.target.value.replace(/[^\d.]/g, ''))}
                />
                <input
                  className="field"
                  placeholder="Cost ₹ each"
                  inputMode="decimal"
                  value={newCost}
                  onChange={(e) => setNewCost(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
            </div>

            {!categories.length ? (
              <div className="mt-3 flex items-start gap-2 text-[12px] text-warning">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" /> Add a category in Settings first.
              </div>
            ) : null}

            <button
              className="btn btn-primary w-full !min-h-[50px] mt-4"
              disabled={busy || !categories.length}
              onClick={() => void quickAddProduct()}
            >
              {busy ? 'Saving…' : 'Save product'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
