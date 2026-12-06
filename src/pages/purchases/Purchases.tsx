import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Modal, ErrorNote, Tabs } from '../../components/ui'
import { formatNum, money } from '../../lib/sizeAndUnits'
import { postPurchase, paySupplier, resolveProvisionalLotCost, purchaseStatusLabel } from '../../services/purchases'
import { createSupplier } from '../../services/catalog'
import type { StockUnit } from '../../types/domain'

type Tab = 'purchases' | 'new' | 'suppliers' | 'provisional'

export function Purchases() {
  const [params, setParams] = useSearchParams()
  const tab = (params.get('tab') as Tab) ?? 'purchases'
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'

  if (!isOwner) {
    return (
      <Card>
        <EmptyState title="Owner only" body="Purchases, supplier costs and margins are visible to the owner account only." />
      </Card>
    )
  }

  return (
    <div>
      <PageHeader
        title="Purchases & Suppliers"
        subtitle="Receipts create FIFO cost lots. Freight is allocated into landed cost. Provisional costs are flagged until verified."
      />
      <Tabs<Tab>
        value={tab}
        onChange={(id) => setParams(id === 'purchases' ? {} : { tab: id })}
        tabs={[
          { id: 'purchases', label: 'Purchase history' },
          { id: 'new', label: 'New purchase' },
          { id: 'suppliers', label: 'Suppliers' },
          { id: 'provisional', label: 'Provisional costs' },
        ]}
      />
      {tab === 'purchases' ? <PurchaseList /> : null}
      {tab === 'new' ? <NewPurchase onDone={() => setParams({})} /> : null}
      {tab === 'suppliers' ? <Suppliers /> : null}
      {tab === 'provisional' ? <ProvisionalCosts /> : null}
    </div>
  )
}

