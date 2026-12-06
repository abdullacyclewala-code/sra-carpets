import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, SYSTEM_IDS } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Tabs, Modal, ErrorNote } from '../../components/ui'
import { formatNum, money } from '../../lib/sizeAndUnits'
import { createProduct, createCategory, changeVariantPrice } from '../../services/catalog'
import {
  postOpeningStock,
  dispatchTransfer,
  receiveTransfer,
  postStockCount,
  recordDamageOrLoss,
} from '../../services/stockOps'
import { stockReport } from '../../services/reports'
import type { ProductVariant, StockUnit } from '../../types/domain'
import { clsx } from 'clsx'

type Tab = 'products' | 'stock' | 'rolls' | 'transfers' | 'counts'

export function Inventory() {
  const [params, setParams] = useSearchParams()
  const tab = (params.get('tab') as Tab) ?? 'products'
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'

  return (
    <div>
      <PageHeader
        title="Inventory"
        subtitle="Products, sizes in feet, stock by location or pool, physical rolls and audited adjustments."
      />
      <Tabs<Tab>
        value={tab}
        onChange={(id) => setParams(id === 'products' ? {} : { tab: id })}
        tabs={[
          { id: 'products', label: 'Products & sizes' },
          { id: 'stock', label: 'Stock by location' },
          { id: 'rolls', label: 'Rolls & cuts' },
          { id: 'transfers', label: 'Transfers' },
          { id: 'counts', label: 'Counts & damage' },
        ]}
      />
      {tab === 'products' ? <ProductsTab isOwner={isOwner} /> : null}
      {tab === 'stock' ? <StockTab isOwner={isOwner} /> : null}
      {tab === 'rolls' ? <RollsTab /> : null}
      {tab === 'transfers' ? <TransfersTab /> : null}
      {tab === 'counts' ? <CountsTab isOwner={isOwner} /> : null}
    </div>
  )
}

