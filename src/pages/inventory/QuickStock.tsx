import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, PackagePlus, Check, Package } from 'lucide-react'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { quickPendings, stockInQuickProduct } from '../../services/quickBill'

/**
 * The shelf for goods billed before they were stocked.
 *
 * Everything quick-billed is kept here under its own generated id. Put the
 * pieces that arrived into stock with one box and one button — the shop's own
 * 1st (actual) and 2nd (selling) values then hold them like any other stock.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function QuickStock() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const rows = useLiveQuery(async () => quickPendings(db), [], [])
  const [qty, setQty] = useState<Record<string, string>>({})
  const [cost, setCost] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)

  const pending = useMemo(() => (rows ?? []).filter((r) => r.pending_rows > 0), [rows])

  async function add(rowKey: string, productId: string, variantId: string, suggestedCost: number) {
    if (!staff) return
    const q = Number((qty[rowKey] ?? '').replace(/[^\d.]/g, '')) || 0
    const c = Number((cost[rowKey] ?? '').replace(/[^\d.]/g, '')) || suggestedCost
    if (!(q > 0)) {
      toast('warning', 'Enter how many pieces arrived.')
      return
    }
    setBusy(rowKey)
    try {
      await stockInQuickProduct({ product_id: productId, variant_id: variantId, qty: q, unit_cost: c }, staff)
      toast('success', `${q} pieces added to stock at ${rupee(c)}.`)
      setQty((p) => ({ ...p, [rowKey]: '' }))
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not add these pieces.')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="max-w-[720px] mx-auto space-y-3 pb-10">
      <div className="flex items-center gap-2">
        <button
          onClick={() => navigate('/')}
          className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95 shrink-0"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div>
          <div className="text-[17px] font-bold text-ink leading-tight">Waiting for stock</div>
          <div className="text-[11px] text-muted">Billed before they were counted in. Add the pieces now.</div>
        </div>
      </div>

      {pending.length === 0 ? (
        <div className="card p-8 text-center">
          <Check size={26} className="text-success mx-auto mb-2" />
          <div className="text-[13.5px] font-semibold text-ink">Nothing waiting</div>
          <div className="text-[12px] text-muted mt-1">Everything quick-billed has been added to stock.</div>
        </div>
      ) : (
        pending.map((r) => {
          const name = r.product?.name ?? r.variant?.variant_sku ?? 'Product'
          const size = r.variant?.size_display ?? ''
          const rowKey = `${r.product_id}:${r.variant_id}`
          return (
            <div key={rowKey} className="card p-3.5 space-y-2.5">
              <div className="flex items-start gap-2">
                <Package size={17} className="text-accent mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-ink leading-tight">
                    {name}
                    {size ? <span className="text-muted font-normal"> · {size}</span> : null}
                  </div>
                  <div className="text-[11px] text-muted mt-0.5">
                    {r.qty_sold} sold on {r.last_day.slice(5)} · cost {rupee(r.cost_price)} · sells {rupee(r.selling_price)}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">Pieces arrived</label>
                  <input
                    className="field text-[16px] font-bold text-center"
                    inputMode="decimal"
                    placeholder="8"
                    value={qty[r.product_id] ?? ''}
                    onChange={(e) => setQty((p) => ({ ...p, [r.product_id]: e.target.value.replace(/[^\d.]/g, '') }))}
                  />
                </div>
                <div>
                  <label className="label">Cost per piece</label>
                  <input
                    className="field text-[16px] font-bold text-center"
                    inputMode="decimal"
                    placeholder={String(r.cost_price)}
                    value={cost[r.product_id] ?? ''}
                    onChange={(e) => setCost((p) => ({ ...p, [r.product_id]: e.target.value.replace(/[^\d.]/g, '') }))}
                  />
                </div>
              </div>

              <button
                className="btn btn-primary w-full"
                disabled={busy === rowKey || !(Number(qty[rowKey] ?? 0) > 0)}
                onClick={() => void add(rowKey, r.product_id, r.variant_id, r.cost_price)}
              >
                <PackagePlus size={16} />
                {busy === rowKey ? 'Adding…' : `Add to stock at ${rupee(Number(cost[rowKey] || r.cost_price))} each`}
              </button>
            </div>
          )
        })
      )}
    </div>
  )
}