function PurchaseList() {
  const toast = useAppStore((s) => s.toast)
  const purchases = useLiveQuery(async () => {
    const rows = await db.purchases.orderBy('created_at').reverse().toArray()
    const suppliers = new Map((await db.suppliers.toArray()).map((s) => [s.id, s.name]))
    const locations = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    return rows.map((p) => ({ ...p, supplier_name: suppliers.get(p.supplier_id) ?? p.supplier_name_snapshot, destination: locations.get(p.destination_location_id) ?? '—' }))
  }, [], [])
  const [payFor, setPayFor] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [ref, setRef] = useState('')

  return (
    <>
      <Card padded={false}>
        {purchases.length === 0 ? (
          <EmptyState title="No purchases yet" body="Record a supplier purchase to bring stock in with its real cost lots." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Purchase</th>
                  <th className="th">Supplier</th>
                  <th className="th">Location</th>
                  <th className="th">Date</th>
                  <th className="th text-right">Total</th>
                  <th className="th text-right">Paid</th>
                  <th className="th text-right">Payable</th>
                  <th className="th">Status</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {purchases.map((p) => (
                  <tr key={p.id} className="row-hover">
                    <td className="td font-semibold">{p.purchase_number}</td>
                    <td className="td">{p.supplier_name}{p.supplier_invoice_ref ? <div className="text-[11px] text-muted">Ref {p.supplier_invoice_ref}</div> : null}</td>
                    <td className="td text-muted">{p.destination}</td>
                    <td className="td">{p.purchase_date}</td>
                    <td className="td text-right"><Money value={p.grand_total} /></td>
                    <td className="td text-right"><Money value={p.amount_paid} /></td>
                    <td className="td text-right">{p.balance_payable > 0 ? <span className="text-warning font-semibold"><Money value={p.balance_payable} /></span> : <span className="text-muted">—</span>}</td>
                    <td className="td">
                      <Badge tone={p.has_provisional_cost ? 'warning' : p.status === 'posted' ? 'success' : p.status === 'partial_received' ? 'accent' : 'muted'}>
                        {purchaseStatusLabel(p.status)}
                      </Badge>
                    </td>
                    <td className="td text-right">
                      {p.balance_payable > 0.004 ? (
                        <button className="btn btn-secondary !py-1 !text-[11.5px]" onClick={() => { setPayFor(p.id); setAmount(String(p.balance_payable)) }}>
                          Pay supplier
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={!!payFor} onClose={() => setPayFor(null)} title="Pay supplier" width={420}>
        <div className="space-y-2">
          <div>
            <label className="label">Amount</label>
            <input className="field" type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Method</label>
              <select className="field" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="bank_transfer">Bank transfer</option>
              </select>
            </div>
            <div>
              <label className="label">Reference</label>
              <input className="field" value={ref} onChange={(e) => setRef(e.target.value)} />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button className="btn btn-secondary" onClick={() => setPayFor(null)}>Cancel</button>
            <button
              className="btn btn-primary"
              onClick={() => {
                void (async () => {
                  try {
                    if (!payFor) return
                    await paySupplier({ purchase_id: payFor, amount: Number(amount), payment_method: method, transaction_ref: ref || undefined }, useAppStore.getState().currentStaff!)
                    toast('success', 'Supplier payment recorded against the payable.')
                    setPayFor(null)
                    setRef('')
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Payment failed.')
                  }
                })()
              }}
            >
              Record payment
            </button>
          </div>
        </div>
      </Modal>
    </>
  )
}

interface PurchaseLine {
  variant_id: string
  ordered: string
  received: string
  cost: string
  discount: string
  roll_width: string
  roll_length: string
}

function NewPurchase({ onDone }: { onDone: () => void }) {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const suppliers = useLiveQuery(() => db.suppliers.toArray(), [], [])
  const locations = useLiveQuery(() => db.locations.toArray(), [], [])
  const variants = useLiveQuery(async () => {
    const vs = await db.product_variants.toArray()
    const ps = new Map((await db.products.toArray()).map((p) => [p.id, p]))
    return vs.map((v) => ({ ...v, product_name: ps.get(v.product_id)?.name ?? 'Product', track_rolls: ps.get(v.product_id)?.track_rolls ?? false }))
  }, [], [])

  const [supplierId, setSupplierId] = useState('')
  const [destination, setDestination] = useState('')
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10))
  const [supplierRef, setSupplierRef] = useState('')
  const [freight, setFreight] = useState('')
  const [other, setOther] = useState('')
  const [allocMethod, setAllocMethod] = useState<'by_value' | 'by_quantity'>('by_value')
  const [discount, setDiscount] = useState('')
  const [paidNow, setPaidNow] = useState('')
  const [payMethod, setPayMethod] = useState<'cash' | 'upi' | 'bank_transfer'>('cash')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<PurchaseLine[]>([{ variant_id: '', ordered: '', received: '', cost: '', discount: '', roll_width: '', roll_length: '' }])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [addSupplierOpen, setAddSupplierOpen] = useState(false)
  const [supplierName, setSupplierName] = useState('')
  const [supplierPhone, setSupplierPhone] = useState('')

  const totals = useMemo(() => {
    const subtotal = money(lines.reduce((s, l) => s + (Number(l.received) || Number(l.ordered) || 0) * (Number(l.cost) || 0), 0))
    const disc = money(Number(discount) || 0)
    const fr = money((Number(freight) || 0) + (Number(other) || 0))
    return { subtotal, grand: money(subtotal - disc + fr) }
  }, [lines, discount, freight, other])

  async function save() {
    setError(null)
    setBusy(true)
    try {
      if (!supplierId) throw new Error('Choose a supplier (or the unknown-supplier placeholder).')
      if (!destination) throw new Error('Choose the location receiving the stock.')
      const usable = lines.filter((l) => l.variant_id && (Number(l.received) > 0 || Number(l.ordered) > 0))
      if (!usable.length) throw new Error('Add at least one item with a quantity.')
      const purchase = await postPurchase(
        {
          supplier_id: supplierId,
          destination_location_id: destination,
          purchase_date: date,
          supplier_invoice_ref: supplierRef || undefined,
          freight_charges: Number(freight) || 0,
          other_charges: Number(other) || 0,
          freight_allocation_method: allocMethod,
          discount_total: Number(discount) || 0,
          amount_paid_now: Number(paidNow) || 0,
          payment_method: payMethod,
          notes: notes || undefined,
          items: usable.map((l) => {
            const v = variants.find((x) => x.id === l.variant_id)!
            return {
              variant_id: l.variant_id,
              ordered_qty: Number(l.ordered) || Number(l.received),
              received_qty: Number(l.received) || 0,
              unit: v.base_unit as StockUnit,
              unit_cost: l.cost === '' ? null : Number(l.cost),
              discount_amount: Number(l.discount) || 0,
              roll_width_ft: l.roll_width === '' ? null : Number(l.roll_width),
              roll_original_length_ft: l.roll_length === '' ? null : Number(l.roll_length),
            }
          }),
        },
        staff
      )
      toast('success', `Purchase ${purchase.purchase_number} recorded.${purchase.has_provisional_cost ? ' Cost is provisional — verify it later in Provisional costs.' : ''}`)
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the purchase.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
      <div className="xl:col-span-2 space-y-3">
        <Card>
          <h2 className="text-[13px] font-bold text-navy mb-2">Supplier & receipt</h2>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Supplier</label>
              <div className="flex gap-1">
                <select className="field" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">Choose…</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
                <button className="btn btn-secondary !px-2" onClick={() => setAddSupplierOpen(true)} title="Quick add supplier">+</button>
              </div>
            </div>
            <div>
              <label className="label">Goods received at</label>
              <select className="field" value={destination} onChange={(e) => setDestination(e.target.value)}>
                <option value="">Choose…</option>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">Purchase date</label>
              <input className="field" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div>
              <label className="label">Supplier invoice ref (optional)</label>
              <input className="field" value={supplierRef} onChange={(e) => setSupplierRef(e.target.value)} />
            </div>
          </div>
        </Card>

        <Card padded={false}>
          <div className="px-4 py-2.5 border-b border-line flex items-center justify-between">
            <h2 className="text-[13px] font-bold text-navy">Items</h2>
            <span className="text-[11.5px] text-muted">Received ≠ ordered stays open for later receipt.</span>
          </div>
          <div className="p-2 space-y-2">
            {lines.map((line, idx) => {
              const v = variants.find((x) => x.id === line.variant_id)
              return (
                <div key={idx} className="border border-line rounded-[3px] p-2">
                  <div className="grid grid-cols-12 gap-2">
                    <div className="col-span-12 sm:col-span-4">
                      <label className="label">Item</label>
                      <select className="field" value={line.variant_id} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, variant_id: e.target.value } : x)))}>
                        <option value="">Choose…</option>
                        {variants.map((v2) => (
                          <option key={v2.id} value={v2.id}>{v2.product_name} · {v2.size_display ?? 'no size'} · {v2.variant_sku}</option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-3 sm:col-span-1">
                      <label className="label">Ordered</label>
                      <input className="field" type="number" min={0} step="any" value={line.ordered} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, ordered: e.target.value } : x)))} />
                    </div>
                    <div className="col-span-3 sm:col-span-1">
                      <label className="label">Received</label>
                      <input className="field" type="number" min={0} step="any" value={line.received} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, received: e.target.value } : x)))} />
                    </div>
                    <div className="col-span-3 sm:col-span-1">
                      <label className="label">Unit</label>
                      <input className="field !bg-panel" readOnly value={v ? (v.base_unit === 'sqft' ? 'sq ft' : v.base_unit) : '—'} />
                    </div>
                    <div className="col-span-3 sm:col-span-2">
                      <label className="label">Unit cost</label>
                      <input className={`field ${line.cost === '' ? 'border-warning/60' : ''}`} type="number" min={0} step="any" value={line.cost} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, cost: e.target.value } : x)))} placeholder="blank = provisional" />
                    </div>
                    <div className="col-span-6 sm:col-span-2">
                      <label className="label">Line discount</label>
                      <input className="field" type="number" min={0} step="any" value={line.discount} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, discount: e.target.value } : x)))} />
                    </div>
                    {v?.track_rolls ? (
                      <>
                        <div className="col-span-6 sm:col-span-3">
                          <label className="label">Roll width (ft)</label>
                          <input className="field" type="number" min={0} step="any" value={line.roll_width} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, roll_width: e.target.value } : x)))} />
                        </div>
                        <div className="col-span-6 sm:col-span-3">
                          <label className="label">Roll length (ft)</label>
                          <input className="field" type="number" min={0} step="any" value={line.roll_length} onChange={(e) => setLines((r) => r.map((x, i) => (i === idx ? { ...x, roll_length: e.target.value } : x)))} />
                        </div>
                      </>
                    ) : null}
                  </div>
                </div>
              )
            })}
            <button className="btn btn-secondary !py-1" onClick={() => setLines((r) => [...r, { variant_id: '', ordered: '', received: '', cost: '', discount: '', roll_width: '', roll_length: '' }])}>
              + Add item
            </button>
          </div>
        </Card>

        <Card>
          <h2 className="text-[13px] font-bold text-navy mb-2">Charges & payment</h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label className="label">Freight</label>
              <input className="field" type="number" min={0} step="any" value={freight} onChange={(e) => setFreight(e.target.value)} />
            </div>
            <div>
              <label className="label">Other charges</label>
              <input className="field" type="number" min={0} step="any" value={other} onChange={(e) => setOther(e.target.value)} />
            </div>
            <div>
              <label className="label">Allocate by</label>
              <select className="field" value={allocMethod} onChange={(e) => setAllocMethod(e.target.value as typeof allocMethod)}>
                <option value="by_value">Value</option>
                <option value="by_quantity">Quantity</option>
              </select>
            </div>
            <div>
              <label className="label">Bill discount</label>
              <input className="field" type="number" min={0} step="any" value={discount} onChange={(e) => setDiscount(e.target.value)} />
            </div>
            <div>
              <label className="label">Paid now</label>
              <input className="field" type="number" min={0} step="any" value={paidNow} onChange={(e) => setPaidNow(e.target.value)} placeholder="0" />
            </div>
            <div>
              <label className="label">Method</label>
              <select className="field" value={payMethod} onChange={(e) => setPayMethod(e.target.value as typeof payMethod)}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="bank_transfer">Bank transfer</option>
              </select>
            </div>
            <div className="col-span-2">
              <label className="label">Notes</label>
              <input className="field" value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
          </div>
          <p className="text-[11px] text-muted mt-2">
            Freight and attributable charges are allocated into each item's landed cost using the chosen method, so FIFO cost is honest.
          </p>
        </Card>
      </div>

      <div>
        <Card>
          <h2 className="text-[13px] font-bold text-navy mb-2">Summary</h2>
          <div className="space-y-1 text-[12.5px]">
            <div className="flex justify-between"><span className="text-muted">Goods subtotal</span><Money value={totals.subtotal} /></div>
            {Number(discount) > 0 ? <div className="flex justify-between"><span className="text-muted">Discount</span><Money value={-(Number(discount) || 0)} /></div> : null}
            <div className="flex justify-between"><span className="text-muted">Freight & other</span><Money value={(Number(freight) || 0) + (Number(other) || 0)} /></div>
            <div className="flex justify-between font-bold text-navy text-[14px] border-t border-line pt-1"><span>Total</span><Money value={totals.grand} /></div>
            <div className="flex justify-between"><span className="text-muted">Paid now</span><Money value={Number(paidNow) || 0} /></div>
            <div className="flex justify-between"><span className="text-muted">Payable later</span><Money value={Math.max(0, totals.grand - (Number(paidNow) || 0))} /></div>
          </div>
          <ErrorNote message={error} />
          <button className="btn btn-primary w-full mt-2" disabled={busy} onClick={() => void save()}>
            {busy ? 'Posting…' : 'Post purchase'}
          </button>
          <p className="text-[11px] text-muted mt-2">
            Leave a unit cost blank if the supplier has not confirmed it. The receipt still posts, cost is flagged provisional and
            profit stays incomplete until verified.
          </p>
        </Card>
      </div>

      <Modal open={addSupplierOpen} onClose={() => setAddSupplierOpen(false)} title="Quick add supplier" width={420}>
        <div className="space-y-2">
          <div>
            <label className="label">Supplier name</label>
            <input className="field" autoFocus value={supplierName} onChange={(e) => setSupplierName(e.target.value)} />
          </div>
          <div>
            <label className="label">Phone (optional)</label>
            <input className="field" value={supplierPhone} onChange={(e) => setSupplierPhone(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setAddSupplierOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              onClick={() => {
                void (async () => {
                  try {
                    const s = await createSupplier({ name: supplierName, phone: supplierPhone }, staff)
                    setSupplierId(s.id)
                    setAddSupplierOpen(false)
                    setSupplierName('')
                    setSupplierPhone('')
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Could not add supplier.')
                  }
                })()
              }}
            >
              Save supplier
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

function Suppliers() {
  const rows = useLiveQuery(async () => {
    const suppliers = await db.suppliers.toArray()
    const purchases = await db.purchases.toArray()
    return suppliers.map((s) => {
      const mine = purchases.filter((p) => p.supplier_id === s.id)
      return {
        ...s,
        purchases: mine.length,
        total: money(mine.reduce((sum, p) => sum + p.grand_total, 0)),
        payable: money(mine.reduce((sum, p) => sum + p.balance_payable, 0)),
      }
    })
  }, [], [])

  return (
    <Card padded={false}>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.5px]">
          <thead>
            <tr>
              <th className="th">Supplier</th>
              <th className="th">Phone</th>
              <th className="th text-right">Purchases</th>
              <th className="th text-right">Total</th>
              <th className="th text-right">Payable</th>
              <th className="th">Notes</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <td className="td font-semibold">
                  {s.name} {s.is_unknown_placeholder ? <Badge tone="warning">Reconcile later</Badge> : null}
                </td>
                <td className="td">{s.phone ?? <span className="text-muted">—</span>}</td>
                <td className="td text-right">{s.purchases}</td>
                <td className="td text-right"><Money value={s.total} /></td>
                <td className="td text-right">{s.payable > 0 ? <span className="text-warning font-semibold"><Money value={s.payable} /></span> : <span className="text-muted">—</span>}</td>
                <td className="td text-muted max-w-[260px]">{s.notes ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function ProvisionalCosts() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const rows = useLiveQuery(async () => {
    const items = (await db.purchase_items.toArray()).filter((i) => i.is_provisional_cost)
    const purchases = new Map((await db.purchases.toArray()).map((p) => [p.id, p]))
    return items.map((i) => ({
      item: i,
      purchase: purchases.get(i.purchase_id),
    }))
  }, [], [])

  const [target, setTarget] = useState<string | null>(null)
  const [cost, setCost] = useState('')
  const [reason, setReason] = useState('')
  const [result, setResult] = useState<{ affected: number; delta: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <>
      <Card className="mb-3 border-warning/40 bg-[#fbf5ec]">
        <div className="text-[12.5px] text-[#7a5320]">
          Entering the real cost here recalculates COGS and profit for every affected sale, writes an audit entry, and revalues the
          remaining stock in that lot. Until then those bills show “Provisional” instead of a final profit figure.
        </div>
      </Card>
      <Card padded={false}>
        {rows.length === 0 ? (
          <EmptyState title="No provisional costs" body="Every purchase cost has been verified." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Purchase</th>
                  <th className="th">Item</th>
                  <th className="th text-right">Received</th>
                  <th className="th">Supplier</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {rows.map(({ item, purchase }) => (
                  <tr key={item.id}>
                    <td className="td font-semibold">{purchase?.purchase_number ?? '—'}</td>
                    <td className="td">{item.product_name_snapshot} <span className="text-muted">· {item.sku_snapshot}</span><div className="text-[11px] text-muted">{formatNum(item.received_qty, 3)} {item.unit === 'sqft' ? 'sq ft' : item.unit}</div></td>
                    <td className="td text-right">{formatNum(item.received_qty, 3)}</td>
                    <td className="td text-muted">{purchase?.supplier_name_snapshot}</td>
                    <td className="td text-right">
                      <button className="btn btn-secondary !py-1" onClick={() => { setTarget(item.id); setCost(''); setReason(''); setResult(null) }}>
                        Enter real cost
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={!!target}
        onClose={() => { setTarget(null); setResult(null) }}
        title="Verify purchase cost"
        width={440}
      >
        {result ? (
          <div className="space-y-2 text-[12.5px]">
            <div className="text-success font-semibold">Cost verified.</div>
            <div className="flex justify-between"><span className="text-muted">Affected sales recalculated</span><span>{result.affected}</span></div>
            <div className="flex justify-between"><span className="text-muted">Total COGS change</span><Money value={result.delta} /></div>
            <div className="text-[11.5px] text-muted">An audit entry has been written. Profit is now final for those bills.</div>
            <div className="flex justify-end"><button className="btn btn-primary" onClick={() => { setTarget(null); setResult(null) }}>Done</button></div>
          </div>
        ) : (
          <div className="space-y-2">
            <div>
              <label className="label">Real unit cost (₹)</label>
              <input className="field" type="number" min={0} step="any" autoFocus value={cost} onChange={(e) => setCost(e.target.value)} />
            </div>
            <div>
              <label className="label">Reason / reference (recorded in audit)</label>
              <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Supplier invoice #, phone confirmation…" />
            </div>
            <ErrorNote message={error} />
            <div className="flex justify-end gap-2">
              <button className="btn btn-secondary" onClick={() => setTarget(null)}>Cancel</button>
              <button
                className="btn btn-primary"
                disabled={busy}
                onClick={() => {
                  void (async () => {
                    setBusy(true)
                    setError(null)
                    try {
                      if (!target) return
                      const res = await resolveProvisionalLotCost(
                        { purchase_item_id: target, real_unit_cost: Number(cost), reason: reason || undefined },
                        staff
                      )
                      setResult({ affected: res.affectedSales, delta: res.cogsDelta })
                      toast('success', 'Cost verified. COGS and profit updated with an audit entry.')
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Could not verify the cost.')
                    } finally {
                      setBusy(false)
                    }
                  })()
                }}
              >
                {busy ? 'Verifying…' : 'Verify cost'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </>
  )
}