function ProductsTab({ isOwner }: { isOwner: boolean }) {
  const toast = useAppStore((s) => s.toast)
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const [priceModal, setPriceModal] = useState<ProductVariant | null>(null)
  const [historyVariant, setHistoryVariant] = useState<ProductVariant | null>(null)

  const data = useLiveQuery(async () => {
    const products = await db.products.toArray()
    const variants = await db.product_variants.toArray()
    const categories = new Map((await db.categories.toArray()).map((c) => [c.id, c]))
    const balances = await db.stock_balances.toArray()
    const stockByVariant = new Map<string, number>()
    for (const b of balances) stockByVariant.set(b.variant_id, (stockByVariant.get(b.variant_id) ?? 0) + b.sellable_qty)
    return products
      .map((p) => ({
        product: p,
        category: categories.get(p.category_id)?.name ?? '',
        variants: variants
          .filter((v) => v.product_id === p.id)
          .map((v) => ({ variant: v, stock: stockByVariant.get(v.id) ?? 0 })),
      }))
      .sort((a, b) => a.product.name.localeCompare(b.product.name))
  }, [], [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return data
    return data.filter(
      (row) =>
        row.product.name.toLowerCase().includes(q) ||
        row.product.sku.toLowerCase().includes(q) ||
        row.variants.some((v) => v.variant.variant_sku.toLowerCase().includes(q) || (v.variant.size_display ?? '').toLowerCase().includes(q))
    )
  }, [data, search])

  return (
    <>
      <div className="flex flex-wrap gap-2 mb-3">
        <input className="field max-w-xs" placeholder="Search product, SKU or size" value={search} onChange={(e) => setSearch(e.target.value)} />
        {isOwner ? (
          <button className="btn btn-primary ml-auto" onClick={() => setOpen(true)}>
            + Add product
          </button>
        ) : null}
      </div>

      {filtered.length === 0 ? (
        <Card>
          <EmptyState
            title="No products yet"
            body="Add carpets, doormats and runners. Each size is its own variant with its own stock and prices. A product can be saved without a size, image or barcode."
            action={isOwner ? <button className="btn btn-primary" onClick={() => setOpen(true)}>Add your first product</button> : undefined}
          />
        </Card>
      ) : (
        <div className="space-y-3">
          {filtered.map((row) => (
            <Card key={row.product.id} padded={false}>
              <div className="px-4 py-2.5 border-b border-line flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-[13px] font-bold text-navy">{row.product.name}</h3>
                    <Badge tone="navy">{row.product.sku}</Badge>
                    <Badge tone="muted">{row.category}</Badge>
                    {row.product.track_rolls ? <Badge tone="accent">Roll tracked</Badge> : null}
                  </div>
                  <div className="text-[11.5px] text-muted">
                    {row.product.brand ? `${row.product.brand} · ` : ''}
                    {row.product.material ? `${row.product.material} · ` : ''}
                    {row.variants.length} size{row.variants.length === 1 ? '' : 's'}
                    {row.product.local_temp_sku ? ` · local ${row.product.local_temp_sku}` : ''}
                  </div>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="th">Size</th>
                      <th className="th">SKU</th>
                      <th className="th text-right">Area</th>
                      <th className="th">Stock unit</th>
                      <th className="th text-right">On hand</th>
                      {isOwner ? <th className="th text-right">Net rate (ref)</th> : null}
                      <th className="th text-right">Wholesale</th>
                      <th className="th text-right">Retail (suggested)</th>
                      <th className="th" />
                    </tr>
                  </thead>
                  <tbody>
                    {row.variants.map(({ variant, stock }) => (
                      <tr key={variant.id} className="row-hover">
                        <td className="td font-medium">{variant.size_display ?? <span className="text-muted">Size not set</span>}</td>
                        <td className="td text-muted mono text-[11.5px]">{variant.variant_sku}</td>
                        <td className="td text-right">{variant.area_sqft ? `${formatNum(variant.area_sqft)} sq ft` : '—'}</td>
                        <td className="td capitalize">{variant.base_unit === 'sqft' ? 'sq ft' : variant.base_unit}</td>
                        <td className="td text-right">
                          <span className={clsx(stock > 0 ? 'text-ink' : 'text-muted')}>{formatNum(stock, 3)}</span>
                          {variant.reorder_threshold > 0 && stock <= variant.reorder_threshold ? (
                            <div><Badge tone="warning">Low</Badge></div>
                          ) : null}
                        </td>
                        {isOwner ? <td className="td text-right"><Money value={variant.net_rate_reference} /></td> : null}
                        <td className="td text-right"><Money value={variant.wholesale_price} /></td>
                        <td className="td text-right"><Money value={variant.retail_price} /></td>
                        <td className="td text-right whitespace-nowrap">
                          {isOwner ? (
                            <>
                              <button className="btn-ghost btn !text-[11.5px]" onClick={() => setPriceModal(variant)}>Change price</button>
                              <button className="btn-ghost btn !text-[11.5px]" onClick={() => setHistoryVariant(variant)}>History</button>
                            </>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ))}
        </div>
      )}

      <AddProductModal open={open} onClose={() => setOpen(false)} />

      {priceModal ? (
        <PriceModal
          variant={priceModal}
          onClose={() => setPriceModal(null)}
          onSaved={() => {
            setPriceModal(null)
            toast('success', 'Price updated. Future bills use the new price; past bills are unchanged.')
          }}
        />
      ) : null}

      {historyVariant ? <PriceHistoryModal variant={historyVariant} onClose={() => setHistoryVariant(null)} /> : null}
    </>
  )
}

function AddProductModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const categories = useLiveQuery(() => db.categories.toArray(), [], [])
  const [name, setName] = useState('')
  const [categoryId, setCategoryId] = useState<string>(SYSTEM_IDS.CAT_DOORMAT)
  const [brand, setBrand] = useState('')
  const [material, setMaterial] = useState('')
  const [trackRolls, setTrackRolls] = useState(false)
  const [variants, setVariants] = useState<
    Array<{ size_input: string; shape: 'rectangle' | 'round' | 'custom'; base_unit: StockUnit; area: string; wholesale: string; retail: string; net: string; reorder: string }>
  >([{ size_input: '', shape: 'rectangle', base_unit: 'piece', area: '', wholesale: '', retail: '', net: '', reorder: '' }])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [newCategory, setNewCategory] = useState('')
  const [newPrefix, setNewPrefix] = useState('')

  function updateVariant(idx: number, patch: Partial<(typeof variants)[number]>) {
    setVariants((v) => v.map((x, i) => (i === idx ? { ...x, ...patch } : x)))
  }

  async function save() {
    setError(null)
    setBusy(true)
    try {
      const { product } = await createProduct(
        {
          name,
          category_id: categoryId,
          brand: brand || undefined,
          material: material || undefined,
          track_rolls: trackRolls,
          variants: variants.map((v) => ({
            size_input: v.size_input,
            shape: v.shape,
            base_unit: v.base_unit,
            default_sale_unit: v.base_unit,
            allowed_sale_units: v.base_unit === 'sqft' ? ['sqft', 'metre'] : [v.base_unit],
            manual_area_sqft: v.shape === 'custom' ? Number(v.area) || null : null,
            wholesale_price: v.wholesale ? Number(v.wholesale) : null,
            retail_price: v.retail ? Number(v.retail) : null,
            net_rate_reference: v.net ? Number(v.net) : null,
            reorder_threshold: v.reorder ? Number(v.reorder) : 0,
          })),
        },
        staff
      )
      toast('success', `Product saved with permanent SKU ${product.sku}.`)
      onClose()
      setName('')
      setVariants([{ size_input: '', shape: 'rectangle', base_unit: 'piece', area: '', wholesale: '', retail: '', net: '', reorder: '' }])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the product.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Add product" width={720}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">Product name</label>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Milano Doormat" />
          </div>
          <div>
            <label className="label">Category</label>
            <select className="field" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.sku_prefix})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Brand (optional)</label>
            <input className="field" value={brand} onChange={(e) => setBrand(e.target.value)} />
          </div>
          <div>
            <label className="label">Material (optional)</label>
            <input className="field" value={material} onChange={(e) => setMaterial(e.target.value)} />
          </div>
        </div>
        <label className="flex items-center gap-2 text-[12.5px]">
          <input type="checkbox" checked={trackRolls} onChange={(e) => setTrackRolls(e.target.checked)} />
          This product arrives as physical rolls (records roll ID, width, original & remaining length and every cut)
        </label>

        <div className="border-t border-line pt-2">
          <div className="label">Sizes — type 4*6, 4x6 or 4 × 6; saved as 4 × 6 ft with 24 sq ft</div>
          {variants.map((v, idx) => (
            <div key={idx} className="border border-line rounded-[3px] p-2.5 mb-2">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div>
                  <label className="label">Size (feet)</label>
                  <input className="field" value={v.size_input} onChange={(e) => updateVariant(idx, { size_input: e.target.value })} placeholder="4*6" />
                </div>
                <div>
                  <label className="label">Shape</label>
                  <select className="field" value={v.shape} onChange={(e) => updateVariant(idx, { shape: e.target.value as typeof v.shape })}>
                    <option value="rectangle">Rectangle</option>
                    <option value="round">Round (diameter)</option>
                    <option value="custom">Custom area</option>
                  </select>
                </div>
                {v.shape === 'custom' ? (
                  <div>
                    <label className="label">Area (sq ft)</label>
                    <input className="field" type="number" value={v.area} onChange={(e) => updateVariant(idx, { area: e.target.value })} />
                  </div>
                ) : null}
                <div>
                  <label className="label">Base stock unit</label>
                  <select className="field" value={v.base_unit} onChange={(e) => updateVariant(idx, { base_unit: e.target.value as StockUnit })}>
                    <option value="piece">Piece</option>
                    <option value="sqft">Square foot</option>
                    <option value="metre">Metre</option>
                  </select>
                </div>
                <div>
                  <label className="label">Reorder level</label>
                  <input className="field" type="number" value={v.reorder} onChange={(e) => updateVariant(idx, { reorder: e.target.value })} placeholder="0" />
                </div>
                <div>
                  <label className="label">Net rate (ref)</label>
                  <input className="field" type="number" value={v.net} onChange={(e) => updateVariant(idx, { net: e.target.value })} placeholder="optional" />
                </div>
                <div>
                  <label className="label">Wholesale price</label>
                  <input className="field" type="number" value={v.wholesale} onChange={(e) => updateVariant(idx, { wholesale: e.target.value })} placeholder="optional" />
                </div>
                <div>
                  <label className="label">Retail price (suggested)</label>
                  <input className="field" type="number" value={v.retail} onChange={(e) => updateVariant(idx, { retail: e.target.value })} placeholder="optional" />
                </div>
              </div>
              {variants.length > 1 ? (
                <button className="btn-ghost btn text-danger !text-[11.5px] mt-1" onClick={() => setVariants((all) => all.filter((_, i) => i !== idx))}>
                  Remove this size
                </button>
              ) : null}
            </div>
          ))}
          <button
            className="btn btn-secondary !py-1"
            onClick={() =>
              setVariants((v) => [...v, { size_input: '', shape: 'rectangle', base_unit: 'piece', area: '', wholesale: '', retail: '', net: '', reorder: '' }])
            }
          >
            + Add another size
          </button>
        </div>

        <details className="text-[12px] text-muted">
          <summary className="cursor-pointer font-semibold text-secondary">Add a new category (owner)</summary>
          <div className="flex gap-2 mt-2">
            <input className="field" placeholder="Category name" value={newCategory} onChange={(e) => setNewCategory(e.target.value)} />
            <input className="field max-w-[100px] uppercase" placeholder="PREFIX" value={newPrefix} onChange={(e) => setNewPrefix(e.target.value.toUpperCase())} />
            <button
              className="btn btn-secondary"
              onClick={() => {
                void (async () => {
                  try {
                    await createCategory({ name: newCategory, sku_prefix: newPrefix, default_base_unit: 'piece' }, staff)
                    setNewCategory('')
                    setNewPrefix('')
                    toast('success', 'Category added.')
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Could not add category.')
                  }
                })()
              }}
            >
              Add
            </button>
          </div>
        </details>

        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save product'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function PriceModal({ variant, onClose, onSaved }: { variant: ProductVariant; onClose: () => void; onSaved: () => void }) {
  const staff = useAppStore((s) => s.currentStaff)!
  const [type, setType] = useState<'wholesale' | 'retail' | 'net_rate'>('retail')
  const [value, setValue] = useState(
    String(type === 'retail' ? variant.retail_price ?? '' : type === 'wholesale' ? variant.wholesale_price ?? '' : variant.net_rate_reference ?? '')
  )
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <Modal open onClose={onClose} title="Change master price" width={440}>
      <div className="space-y-3">
        <div className="text-[12px] text-muted">
          {variant.variant_sku} · {variant.size_display ?? 'no size'}. Price history is effective-dated; past invoice prices never change.
        </div>
        <div>
          <label className="label">Price type</label>
          <select
            className="field"
            value={type}
            onChange={(e) => {
              const next = e.target.value as typeof type
              setType(next)
              setValue(String(next === 'retail' ? variant.retail_price ?? '' : next === 'wholesale' ? variant.wholesale_price ?? '' : variant.net_rate_reference ?? ''))
            }}
          >
            <option value="retail">Retail price (suggested)</option>
            <option value="wholesale">Wholesale price</option>
            <option value="net_rate">Net rate (reference cost)</option>
          </select>
        </div>
        <div>
          <label className="label">New price</label>
          <input className="field" type="number" min={0} step="any" value={value} onChange={(e) => setValue(e.target.value)} />
        </div>
        <div>
          <label className="label">Reason (recorded)</label>
          <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Supplier increase, seasonal offer…" />
        </div>
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void (async () => {
                setBusy(true)
                setError(null)
                try {
                  await changeVariantPrice({ variant_id: variant.id, price_type: type, new_price: value === '' ? null : Number(value), reason: reason || undefined }, staff)
                  onSaved()
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not change the price.')
                } finally {
                  setBusy(false)
                }
              })()
            }}
          >
            Save price
          </button>
        </div>
      </div>
    </Modal>
  )
}

function PriceHistoryModal({ variant, onClose }: { variant: ProductVariant; onClose: () => void }) {
  const history = useLiveQuery(() => db.product_prices.where('variant_id').equals(variant.id).toArray(), [variant.id], [])
  return (
    <Modal open onClose={onClose} title={`Price history · ${variant.variant_sku}`} width={620}>
      {history.length === 0 ? (
        <div className="text-[12.5px] text-muted py-4">No price records yet.</div>
      ) : (
        <table className="w-full text-[12.5px]">
          <thead>
            <tr>
              <th className="th">Type</th>
              <th className="th text-right">Old</th>
              <th className="th text-right">New</th>
              <th className="th">Effective from</th>
              <th className="th">Effective to</th>
              <th className="th">By</th>
            </tr>
          </thead>
          <tbody>
            {history
              .sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))
              .map((h) => (
                <tr key={h.id}>
                  <td className="td capitalize">{h.price_type.replace('_', ' ')}</td>
                  <td className="td text-right"><Money value={h.old_price} /></td>
                  <td className="td text-right"><Money value={h.new_price} /></td>
                  <td className="td">{h.effective_from.slice(0, 16).replace('T', ' ')}</td>
                  <td className="td">{h.effective_to ? h.effective_to.slice(0, 16).replace('T', ' ') : <Badge tone="success">Current</Badge>}</td>
                  <td className="td text-muted">{h.changed_by_name}</td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    </Modal>
  )
}

function StockTab({ isOwner }: { isOwner: boolean }) {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const location = useAppStore((s) => s.currentLocation)
  const [rows] = [useLiveQuery(() => stockReport(), [], [])]
  const [openStock, setOpenStock] = useState(false)
  const [openingLines, setOpeningLines] = useState<Array<{ variant_id: string; qty: string; unit: StockUnit; cost: string }>>([
    { variant_id: '', qty: '', unit: 'piece', cost: '' },
  ])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const variants = useLiveQuery(async () => {
    const vs = await db.product_variants.toArray()
    const ps = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return vs.map((v) => ({ ...v, product_name: ps.get(v.product_id)?.name ?? 'Product' }))
  }, [], [])

  const byLocation = useMemo(() => {
    const map = new Map<string, typeof rows>()
    for (const r of rows) {
      const list = map.get(r.holder_name) ?? []
      list.push(r)
      map.set(r.holder_name, list)
    }
    return Array.from(map.entries())
  }, [rows])

  async function saveOpening() {
    setError(null)
    setBusy(true)
    try {
      if (!location) throw new Error('Pick a counter first.')
      let saved = 0
      for (const line of openingLines) {
        if (!line.variant_id || !(Number(line.qty) > 0)) continue
        if (!location?.id) throw new Error('Choose a counter in the header before recording opening stock.')
        await postOpeningStock(
          {
            variant_id: line.variant_id,
            location_id: location.id,
            qty: Number(line.qty),
            unit: line.unit,
            unit_cost: line.cost === '' ? null : Number(line.cost),
          },
          staff
        )
        saved++
      }
      if (!saved) throw new Error('Enter at least one quantity.')
      toast('success', `Opening stock recorded for ${saved} line${saved === 1 ? '' : 's'}. Cost basis kept in FIFO lots.`)
      setOpenStock(false)
      setOpeningLines([{ variant_id: '', qty: '', unit: 'piece', cost: '' }])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record opening stock.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="text-[12.5px] text-muted">
          Balances are reconciled against the movement ledger. Shared-pool stock is counted once under the pool.
        </div>
        {isOwner ? (
          <button className="btn btn-primary ml-auto" onClick={() => setOpenStock(true)}>
            + Record opening stock
          </button>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <Card>
          <EmptyState title="No stock yet" body="Record opening stock at a location, or receive a purchase." />
        </Card>
      ) : (
        <div className="space-y-3">
          {byLocation.map(([holder, list]) => (
            <Card key={holder} padded={false}>
              <div className="px-4 py-2 border-b border-line text-[12.5px] font-bold text-navy">{holder}</div>
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="th">Product</th>
                      <th className="th">Size</th>
                      <th className="th text-right">Sellable</th>
                      <th className="th text-right">Damaged</th>
                      <th className="th text-right">In transit</th>
                      <th className="th">Unit</th>
                      {isOwner ? <th className="th text-right">Avg lot cost</th> : null}
                      {isOwner ? <th className="th text-right">Value</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((r) => (
                      <tr key={r.variant_id + r.holder_name}>
                        <td className="td">
                          <div className="font-medium">{r.product_name}</div>
                          <div className="text-[11px] text-muted mono">{r.sku}</div>
                        </td>
                        <td className="td">{r.size ?? '—'}</td>
                        <td className="td text-right">{formatNum(r.sellable, 3)}</td>
                        <td className="td text-right">{formatNum(r.damaged, 3)}</td>
                        <td className="td text-right">{formatNum(r.in_transit, 3)}</td>
                        <td className="td">{r.base_unit === 'sqft' ? 'sq ft' : r.base_unit}</td>
                        {isOwner ? <td className="td text-right">{r.unit_cost === null ? <Badge tone="warning">Provisional</Badge> : <Money value={r.unit_cost} />}</td> : null}
                        {isOwner ? <td className="td text-right">{r.value === null ? '—' : <Money value={r.value} />}</td> : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal open={openStock} onClose={() => setOpenStock(false)} title={`Record opening stock · ${location?.name ?? ''}`} width={720}>
        <div className="space-y-3">
          <div className="rounded-[3px] border border-line bg-panel px-3 py-2 text-[12px]">
            <div className="font-semibold text-ink">
              Posting into: {location ? location.name : <span className="text-danger">no counter selected</span>}
            </div>
            <div className="text-[11px] text-muted mt-0.5">
              Opening stock belongs to the counter chosen in the header. Switch counter first if you meant a different one.
              Cost basis is optional — leave it blank and the cost is flagged provisional, never treated as zero.
            </div>
          </div>
          {openingLines.map((line, idx) => {
            const v = variants.find((x) => x.id === line.variant_id)
            return (
              <div key={idx} className="grid grid-cols-12 gap-2 items-end">
                <div className="col-span-5">
                  <label className="label">Product / size</label>
                  <select
                    className="field"
                    value={line.variant_id}
                    onChange={(e) => {
                      const chosen = variants.find((x) => x.id === e.target.value)
                      setOpeningLines((rows) =>
                        rows.map((r, i) => (i === idx ? { ...r, variant_id: e.target.value, unit: chosen?.base_unit ?? 'piece' } : r))
                      )
                    }}
                  >
                    <option value="">Choose…</option>
                    {variants.map((v2) => (
                      <option key={v2.id} value={v2.id}>
                        {v2.product_name} · {v2.size_display ?? 'no size'} · {v2.variant_sku}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="label">Quantity</label>
                  <input className="field" type="number" min={0} step="any" value={line.qty} onChange={(e) => setOpeningLines((rows) => rows.map((r, i) => (i === idx ? { ...r, qty: e.target.value } : r)))} />
                </div>
                <div className="col-span-2">
                  <label className="label">Unit</label>
                  <input className="field !bg-panel" value={v?.base_unit === 'sqft' ? 'sq ft' : v?.base_unit ?? '—'} readOnly />
                </div>
                <div className="col-span-3">
                  <label className="label">Cost per unit (optional)</label>
                  <input className="field" type="number" min={0} step="any" value={line.cost} onChange={(e) => setOpeningLines((rows) => rows.map((r, i) => (i === idx ? { ...r, cost: e.target.value } : r)))} placeholder="blank = provisional" />
                </div>
              </div>
            )
          })}
          <button className="btn btn-secondary !py-1" onClick={() => setOpeningLines((r) => [...r, { variant_id: '', qty: '', unit: 'piece', cost: '' }])}>
            + Add line
          </button>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setOpenStock(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy || !location?.id} onClick={() => void saveOpening()}>
              {busy ? 'Saving…' : location?.id ? 'Post opening stock' : 'Choose a counter first'}
            </button>
          </div>
        </div>
      </Modal>
    </>
  )
}

function RollsTab() {
  const rolls = useLiveQuery(async () => {
    const rows = await db.rolls.toArray()
    const variants = new Map((await db.product_variants.toArray()).map((v) => [v.id, v]))
    const products = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return rows
      .filter((r) => r.status !== 'exhausted')
      .map((r) => {
        const v = variants.get(r.variant_id)
        return { roll: r, sku: v?.variant_sku ?? '', name: v ? products.get(v.product_id)?.name ?? 'Product' : '', size: v?.size_display ?? '' }
      })
  }, [], [])
  const [selected, setSelected] = useState<string | null>(null)
  const cuts = useLiveQuery(
    async () => (selected ? db.roll_cuts.where('roll_id').equals(selected).toArray() : []),
    [selected],
    []
  )

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <Card padded={false} className="xl:col-span-2">
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-navy">Physical rolls</div>
        {rolls.length === 0 ? (
          <EmptyState title="No rolls in stock" body="Roll-tracked products get a roll ID, width and original length when received." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Roll</th>
                  <th className="th">Product</th>
                  <th className="th text-right">Width</th>
                  <th className="th text-right">Original</th>
                  <th className="th text-right">Remaining</th>
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody>
                {rolls.map(({ roll, name, size }) => (
                  <tr key={roll.id} className={clsx('row-hover cursor-pointer', selected === roll.id && 'bg-panel')} onClick={() => setSelected(roll.id)}>
                    <td className="td font-semibold">{roll.roll_code}</td>
                    <td className="td">
                      {name} <span className="text-muted">· {size}</span>
                    </td>
                    <td className="td text-right">{formatNum(roll.width_ft)} ft</td>
                    <td className="td text-right">{formatNum(roll.original_length_ft)} ft</td>
                    <td className="td text-right">{formatNum(roll.remaining_length_ft)} ft</td>
                    <td className="td">
                      <Badge tone={roll.status === 'available' ? 'success' : roll.status === 'partial' ? 'accent' : 'muted'}>{roll.status}</Badge>
                      {roll.is_provisional_cost ? <Badge tone="warning">Provisional cost</Badge> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card padded={false}>
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-navy">Cut audit</div>
        {!selected ? (
          <div className="px-4 py-6 text-[12.5px] text-muted text-center">Select a roll to see every cut.</div>
        ) : cuts.length === 0 ? (
          <div className="px-4 py-6 text-[12.5px] text-muted text-center">No cuts recorded on this roll yet.</div>
        ) : (
          <div className="divide-y divide-[#eceff2]">
            {cuts.map((c) => (
              <div key={c.id} className="px-4 py-2 text-[12px]">
                <div className="flex justify-between">
                  <span className="font-semibold">{formatNum(c.cut_length_ft)} ft × {formatNum(c.cut_width_ft)} ft</span>
                  <span>{formatNum(c.area_sqft)} sq ft</span>
                </div>
                <div className="text-[11px] text-muted">
                  {c.cut_at.slice(0, 16).replace('T', ' ')} · before {formatNum(c.length_before_ft)} ft → after {formatNum(c.length_after_ft)} ft
                  {c.is_reversed ? ' · reversed' : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}

function TransfersTab() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const locations = useLiveQuery(() => db.locations.toArray(), [], [])
  const variants = useLiveQuery(async () => {
    const vs = await db.product_variants.toArray()
    const ps = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return vs.map((v) => ({ ...v, product_name: ps.get(v.product_id)?.name ?? 'Product' }))
  }, [], [])
  const transfers = useLiveQuery(async () => {
    const rows = await db.stock_transfers.orderBy('created_at').reverse().toArray()
    const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    const items = await db.stock_transfer_items.toArray()
    return rows.map((t) => ({
      ...t,
      from: locs.get(t.from_location_id) ?? '—',
      to: locs.get(t.to_location_id) ?? '—',
      items: items.filter((i) => i.transfer_id === t.id),
    }))
  }, [], [])

  const [fromId, setFromId] = useState('')
  const [toId, setToId] = useState('')
  const [lines, setLines] = useState<Array<{ variant_id: string; qty: string }>>([{ variant_id: '', qty: '' }])
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState<string | null>(null)
  const [received, setReceived] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  async function dispatch() {
    setError(null)
    setBusy(true)
    try {
      if (!fromId || !toId) throw new Error('Choose both the sending and receiving location.')
      const items = lines.filter((l) => l.variant_id && Number(l.qty) > 0)
      if (!items.length) throw new Error('Add at least one item.')
      await dispatchTransfer(
        {
          from_location_id: fromId,
          to_location_id: toId,
          items: items.map((l) => {
            const v = variants.find((x) => x.id === l.variant_id)!
            return { variant_id: l.variant_id, qty: Number(l.qty), unit: v.base_unit }
          }),
          reason: reason || undefined,
        },
        staff
      )
      toast('success', 'Transfer dispatched. Stock is deducted at the source and held in transit until received.')
      setLines([{ variant_id: '', qty: '' }])
      setReason('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not dispatch the transfer.')
    } finally {
      setBusy(false)
    }
  }

  async function receive(transferId: string, allLines: Array<{ id: string; sent_qty: number }>) {
    setBusy(true)
    try {
      await receiveTransfer(
        {
          transfer_id: transferId,
          lines: allLines.map((l) => ({
            transfer_item_id: l.id,
            received_qty: received[l.id] !== undefined ? Number(received[l.id]) : l.sent_qty,
          })),
        },
        staff
      )
      toast('success', 'Transfer received. Any shortfall is flagged for review, never silently lost.')
      setPicking(null)
      setReceived({})
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not receive the transfer.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <Card>
        <h2 className="text-[13px] font-bold text-navy mb-2">New transfer</h2>
        <div className="space-y-2">
          <div>
            <label className="label">From</label>
            <select className="field" value={fromId} onChange={(e) => setFromId(e.target.value)}>
              <option value="">Choose…</option>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">To</label>
            <select className="field" value={toId} onChange={(e) => setToId(e.target.value)}>
              <option value="">Choose…</option>
              {locations.filter((l) => l.id !== fromId).map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </div>
          {lines.map((line, idx) => (
            <div key={idx} className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="label">Item</label>
                <select className="field" value={line.variant_id} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, variant_id: e.target.value } : x)))}>
                  <option value="">Choose…</option>
                  {variants.map((v) => (
                    <option key={v.id} value={v.id}>{v.product_name} · {v.size_display ?? 'no size'}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label">Qty</label>
                <input className="field" type="number" min={0} step="any" value={line.qty} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))} />
              </div>
            </div>
          ))}
          <button className="btn btn-secondary !py-1" onClick={() => setLines((r) => [...r, { variant_id: '', qty: '' }])}>+ Add item</button>
          <div>
            <label className="label">Reason (optional)</label>
            <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <ErrorNote message={error} />
          <button className="btn btn-primary w-full" disabled={busy} onClick={() => void dispatch()}>
            Dispatch transfer
          </button>
          <p className="text-[11px] text-muted">
            Dispatch deducts the source and adds to in-transit. Receipt adds to the destination. Stock is never counted twice.
          </p>
        </div>
      </Card>

      <Card padded={false} className="xl:col-span-2">
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-navy">Transfers</div>
        {transfers.length === 0 ? (
          <EmptyState title="No transfers yet" body="Move stock between the main shop and counters with a full dispatch → in transit → received trail." />
        ) : (
          <div className="divide-y divide-[#eceff2]">
            {transfers.map((t) => (
              <div key={t.id} className="px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-semibold text-ink">
                      {t.transfer_number} · {t.from} → {t.to}
                    </div>
                    <div className="text-[11.5px] text-muted">
                      {t.dispatched_at?.slice(0, 16).replace('T', ' ')} · {t.items.length} line{t.items.length === 1 ? '' : 's'}
                      {t.reason ? ` · ${t.reason}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge tone={t.status === 'received' ? 'success' : t.status === 'discrepancy_review' ? 'danger' : t.status === 'in_transit' ? 'warning' : 'muted'}>
                      {t.status.replace('_', ' ')}
                    </Badge>
                    {t.status === 'in_transit' || t.status === 'discrepancy_review' ? (
                      <button className="btn btn-secondary !py-1" onClick={() => setPicking(picking === t.id ? null : t.id)}>
                        Receive
                      </button>
                    ) : null}
                  </div>
                </div>
                {picking === t.id ? (
                  <div className="mt-2 border border-line rounded-[3px] p-2.5">
                    {t.items.map((i) => {
                      const v = variants.find((x) => x.id === i.variant_id)
                      return (
                        <div key={i.id} className="grid grid-cols-3 gap-2 items-center mb-1.5 text-[12px]">
                          <div className="col-span-2">
                            {v?.product_name ?? 'Item'} · {v?.size_display ?? ''}
                            <span className="text-muted"> (sent {formatNum(i.sent_qty, 3)})</span>
                          </div>
                          <input
                            className="field !py-1"
                            type="number"
                            min={0}
                            step="any"
                            placeholder={String(i.sent_qty)}
                            value={received[i.id] ?? ''}
                            onChange={(e) => setReceived((r) => ({ ...r, [i.id]: e.target.value }))}
                          />
                        </div>
                      )
                    })}
                    <div className="flex justify-end gap-2 mt-2">
                      <button className="btn btn-secondary !py-1" onClick={() => setPicking(null)}>Cancel</button>
                      <button className="btn btn-success !py-1" disabled={busy} onClick={() => void receive(t.id, t.items.map((i) => ({ id: i.id, sent_qty: i.sent_qty })))}>
                        Confirm receipt
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}

function CountsTab({ isOwner }: { isOwner: boolean }) {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const location = useAppStore((s) => s.currentLocation)
  const variants = useLiveQuery(async () => {
    const vs = await db.product_variants.toArray()
    const ps = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return vs.map((v) => ({ ...v, product_name: ps.get(v.product_id)?.name ?? 'Product' }))
  }, [], [])
  const adjustments = useLiveQuery(async () => {
    const rows = await db.stock_adjustments.orderBy('created_at').reverse().limit(40).toArray()
    const vs = new Map((await db.product_variants.toArray()).map((v) => [v.id, v]))
    const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((r) => ({
      ...r,
      sku: vs.get(r.variant_id)?.variant_sku ?? '',
      size: vs.get(r.variant_id)?.size_display ?? '',
      location: locs.get(r.location_id) ?? '',
    }))
  }, [], [])

  const [lines, setLines] = useState<Array<{ variant_id: string; physical: string; reason: string }>>([{ variant_id: '', physical: '', reason: '' }])
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [damageOpen, setDamageOpen] = useState(false)
  const [damage, setDamage] = useState<{ variant_id: string; qty: string; reason: string }>({ variant_id: '', qty: '', reason: '' })

  async function postCount() {
    setError(null)
    setBusy(true)
    try {
      if (!location) throw new Error('Pick a counter first.')
      const usable = lines.filter((l) => l.variant_id && l.physical !== '')
      if (!usable.length) throw new Error('Enter at least one counted quantity.')
      const result = await postStockCount(
        {
          location_id: location.id,
          lines: usable.map((l) => {
            const v = variants.find((x) => x.id === l.variant_id)!
            return { variant_id: l.variant_id, physical_qty: Number(l.physical), unit: v.base_unit, reason: l.reason || undefined }
          }),
          notes,
        },
        staff
      )
      toast(
        result.adjustments.length
          ? 'success'
          : 'info',
        result.adjustments.length
          ? `Count posted. ${result.adjustments.length} variance line${result.adjustments.length === 1 ? '' : 's'} recorded as adjustments.`
          : 'Count posted. Book and physical matched exactly.'
      )
      setLines([{ variant_id: '', physical: '', reason: '' }])
      setNotes('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post the count.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <Card className="xl:col-span-1">
        <h2 className="text-[13px] font-bold text-navy mb-2">Physical stock count · {location?.name}</h2>
        {!isOwner ? (
          <div className="text-[12.5px] text-muted">Stock counts and adjustments are owner-only.</div>
        ) : (
          <div className="space-y-2">
            {lines.map((line, idx) => (
              <div key={idx} className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label className="label">Item</label>
                  <select className="field" value={line.variant_id} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, variant_id: e.target.value } : x)))}>
                    <option value="">Choose…</option>
                    {variants.map((v) => (
                      <option key={v.id} value={v.id}>{v.product_name} · {v.size_display ?? 'no size'}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label">Counted</label>
                  <input className="field" type="number" min={0} step="any" value={line.physical} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, physical: e.target.value } : x)))} />
                </div>
              </div>
            ))}
            <button className="btn btn-secondary !py-1" onClick={() => setLines((r) => [...r, { variant_id: '', physical: '', reason: '' }])}>+ Add line</button>
            <div>
              <label className="label">Notes</label>
              <input className="field" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
            <ErrorNote message={error} />
            <button className="btn btn-primary w-full" disabled={busy} onClick={() => void postCount()}>
              Post count
            </button>
            <button className="btn btn-secondary w-full" onClick={() => setDamageOpen(true)}>
              Record damage / loss
            </button>
            <p className="text-[11px] text-muted">
              Differences are written as adjustment records — movement history is never overwritten or erased.
            </p>
          </div>
        )}
      </Card>

      <Card padded={false} className="xl:col-span-2">
        <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-navy">Recent adjustments</div>
        {adjustments.length === 0 ? (
          <EmptyState title="No adjustments yet" body="Count variances, damage and losses appear here with date, reason and owner audit." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Date</th>
                  <th className="th">Item</th>
                  <th className="th">Location</th>
                  <th className="th">Type</th>
                  <th className="th text-right">Book</th>
                  <th className="th text-right">Physical</th>
                  <th className="th text-right">Variance</th>
                  <th className="th">Reason</th>
                </tr>
              </thead>
              <tbody>
                {adjustments.map((a) => (
                  <tr key={a.id}>
                    <td className="td">{a.created_at.slice(0, 10)}</td>
                    <td className="td">
                      <div className="mono text-[11.5px]">{a.sku}</div>
                      <div className="text-[11px] text-muted">{a.size}</div>
                    </td>
                    <td className="td">{a.location}</td>
                    <td className="td capitalize">{a.adjustment_type.replace('_', ' ')}</td>
                    <td className="td text-right">{formatNum(a.book_qty, 3)}</td>
                    <td className="td text-right">{formatNum(a.physical_qty, 3)}</td>
                    <td className="td text-right">
                      <span className={a.variance_qty < 0 ? 'text-danger' : 'text-success'}>{formatNum(a.variance_qty, 3)}</span>
                    </td>
                    <td className="td text-muted max-w-[220px]">{a.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={damageOpen} onClose={() => setDamageOpen(false)} title="Record damage or loss" width={440}>
        <div className="space-y-2">
          <div>
            <label className="label">Item</label>
            <select className="field" value={damage.variant_id} onChange={(e) => setDamage((d) => ({ ...d, variant_id: e.target.value }))}>
              <option value="">Choose…</option>
              {variants.map((v) => (
                <option key={v.id} value={v.id}>{v.product_name} · {v.size_display ?? 'no size'}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Quantity</label>
            <input className="field" type="number" min={0} step="any" value={damage.qty} onChange={(e) => setDamage((d) => ({ ...d, qty: e.target.value }))} />
          </div>
          <div>
            <label className="label">Reason (required)</label>
            <input className="field" value={damage.reason} onChange={(e) => setDamage((d) => ({ ...d, reason: e.target.value }))} placeholder="Water damage, torn in transit…" />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button className="btn btn-secondary" onClick={() => setDamageOpen(false)}>Cancel</button>
            <button
              className="btn btn-danger"
              onClick={() => {
                void (async () => {
                  try {
                    if (!location) throw new Error('Pick a counter.')
                    const v = variants.find((x) => x.id === damage.variant_id)
                    if (!v) throw new Error('Choose an item.')
                    await recordDamageOrLoss(
                      { location_id: location.id, variant_id: damage.variant_id, qty: Number(damage.qty), unit: v.base_unit, reason: damage.reason },
                      staff
                    )
                    toast('success', 'Damage recorded. Quantity moved to damaged stock with a reason.')
                    setDamageOpen(false)
                    setDamage({ variant_id: '', qty: '', reason: '' })
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Could not record damage.')
                  }
                })()
              }}
            >
              Record
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

export { money }
export type { ProductVariant }
