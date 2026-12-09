import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import { Badge, Card, Money, PageHeader, Modal, ErrorNote, ConfirmButton, SyncBadge } from '../../components/ui'
import { formatNum } from '../../lib/sizeAndUnits'
import { prepareInvoice, sharePreparedInvoice, isAppleHandset, type PreparedInvoice } from '../../services/invoicePdf'
import { createSalesReturn, approveHeldSale, rejectHeldSale } from '../../services/sales'

export function SaleDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)!
  const settings = useAppStore((s) => s.settings)
  const toast = useAppStore((s) => s.toast)
  const isOwner = staff.role === 'owner'
  // What the goods cost is the owner's private number. It used to print on the
  // bill screen for anyone signed in as owner, so it was on display at the
  // counter. It is now asked for explicitly.
  const [showCost, setShowCost] = useState(false)

  const data = useLiveQuery(async () => {
    if (!id) return null
    const sale = await db.sales.get(id)
    if (!sale) return null
    const items = await db.sale_items.where('sale_id').equals(id).toArray()
    const payments = await db.payments.where('location_id').equals(sale.location_id).toArray()
    const salePayments = await db.sale_payments.where('sale_id').equals(id).toArray()
    const paymentsById = new Map(payments.map((p) => [p.id, p]))
    const allocations = await db.payment_allocations.where('sale_id').equals(id).toArray()
    const allocPayments = allocations
      .map((a) => {
        const p = paymentsById.get(a.payment_id)
        return p ? { payment: p, allocated: a.allocated_amount, at: a.allocated_at } : null
      })
      .filter((x): x is NonNullable<typeof x> => !!x)
    const location = await db.locations.get(sale.location_id)
    const returns = await db.sales_returns.where('sale_id').equals(id).toArray()
    const returnIds = returns.map((r) => r.id)
    const returnItems = returnIds.length
      ? (await db.sales_return_items.toArray()).filter((ri) => returnIds.includes(ri.sales_return_id))
      : []
    const costLots = await db.sale_item_cost_lots.toArray()
    const approval = await db.approval_requests.where('reference_id').equals(id).first()
    return { sale, items, salePayments, allocPayments, location, returns, returnItems, costLots, approval, paymentsById }
  }, [id], undefined)

  const [returnOpen, setReturnOpen] = useState(false)
  const [returnQty, setReturnQty] = useState<Record<string, { qty: number; inspection: 'sellable' | 'damaged' }>>({})
  const [returnReason, setReturnReason] = useState('')
  const [settlement, setSettlement] = useState<'cash_refund' | 'upi_refund' | 'bank_refund' | 'customer_credit'>('cash_refund')
  const [cancellation, setCancellation] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Draw the bill as soon as this screen opens. iPhone only lets a tap open a
  // window or save a file, and drawing cannot finish inside one tap, so the
  // file has to be waiting before the finger lands.
  const [prepared, setPrepared] = useState<PreparedInvoice | null>(null)
  /** the same bill with the owner's cost and profit printed on it */
  const [preparedOwner, setPreparedOwner] = useState<PreparedInvoice | null>(null)
  const [preparing, setPreparing] = useState(true)
  const [pdfError, setPdfError] = useState<string | null>(null)

  // Only the bill's own contents matter here. `data` is rebuilt whenever any
  // of its tables change, and redrawing on every live update would leak a
  // 20 KB object URL each time for no reason.
  const billSignature = data
    ? `${data.sale.id}|${data.sale.status}|${data.sale.invoice_number ?? ''}|${data.items.map((i) => `${i.id}:${i.qty}`).join(",")}|${data.items.length}|${data.location?.name ?? ''}`
    : ''

  useEffect(() => {
    if (!data) return
    let alive = true
    setPreparing(true)
    setPdfError(null)
    prepareInvoice({ sale: data.sale, items: data.items, settings, counterName: data.location?.name ?? '' })
      .then((p) => {
        if (!alive) {
          URL.revokeObjectURL(p.url)
          return
        }
        setPrepared((prev) => {
          if (prev) URL.revokeObjectURL(prev.url)
          return p
        })
      })
      .catch((err) => {
        if (alive) setPdfError(err instanceof Error ? err.message : 'The bill could not be drawn.')
      })
      .finally(() => {
        if (alive) setPreparing(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [billSignature, settings])

  // The owner's copy is drawn only for the owner, and only when asked — it
  // carries cost and profit and must never be handed to a customer by mistake.
  useEffect(() => {
    if (!data || !isOwner) return
    let alive = true
    prepareInvoice({
      sale: data.sale,
      items: data.items,
      settings,
      counterName: data.location?.name ?? '',
      showCost: true,
    })
      .then((p) => {
        if (!alive) {
          URL.revokeObjectURL(p.url)
          return
        }
        setPreparedOwner((prev) => {
          if (prev) URL.revokeObjectURL(prev.url)
          return p
        })
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [billSignature, settings, isOwner])

  if (!data) {
    return (
      <Card>
        <div className="py-8 text-center text-[13px] text-muted">Bill not found.</div>
      </Card>
    )
  }

  const { sale, items, salePayments, allocPayments, location, returns, returnItems, costLots, approval } = data
  const isPending = sale.status === 'pending_approval'
  const alreadyReturnedByItem = new Map<string, number>()
  for (const ri of returnItems) {
    alreadyReturnedByItem.set(ri.sale_item_id, (alreadyReturnedByItem.get(ri.sale_item_id) ?? 0) + ri.qty_returned)
  }



  function download(kind: 'download' | 'open') {
    if (!prepared) {
      toast('warning', pdfError ?? 'The bill is still being drawn. Try again in a second.')
      return
    }
    try {
      sharePreparedInvoice(prepared, kind)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'PDF failed.')
    }
  }

  async function submitReturn() {
    setError(null)
    setBusy(true)
    try {
      const lines = items
        .map((i) => ({ sale_item_id: i.id, ...(returnQty[i.id] ?? { qty: 0, inspection: 'sellable' as const }) }))
        .filter((l) => l.qty > 0)
      if (!lines.length) throw new Error('Choose at least one item and quantity to return.')
      if (!returnReason.trim()) throw new Error('Enter the reason for the return.')
      const result = await createSalesReturn(
        {
          sale_id: sale.id,
          items: lines.map((l) => ({ sale_item_id: l.sale_item_id, qty: l.qty, inspection_result: l.inspection })),
          settlement_mode: settlement,
          reason: returnReason,
          return_type: cancellation ? 'full_cancellation' : 'return',
        },
        staff
      )
      setReturnOpen(false)
      if (result.status === 'requested') {
        toast('warning', 'Return request saved. The owner must approve it before stock or money changes.')
      } else {
        toast('success', `Return ${result.return_number} posted. Stock and money updated with an audit trail.`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post the return.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <PageHeader
        title={sale.invoice_number ?? sale.local_receipt_ref}
        subtitle={
          <span className="flex flex-wrap items-center gap-2 mt-1">
            {sale.sale_date} · {location?.name} · {sale.created_by_name}
            {sale.invoice_number ? null : <Badge tone="warning">Local reference — permanent number assigned at sync</Badge>}
            {isPending ? <Badge tone="warning">Held for owner approval — nothing posted</Badge> : null}
            {sale.status === 'reversed' ? <Badge tone="danger">Cancelled — see linked return</Badge> : null}
            {sale.status === 'rejected' ? <Badge tone="danger">Rejected by owner</Badge> : null}
          </span>
        }
        actions={
          <>
            <button className="btn btn-secondary" onClick={() => navigate('/sales')}>
              All bills
            </button>
            <button
              className="btn btn-secondary"
              disabled={preparing || !prepared}
              onClick={() => download('download')}
            >
              {preparing ? 'Drawing bill…' : isAppleHandset() ? 'Save / share bill' : 'Download PDF'}
            </button>
            <button className="btn btn-primary" disabled={preparing || !prepared} onClick={() => download('open')}>
              {preparing ? 'Drawing bill…' : 'Print / open'}
            </button>
            {isOwner ? (
              <button
                className="btn btn-secondary"
                disabled={!preparedOwner}
                onClick={() => {
                  if (!preparedOwner) return
                  try {
                    sharePreparedInvoice(preparedOwner, 'download')
                    toast('info', 'Owner copy — this one shows cost and profit.')
                  } catch {
                    toast('error', 'Could not draw the owner copy.')
                  }
                }}
              >
                Bill PDF with profit
              </button>
            ) : null}
            {sale.status === 'posted' ? (
              <button className="btn btn-accent" onClick={() => setReturnOpen(true)}>
                Return / cancel
              </button>
            ) : null}
          </>
        }
      />

      {isPending && isOwner && approval ? (
        <Card className="mb-3 border-warning/40 bg-[#fbf5ec]">
          <div className="text-[13px] font-semibold text-[#87591f] mb-1">Owner approval needed</div>
          <div className="text-[12.5px] text-[#7a5320] mb-2">{approval.reason}</div>
          <div className="flex gap-2">
            <button
              className="btn btn-success"
              onClick={() => {
                void (async () => {
                  try {
                    const res = await approveHeldSale(approval.id, staff)
                    toast('success', `Approved and posted as ${res.sale.invoice_number ?? res.sale.local_receipt_ref}.`)
                    navigate(`/sales/${res.sale.id}`)
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Approval failed.')
                  }
                })()
              }}
            >
              Approve & post
            </button>
            <ConfirmButton
              title="Reject this held bill? Nothing will post."
              onConfirm={() => {
                void (async () => {
                  try {
                    await rejectHeldSale(approval.id, staff, 'Rejected by owner')
                    toast('info', 'Bill rejected. Nothing posted.')
                    navigate('/sales')
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Rejection failed.')
                  }
                })()
              }}
            >
              Reject
            </ConfirmButton>
          </div>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
        <div className="xl:col-span-2 space-y-3">
          <Card padded={false}>
            <div className="px-4 py-2.5 border-b border-line flex items-center justify-between">
              <h2 className="text-[13px] font-bold text-ink">Items</h2>
              <SyncBadge status={sale.sync_status} />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px]">
                <thead>
                  <tr>
                    <th className="th">Item</th>
                    <th className="th">Size</th>
                    <th className="th text-right">Qty</th>
                    <th className="th text-right">Rate</th>
                    <th className="th text-right">Discount</th>
                    <th className="th text-right">Line total</th>
                    {isOwner && showCost ? <th className="th text-right">COGS (FIFO)</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => {
                    const already = alreadyReturnedByItem.get(i.id) ?? 0
                    return (
                      <tr key={i.id}>
                        <td className="td">
                          <div className="font-semibold">{i.product_name_snapshot}</div>
                          <div className="text-[11px] text-muted">
                            {i.sku_snapshot}
                            {i.roll_id ? ' · from roll' : ''}
                            {already > 0 ? ` · ${formatNum(already)} returned` : ''}
                          </div>
                        </td>
                        <td className="td">{i.size_display_snapshot ?? '—'}</td>
                        <td className="td text-right">
                          {formatNum(i.qty, 3)} {i.sale_unit === 'sqft' ? 'sq ft' : i.sale_unit}
                          {i.sale_unit !== i.base_unit_snapshot ? (
                            <div className="text-[11px] text-muted">{formatNum(i.base_qty_deducted, 3)} {i.base_unit_snapshot === 'sqft' ? 'sq ft' : i.base_unit_snapshot} stock</div>
                          ) : null}
                        </td>
                        <td className="td text-right"><Money value={i.actual_unit_price} /></td>
                        <td className="td text-right"><Money value={i.line_discount} /></td>
                        <td className="td text-right"><Money value={i.line_total} /></td>
                        {isOwner && showCost ? (
                          <td className="td text-right">
                            {i.is_provisional_cost ? <Badge tone="warning">Provisional</Badge> : <Money value={i.cogs_total} />}
                          </td>
                        ) : null}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-line flex justify-end">
              <div className="w-full sm:w-72 space-y-1 text-[12.5px]">
                <div className="flex justify-between"><span className="text-muted">Subtotal</span><Money value={sale.subtotal} /></div>
                {sale.discount_total > 0 ? <div className="flex justify-between"><span className="text-muted">Discount</span><Money value={-sale.discount_total} /></div> : null}
                {sale.tax_enabled_snapshot ? <div className="flex justify-between"><span className="text-muted">GST</span><Money value={sale.tax_total} /></div> : null}
                <div className="flex justify-between font-bold text-ink text-[14px] border-t border-line pt-1"><span>Total</span><Money value={sale.grand_total} /></div>
                <div className="flex justify-between"><span className="text-muted">Collected so far</span><Money value={sale.total_collected} /></div>
                <div className="flex justify-between"><span className="text-muted">Balance due</span><span className={sale.balance_due > 0 ? 'text-warning font-semibold' : ''}><Money value={sale.balance_due} /></span></div>
              </div>
            </div>
          </Card>

          <Card padded={false}>
            <div className="px-4 py-2.5 border-b border-line">
              <h2 className="text-[13px] font-bold text-ink">Payments (separate records & allocations)</h2>
            </div>
            {salePayments.length === 0 && allocPayments.length === 0 ? (
              <div className="px-4 py-4 text-[12.5px] text-muted">No payments recorded for this bill.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="th">Receipt</th>
                      <th className="th">Date</th>
                      <th className="th">Method</th>
                      <th className="th">Reference</th>
                      <th className="th text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allocPayments.map((a, idx) => (
                      <tr key={`alloc-${idx}`}>
                        <td className="td font-semibold">{a.payment.payment_number}</td>
                        <td className="td">{a.payment.payment_date}</td>
                        <td className="td capitalize">
                          {a.payment.payment_method === 'upi' ? `UPI${a.payment.upi_app ? ` · ${a.payment.upi_app}` : ''}` : a.payment.payment_method.replace('_', ' ')}
                        </td>
                        <td className="td text-muted">{a.payment.transaction_ref ?? '—'}</td>
                        <td className="td text-right"><Money value={a.allocated} /></td>
                      </tr>
                    ))}
                    {salePayments
                      .filter((sp) => !allocPayments.some((a) => a.payment.id === sp.payment_id))
                      .map((sp) => (
                        <tr key={sp.id}>
                          <td className="td font-semibold">Paid at sale</td>
                          <td className="td">{sale.sale_date}</td>
                          <td className="td capitalize">{sp.method === 'upi' ? `UPI · ${sp.upi_app ?? ''}` : sp.method.replace('_', ' ')}</td>
                          <td className="td text-muted">{sp.transaction_ref ?? '—'}</td>
                          <td className="td text-right"><Money value={sp.amount} /></td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {returns.length > 0 ? (
            <Card padded={false}>
              <div className="px-4 py-2.5 border-b border-line"><h2 className="text-[13px] font-bold text-ink">Linked returns</h2></div>
              <div className="divide-y divide-[#eceff2]">
                {returns.map((r) => (
                  <div key={r.id} className="px-4 py-2.5 flex items-center justify-between gap-2 text-[12.5px]">
                    <div>
                      <div className="font-semibold">{r.return_number} <Badge tone={r.status === 'posted' ? 'success' : r.status === 'requested' ? 'warning' : 'danger'}>{r.status}</Badge></div>
                      <div className="text-[11.5px] text-muted">{r.reason} · {r.settlement_mode.replace('_', ' ')}</div>
                    </div>
                    <Money value={r.total_return_amount} />
                  </div>
                ))}
              </div>
            </Card>
          ) : null}
        </div>

        <div className="space-y-3">
          <Card>
            <h2 className="text-[13px] font-bold text-ink mb-2">Bill details</h2>
            <dl className="space-y-1.5 text-[12.5px]">
              <Detail label="Customer" value={sale.customer_name_snapshot} />
              <Detail label="Phone" value={sale.customer_phone_snapshot ?? '—'} />
              <Detail label="Format" value={sale.invoice_format === 'cash_memo' ? 'Simple cash memo' : 'Detailed invoice'} />
              <Detail label="Sale type" value={sale.sale_type} />
              <Detail label="Device" value={sale.device_id} />
              <Detail label="Idempotency key" value={<span className="mono text-[10.5px] break-all">{sale.idempotency_key}</span>} />
              <Detail label="Local reference" value={<span className="mono">{sale.local_receipt_ref}</span>} />
            </dl>
            {sale.notes ? <div className="mt-2 text-[12px] text-muted border-t border-line pt-2">Note: {sale.notes}</div> : null}
          </Card>

          {isOwner ? (
            <Card>
              <button
                className="w-full flex items-center justify-between text-[13px] font-bold text-ink"
                onClick={() => setShowCost((v) => !v)}
              >
                <span>Profit (owner only)</span>
                <span className="text-[11.5px] font-medium text-muted">{showCost ? 'Hide from screen' : 'Show'}</span>
              </button>
              {showCost ? (
              <div className="mt-2">
              {sale.has_provisional_cost ? (
                <div className="text-[12.5px] text-warning">
                  A purchase cost on this bill is provisional. Profit is not final until the real cost is entered in Purchases.
                </div>
              ) : sale.status !== 'posted' ? (
                <div className="text-[12.5px] text-muted">Not posted — no profit yet.</div>
              ) : (
                <dl className="space-y-1.5 text-[12.5px]">
                  <Detail label="Net sales" value={<Money value={sale.subtotal - sale.discount_total} />} />
                  <Detail label="COGS (FIFO lots)" value={<Money value={sale.total_cogs} />} />
                  <Detail label="Gross profit" value={<strong><Money value={sale.gross_profit} /></strong>} />
                </dl>
              )}
              {costLots.filter((c) => items.some((i) => i.id === c.sale_item_id)).length > 0 ? (
                <div className="mt-3 border-t border-line pt-2">
                  <div className="label">Lot consumption</div>
                  <div className="space-y-1 text-[11.5px] text-muted">
                    {costLots
                      .filter((c) => items.some((i) => i.id === c.sale_item_id))
                      .map((c) => (
                        <div key={c.id} className="flex justify-between gap-2">
                          <span className="mono truncate">{c.stock_lot_id ? c.stock_lot_id.slice(0, 8) : 'no lot (override)'}</span>
                          <span>{formatNum(c.qty_consumed, 3)} @ ₹{formatNum(c.unit_cost_at_sale)} {c.is_provisional ? '· provisional' : ''}</span>
                        </div>
                      ))}
                  </div>
                </div>
              ) : null}
              </div>
              ) : (
                <p className="text-[11.5px] text-muted mt-1.5">
                  What you paid for these goods stays hidden while the counter or the customer can see the screen.
                </p>
              )}
            </Card>
          ) : (
            <Card>
              <h2 className="text-[13px] font-bold text-ink mb-1">Note</h2>
              <p className="text-[12.5px] text-muted">
                Cost and profit are visible to the owner only. Posted bills cannot be edited by anyone — use Return / cancel to
                make a linked correction.
              </p>
            </Card>
          )}
        </div>
      </div>

      <Modal open={returnOpen} onClose={() => setReturnOpen(false)} title="Return or cancel items" width={640}>
        <div className="space-y-3">
          <div className="text-[12px] text-muted">
            The original bill stays permanent. Returned goods are inspected into <strong>sellable</strong> or{' '}
            <strong>damaged</strong> stock, and any refund or credit is recorded as its own entry with an audit trail.
          </div>
          <div className="border border-line rounded-[3px] overflow-hidden">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Item</th>
                  <th className="th text-right">Sold</th>
                  <th className="th text-right">Returnable</th>
                  <th className="th">Return qty</th>
                  <th className="th">Inspection</th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => {
                  const already = alreadyReturnedByItem.get(i.id) ?? 0
                  const remaining = i.qty - already
                  const state = returnQty[i.id] ?? { qty: 0, inspection: 'sellable' as const }
                  return (
                    <tr key={i.id}>
                      <td className="td">
                        <div className="font-semibold">{i.product_name_snapshot}</div>
                        <div className="text-[11px] text-muted">{i.size_display_snapshot}</div>
                      </td>
                      <td className="td text-right">{formatNum(i.qty, 3)}</td>
                      <td className="td text-right">{formatNum(remaining, 3)}</td>
                      <td className="td">
                        <input
                          type="number"
                          min={0}
                          max={remaining}
                          step="any"
                          className="field !py-1"
                          value={state.qty || ''}
                          onChange={(e) =>
                            setReturnQty((r) => ({
                              ...r,
                              [i.id]: { ...state, qty: Math.min(Number(e.target.value) || 0, remaining) },
                            }))
                          }
                        />
                      </td>
                      <td className="td">
                        <select
                          className="field !py-1"
                          value={state.inspection}
                          onChange={(e) => setReturnQty((r) => ({ ...r, [i.id]: { ...state, inspection: e.target.value as 'sellable' | 'damaged' } }))}
                        >
                          <option value="sellable">Sellable</option>
                          <option value="damaged">Damaged</option>
                        </select>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Reason</label>
              <input className="field" value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="Size not right, torn edge…" />
            </div>
            <div>
              <label className="label">Settlement</label>
              <select className="field" value={settlement} onChange={(e) => setSettlement(e.target.value as typeof settlement)}>
                <option value="cash_refund">Cash refund</option>
                <option value="upi_refund">UPI refund</option>
                <option value="bank_refund">Bank refund</option>
                <option value="customer_credit">Customer credit (adjust later)</option>
              </select>
            </div>
          </div>
          <label className="flex items-center gap-2 text-[12px] text-muted">
            <input type="checkbox" checked={cancellation} onChange={(e) => setCancellation(e.target.checked)} />
            Full cancellation — marks the bill as reversed (linked to this return, original numbers kept)
          </label>
          <ErrorNote message={error} />
          {staff.role === 'employee' ? (
            <div className="text-[11.5px] text-muted">As an employee this saves a request. The owner approves before stock or money moves.</div>
          ) : null}
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setReturnOpen(false)}>Cancel</button>
            <button className="btn btn-accent" disabled={busy} onClick={() => void submitReturn()}>
              {busy ? 'Posting…' : staff.role === 'employee' ? 'Send request' : 'Post return'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

function Detail({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted shrink-0">{label}</dt>
      <dd className="text-right font-medium text-ink min-w-0">{value}</dd>
    </div>
  )
}
