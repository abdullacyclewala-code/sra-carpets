import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Plus, Trash2, Check, PackagePlus, Sparkles } from 'lucide-react'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { postQuickBill, priceQuickLine, type QuickPin } from '../../services/quickBill'
import { formatNum, money } from '../../lib/sizeAndUnits'

/**
 * Quick bill — for goods that came in today and are not in the stock book yet.
 *
 * One line is: name, size, pieces, cost, selling price. Each price can be
 * per piece or per square foot; the size is read as area the way the shop
 * writes it (4*6 = 24 sq ft), so a ₹50/sqft rate becomes the line's rupees.
 *
 * The bill posts on the spot and counts as today's sale and today's profit.
 * The product is kept under its own id so the pieces that are left can be
 * added to stock afterwards — nothing here is tied to a supplier or a party.
 */

interface DraftLine {
  key: string
  name: string
  size: string
  sizeUnit: 'ft' | 'inch'
  qty: string
  cost: string
  costUnit: 'piece' | 'sqft'
  sell: string
  sellUnit: 'piece' | 'sqft'
  /** how many pieces actually arrived, when known — carried to the stock shelf */
  arrived: string
}

function blankLine(): DraftLine {
  return {
    key: Math.random().toString(36).slice(2),
    name: '',
    size: '',
    sizeUnit: 'ft',
    qty: '1',
    cost: '',
    costUnit: 'piece',
    sell: '',
    sellUnit: 'piece',
    arrived: '',
  }
}

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

const num = (s: string) => Number(s.replace(/[^\d.]/g, '')) || 0

