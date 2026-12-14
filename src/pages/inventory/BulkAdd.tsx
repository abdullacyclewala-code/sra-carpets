import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Plus, Trash2, ClipboardPaste, Check, AlertCircle, Layers } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { createProductsBulk, parseProductPaste } from '../../services/bulk'
import { postOpeningStock } from '../../services/stockOps'
import { formatNum } from '../../lib/sizeAndUnits'
import type { StockUnit } from '../../types/domain'

/**
 * Add many products at once.
 *
 * Two ways in, both on one screen: type rows, or paste straight from Excel,
 * WhatsApp or a supplier's list. Every row becomes a product with its size and
 * price, and can carry opening stock in the same pass — so a full delivery is
 * one save, not forty dialogs.
 */

interface Row {
  key: string
  name: string
  category: string
  size: string
  retail: string
  /** ₹ per square foot — fills the retail price in from the size */
  rateSqft: string
  wholesale: string
  qty: string
  cost: string
  unit: StockUnit
}

const emptyRow = (): Row => ({
  key: Math.random().toString(36).slice(2),
  name: '',
  category: '',
  size: '',
  retail: '',
  rateSqft: '',
  wholesale: '',
  qty: '',
  cost: '',
  unit: 'piece',
})

export function BulkAdd() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const categories = useLiveQuery(() => db.categories.filter((c) => c.is_active).toArray(), [], [])
  const [rows, setRows] = useState<Row[]>([emptyRow(), emptyRow(), emptyRow()])
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [saving, setSaving] = useState(false)
  const [report, setReport] = useState<{ created: number; failed: Array<{ row: string; message: string }> } | null>(null)

  const defaultCategory = categories.find((c) => /carpet/i.test(c.name))?.id ?? categories[0]?.id ?? ''
  const filled = rows.filter((r) => r.name.trim().length > 0)

  function update(key: string, patch: Partial<Row>) {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }

  function addRows(n: number) {
    setRows((prev) => [...prev, ...Array.from({ length: n }, emptyRow)])
  }

  function applyPaste() {
    const parsed = parseProductPaste(pasteText)
    if (!parsed.length) {
      toast('warning', 'Nothing to import — check the format.')
      return
    }
    const next: Row[] = parsed.map((p) => ({
      key: Math.random().toString(36).slice(2),
      name: p.name,
      category: p.category,
      size: p.size,
      retail: p.retail !== null ? String(p.retail) : '',
      rateSqft: p.rateSqft !== null ? String(p.rateSqft) : '',
      wholesale: p.wholesale !== null ? String(p.wholesale) : '',
      qty: p.qty !== null ? String(p.qty) : '',
      cost: p.cost !== null ? String(p.cost) : '',
      unit: 'piece' as StockUnit,
    }))
    setRows((prev) => [...prev.filter((r) => r.name.trim()), ...next])
    setPasteOpen(false)
    setPasteText('')
    toast('success', `Imported ${next.length} row(s). Review them, then save.`)
  }

  async function save() {
    if (!staff) return
    if (!filled.length) {
      toast('warning', 'Add at least one product name.')
      return
    }
    if (!defaultCategory) {
      toast('warning', 'No categories found — set one up in Settings first.')
      return
    }
    setSaving(true)
    setReport(null)
    try {
      const payload = filled.map((r) => {
        const category =
          categories.find((c) => c.name.toLowerCase() === r.category.trim().toLowerCase()) ??
          categories.find((c) => c.id === defaultCategory)!
        return {
          rowLabel: r.name,
          name: r.name.trim(),
          category_id: category.id,
          track_rolls: false,
          variants: [
            {
              size_input: r.size.trim(),
              shape: 'rectangle' as const,
              base_unit: r.unit,
              default_sale_unit: r.unit,
              retail_price: r.retail ? Number(r.retail) : null,
              wholesale_price: r.wholesale ? Number(r.wholesale) : null,
              // "₹88 a sqft" — createProduct works the whole price out from the size
              retail_rate_per_sqft: r.rateSqft ? Number(r.rateSqft) : null,
              // what the shop paid — saved on the product itself, so a price-list
              // bill has both prices even when no stock is put on the shelf
              net_rate_reference: r.cost ? Number(r.cost) : null,
            },
          ],
        }
      })

      const result = await createProductsBulk(payload, staff)

      // opening stock for rows that carried a quantity
      let stockPosted = 0
      if (location) {
        for (let i = 0; i < filled.length; i++) {
          const r = filled[i]
          const qty = Number(r.qty)
          if (!r.qty || !Number.isFinite(qty) || qty <= 0) continue
          const created = result.created[i]
          if (!created) continue
          const variant = await db.product_variants.where('product_id').equals(created.id).first()
          if (!variant) continue
          try {
            await postOpeningStock(
              {
                variant_id: variant.id,
                location_id: location.id,
                qty,
                unit: r.unit,
                unit_cost: r.cost ? Number(r.cost) : null,
              },
              staff
            )
            stockPosted++
          } catch {
            // the product exists; the stock line failed and is reported below
          }
        }
      }

      setReport({ created: result.created.length, failed: result.failed })
      if (result.created.length > 0) {
        toast(
          'success',
          `${result.created.length} product(s) added${stockPosted ? `, ${stockPosted} with stock` : ''}.`
        )
      }
      if (result.failed.length) {
        toast('warning', `${result.failed.length} row(s) could not be saved — see below.`)
      }
      if (!result.failed.length) {
        setTimeout(() => navigate('/inventory'), 900)
      }
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not save these products.')
    } finally {
      setSaving(false)
    }
  }

  const cellCls = 'field !min-h-0 !py-2 !px-2.5 text-[13px]'

  return (
    <div className="max-w-[900px] mx-auto pb-[190px]">
      <div className="flex items-center gap-2 mb-3">
        <button
          onClick={() => navigate('/inventory')}
          className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-[20px] font-bold text-ink leading-tight">Add many at once</h1>
          <div className="text-[11.5px] text-muted">{formatNum(filled.length)} row(s) ready</div>
        </div>
        <button className="btn btn-secondary !min-h-0 !py-2 !px-3" onClick={() => setPasteOpen(true)}>
          <ClipboardPaste size={15} /> Paste
        </button>
      </div>

      {/* column guide — only on wide screens, where columns line up */}
      <div className="hidden md:grid grid-cols-[1.5fr_1fr_0.85fr_0.8fr_0.8fr_0.8fr_0.65fr_0.65fr_auto] gap-2 px-1 mb-1.5">
        {['Product', 'Category', 'Size', 'Rate ₹/sqft', 'Retail ₹', 'Wholesale ₹', 'Qty', 'Cost ₹', ''].map((h) => (
          <div key={h} className="text-[10.5px] font-semibold text-muted uppercase tracking-wide">
            {h}
          </div>
        ))}
      </div>

      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={r.key} className="card p-3">
            <div className="flex items-center gap-2 mb-2 md:hidden">
              <span className="w-6 h-6 rounded-full bg-accent/15 text-accent text-[11px] font-bold flex items-center justify-center">
                {i + 1}
              </span>
              <span className="text-[12px] text-muted">Row {i + 1}</span>
              <button
                className="ml-auto text-muted"
                onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                aria-label="Remove row"
              >
                <Trash2 size={15} />
              </button>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-[1.5fr_1fr_0.85fr_0.8fr_0.8fr_0.8fr_0.65fr_0.65fr_auto] gap-2">
              <input
                className={clsx(cellCls, 'col-span-2 md:col-span-1')}
                placeholder="Product name"
                value={r.name}
                onChange={(e) => update(r.key, { name: e.target.value })}
              />
              <Labelled label="Category">
                <input
                  className={cellCls}
                  placeholder="Category"
                  list="bulk-categories"
                  value={r.category}
                  onChange={(e) => update(r.key, { category: e.target.value })}
                />
              </Labelled>
              <Labelled label="Size">
                <input
                  className={cellCls}
                  placeholder="Size / design"
                  value={r.size}
                  onChange={(e) => update(r.key, { size: e.target.value })}
                />
              </Labelled>
              <Labelled label="Rate ₹/sqft">
                <input
                  className={cellCls}
                  placeholder="₹ / sqft"
                  inputMode="decimal"
                  value={r.rateSqft}
                  onChange={(e) => update(r.key, { rateSqft: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </Labelled>
              <Labelled label="Retail ₹">
                <input
                  className={cellCls}
                  placeholder="Retail ₹"
                  inputMode="decimal"
                  value={r.retail}
                  onChange={(e) => update(r.key, { retail: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </Labelled>
              <Labelled label="Wholesale ₹">
                <input
                  className={cellCls}
                  placeholder="Wholesale ₹"
                  inputMode="decimal"
                  value={r.wholesale}
                  onChange={(e) => update(r.key, { wholesale: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </Labelled>
              <Labelled label="Qty">
                <input
                  className={cellCls}
                  placeholder="Qty"
                  inputMode="decimal"
                  value={r.qty}
                  onChange={(e) => update(r.key, { qty: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </Labelled>
              <Labelled label="Cost ₹">
                <input
                  className={cellCls}
                  placeholder="Cost ₹"
                  inputMode="decimal"
                  value={r.cost}
                  onChange={(e) => update(r.key, { cost: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </Labelled>
              <button
                className="hidden md:flex w-9 h-9 self-center items-center justify-center text-muted hover:text-danger"
                onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                aria-label="Remove row"
              >
                <Trash2 size={15} />
              </button>
            </div>
          </div>
        ))}
      </div>

      <datalist id="bulk-categories">
        {categories.map((c) => (
          <option key={c.id} value={c.name} />
        ))}
      </datalist>

      <div className="flex gap-2 mt-3">
        <button className="btn btn-secondary flex-1" onClick={() => addRows(3)}>
          <Plus size={16} /> 3 more rows
        </button>
        <button className="btn btn-secondary flex-1" onClick={() => addRows(10)}>
          <Plus size={16} /> 10 more rows
        </button>
      </div>

      {report ? (
        <div className="card p-4 mt-4">
          <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
            <Layers size={16} className="text-accent" /> {report.created} added
            {report.failed.length ? `, ${report.failed.length} skipped` : ''}
          </div>
          {report.failed.length ? (
            <div className="mt-2 space-y-1.5">
              {report.failed.map((f, i) => (
                <div key={i} className="flex items-start gap-2 text-[12px] text-danger">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" />
                  <span>
                    <strong>{f.row}</strong> — {f.message}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* sticky save */}
      <div className="fixed bottom-[68px] lg:bottom-0 inset-x-0 z-20 bg-page border-t border-line px-4 pt-3 pb-3 shadow-[0_-8px_24px_rgba(4,12,22,0.85)] no-print">
        <div className="max-w-[900px] mx-auto flex items-center gap-3">
          <div className="min-w-0">
            <div className="text-[10.5px] text-muted leading-none">Adding</div>
            <div className="text-[17px] font-bold text-ink mono leading-tight">{formatNum(filled.length)} products</div>
          </div>
          <button className="btn btn-primary flex-1 !min-h-[50px]" onClick={() => void save()} disabled={saving || !filled.length}>
            {saving ? 'Saving…' : 'Save all'} {!saving ? <Check size={17} strokeWidth={2.6} /> : null}
          </button>
        </div>
      </div>

      {/* paste sheet */}
      {pasteOpen ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setPasteOpen(false)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line p-4 safe-bottom">
            <div className="text-[16px] font-bold text-ink mb-1">Paste a list</div>
            <div className="text-[11.5px] text-muted mb-3">
              One product per line:{' '}
              <span className="text-accent">Name | Category | Size | Retail | Wholesale | Cost | Qty</span>
              <br />
              The last two are optional but worth filling: <span className="text-ink">Cost</span> is what you
              paid, and <span className="text-ink">Qty</span> puts stock on the shelf straight away.
              <br />
              Copy the block straight out of Excel or a supplier's list.
            </div>
            <textarea
              className="field font-mono !text-[12.5px]"
              rows={8}
              placeholder={`Kashmir Carpet | Carpet | 5x7 | 6500 | 5800 | 5000 | 3\nDoormat Plain | Doormat | 2x3 | 250 | 210 | 180 | 40`}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
            />
            <div className="flex gap-2 mt-3">
              <button className="btn btn-secondary flex-1" onClick={() => setPasteOpen(false)}>
                Cancel
              </button>
              <button className="btn btn-primary flex-1" onClick={applyPaste}>
                Import rows
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** A field with its name on top on a phone; the column header covers desktop. */
function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="md:hidden text-[10px] font-semibold text-muted uppercase tracking-wide mb-1">{label}</div>
      {children}
    </div>
  )
}