export function QuickBill() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const [lines, setLines] = useState<DraftLine[]>([blankLine()])
  const [paid, setPaid] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [customerId, setCustomerId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ id: string; no: string; total: number; profit: number; saved: number } | null>(null)

  const customers = useLiveQuery(
    async () => (await db.customers.filter((c) => c.is_active && !c.is_walk_in).toArray()).sort((a, b) => a.name.localeCompare(b.name)),
    [],
    []
  )

  const priced = useMemo(
    () =>
      lines.map((l) => {
        const pin = {
          size_input: l.size,
          size_unit: l.sizeUnit,
          cost_price: num(l.cost),
          cost_unit: l.costUnit,
          selling_price: num(l.sell),
          price_unit: l.sellUnit,
          qty: Math.max(0, num(l.qty)),
          sale_unit: 'piece' as const,
          stock_unit: 'piece' as const,
        }
        return { line: l, pin, ...priceQuickLine(pin) }
      }),
    [lines]
  )

  const total = priced.reduce((n, p) => n + (p.total || 0), 0)
  const cost = priced.reduce((n, p) => n + (p.cost_total || 0), 0)
  const profit = total - cost
  const paidN = paid === '' ? total : num(paid)
  const due = Math.max(0, total - paidN)
  const canPost =
    lines.length > 0 &&
    priced.every((p) => p.line.name.trim() && p.ok && num(p.line.qty) > 0) &&
    total > 0 &&
    (due <= 0.004 ? true : Boolean(customerId))

  function update(key: string, patch: Partial<DraftLine>) {
    setError(null)
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  }

  async function post() {
    if (!staff || !location) return
    setBusy(true)
    setError(null)
    try {
      const pins: QuickPin[] = lines.map((l) => ({
        product_id: '',
        variant_id: '',
        name: l.name.trim(),
        size_input: l.size.trim(),
        size_unit: l.sizeUnit,
        cost_price: num(l.cost),
        cost_unit: l.costUnit,
        selling_price: num(l.sell),
        price_unit: l.sellUnit,
        stock_unit: 'piece',
        qty: num(l.qty),
        sale_unit: 'piece',
        quantity_on_hand: l.arrived ? num(l.arrived) : null,
      }))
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
      setLines([blankLine()])
      setPaid('')
      setCustomerId('')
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
              <div className="text-[13px] font-semibold text-ink">Add the rest of the pieces to stock</div>
              <div className="text-[11px] text-muted">Saved on its own shelf — nothing is tied to a supplier.</div>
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
    <div className="max-w-[720px] mx-auto space-y-3 pb-[190px]">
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
          <div className="text-[11px] text-muted">Goods not in the stock book yet — bill them now.</div>
        </div>
      </div>

      {lines.map((l, i) => {
        const p = priced[i]
        const area = p.area_sqft
        return (
          <div key={l.key} className="card p-3 space-y-2.5">
            <div className="flex items-center gap-2">
              <input
                className="field flex-1 text-[14px] font-semibold"
                placeholder={i === 0 ? 'What is it? e.g. New Doormat' : 'Item name'}
                value={l.name}
                onChange={(e) => update(l.key, { name: e.target.value })}
                autoFocus={i === 0}
              />
              {lines.length > 1 ? (
                <button
                  className="w-9 h-9 rounded-lg bg-panel border border-line flex items-center justify-center text-muted shrink-0"
                  onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}
                  aria-label="Remove"
                >
                  <Trash2 size={15} />
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-[1fr,88px] gap-2">
              <div>
                <div className="flex items-end justify-between mb-1">
                  <label className="label !mb-0">Size</label>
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
                        onClick={() => update(l.key, { costUnit: u })}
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
                        onClick={() => update(l.key, { sellUnit: u })}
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
                  value={l.sell}
                  onChange={(e) => update(l.key, { sell: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </div>
            </div>

            {(l.sellUnit === 'sqft' || l.costUnit === 'sqft') && area !== null && area < 10 ? (
              <div className="text-[10.5px] text-warning leading-snug">
                This mat is {formatNum(area)} sq ft — a doormat is sold by the pic. At ₹{formatNum(num(l.sell))}/sqft the
                whole mat comes to ₹{formatNum(money(num(l.sell) * area))}. Tap /pic if you are selling it whole.
              </div>
            ) : null}
            {p.ok && total > 0 ? (
              <div className="text-[11px] text-muted leading-snug">
                {area ? <span className="text-ink/80">{formatNum(area)} sq ft</span> : <span className="text-warning">size needed for /sqft</span>}
                {area && Number(l.sell) > 0 ? (
                  <>
                    {' · '}sells {l.sellUnit === 'sqft' ? `₹${formatNum(num(l.sell))}/sqft` : `₹${formatNum(num(l.sell))}/piece`}
                    {' · '}line <b className="text-ink">{rupee(p.total)}</b> · cost {rupee(p.cost_total)} · profit{' '}
                    <b className="text-accent">{rupee(p.total - p.cost_total)}</b>
                  </>
                ) : null}
              </div>
            ) : p.error ? (
              <div className="text-[11px] text-warning">{p.error}</div>
            ) : null}

            {i === 0 && lines.length === 1 ? (
              <div>
                <label className="label">How many pieces arrived in total? (optional — you can add this later)</label>
                <input
                  className="field !w-[110px] text-[14px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder="10"
                  value={l.arrived}
                  onChange={(e) => update(l.key, { arrived: e.target.value.replace(/[^\d.]/g, '') })}
                />
              </div>
            ) : null}
          </div>
        )
      })}

      <button className="btn btn-secondary w-full" onClick={() => setLines((prev) => [...prev, blankLine()])}>
        <Plus size={16} /> Add another item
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

      {/* fixed bottom bar — total, payment, go */}
      <div className="fixed bottom-0 inset-x-0 z-20 bg-navy-deep/95 backdrop-blur border-t border-line no-print">
        <div className="max-w-[720px] mx-auto px-3 pt-2.5 pb-3 safe-bottom space-y-2">
          <div className="flex items-center justify-between text-[11.5px]">
            <span className="text-muted">
              Cost {rupee(cost)} · <span className="text-accent font-semibold">profit {rupee(profit)}</span>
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

void useEffect
void useRef
