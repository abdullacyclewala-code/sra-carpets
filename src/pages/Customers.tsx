import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Modal, ErrorNote } from '../components/ui'
import { customerReport } from '../services/reports'
import { createCustomer, updateCustomer } from '../services/catalog'

export function Customers() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [edit, setEdit] = useState(false)
  const [form, setForm] = useState({ name: '', phone: '', address: '', city: '', customer_type: 'retail' as 'retail' | 'wholesale' | 'both', notes: '' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const rows = useLiveQuery(() => customerReport(), [], [])
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((r) => r.name.toLowerCase().includes(q) || (r.phone ?? '').includes(q))
  }, [rows, search])

  const detail = useLiveQuery(async () => {
    if (!selected) return null
    const customer = await db.customers.get(selected)
    if (!customer) return null
    const sales = (await db.sales.where('customer_id').equals(selected).toArray()).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    const payments = (await db.payments.where('customer_id').equals(selected).toArray()).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    const returns = (await db.sales_returns.where('customer_id').equals(selected).toArray()).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    const rules = await db.customer_price_rules.where('customer_id').equals(selected).toArray()
    return { customer, sales, payments, returns, rules }
  }, [selected], undefined)

  async function saveNew() {
    setError(null)
    setBusy(true)
    try {
      await createCustomer(form, staff)
      toast('success', 'Customer saved. Any missing details can be completed later.')
      setOpen(false)
      setForm({ name: '', phone: '', address: '', city: '', customer_type: 'retail', notes: '' })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the customer.')
    } finally {
      setBusy(false)
    }
  }

  async function saveEdit() {
    if (!selected) return
    setError(null)
    setBusy(true)
    try {
      await updateCustomer(selected, form, staff)
      toast('success', 'Customer profile updated.')
      setEdit(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the customer.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <PageHeader
        title="Customers"
        subtitle="Balances are derived from posted bills, receipts and returns — never edited by hand."
        actions={
          <>
            <Link to="/sales?tab=collect" className="btn btn-secondary">Collect payment</Link>
            <button className="btn btn-primary" onClick={() => setOpen(true)}>+ New customer</button>
          </>
        }
      />
      <div className="flex gap-2 mb-3">
        <input className="field max-w-xs" placeholder="Search by name or phone" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      <Card padded={false}>
        {filtered.length === 0 ? (
          <EmptyState title="No customers yet" body="Walk-in sales work without a profile. Add a customer when you need credit, history or a negotiated price rule." action={<button className="btn btn-primary" onClick={() => setOpen(true)}>Add customer</button>} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr>
                  <th className="th">Customer</th>
                  <th className="th">Phone</th>
                  <th className="th text-right">Lifetime purchases</th>
                  <th className="th">Last purchase</th>
                  <th className="th text-right">Outstanding</th>
                  <th className="th text-right">Advance</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => (
                  <tr key={c.customer_id} className="row-hover">
                    <td className="td">
                      <button className="text-left font-semibold text-navy hover:underline" onClick={() => setSelected(c.customer_id)}>
                        {c.name}
                      </button>{' '}
                      {c.is_walk_in ? <Badge tone="muted">Walk-in</Badge> : null}
                      {c.incomplete ? <Badge tone="warning">Incomplete</Badge> : null}
                    </td>
                    <td className="td">{c.phone ?? <span className="text-muted">—</span>}</td>
                    <td className="td text-right"><Money value={c.lifetime_purchases} /></td>
                    <td className="td">{c.last_purchase ?? <span className="text-muted">—</span>}</td>
                    <td className="td text-right">{c.outstanding > 0 ? <span className="text-warning font-semibold"><Money value={c.outstanding} /></span> : <Money value={0} />}</td>
                    <td className="td text-right">{c.advance > 0 ? <span className="text-success"><Money value={c.advance} /></span> : <span className="text-muted">—</span>}</td>
                    <td className="td text-right">
                      {!c.is_walk_in ? (
                        <Link className="btn-ghost btn !text-[11.5px]" to={`/sales/new?customer=${c.customer_id}`}>New sale</Link>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={open} onClose={() => setOpen(false)} title="New customer" width={480}>
        <div className="space-y-2">
          <div>
            <label className="label">Name</label>
            <input className="field" autoFocus value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Phone</label>
              <input className="field" inputMode="tel" value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
            </div>
            <div>
              <label className="label">Type</label>
              <select className="field" value={form.customer_type} onChange={(e) => setForm((f) => ({ ...f, customer_type: e.target.value as typeof form.customer_type }))}>
                <option value="retail">Retail</option>
                <option value="wholesale">Wholesale</option>
                <option value="both">Both</option>
              </select>
            </div>
          </div>
          <div>
            <label className="label">Address (optional)</label>
            <input className="field" value={form.address} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} />
          </div>
          <div>
            <label className="label">Notes (optional)</label>
            <input className="field" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
          </div>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2 pt-1">
            <button className="btn btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => void saveNew()}>Save customer</button>
          </div>
        </div>
      </Modal>

      <Modal open={!!selected} onClose={() => { setSelected(null); setEdit(false) }} title="Customer profile" width={720}>
        {detail ? (
          <div className="space-y-3">
            {edit ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="label">Name</label>
                    <input className="field" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
                  </div>
                  <div>
                    <label className="label">Phone</label>
                    <input className="field" value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
                  </div>
                </div>
                <div>
                  <label className="label">Address</label>
                  <input className="field" value={form.address} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} />
                </div>
                <div>
                  <label className="label">Notes</label>
                  <input className="field" value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
                </div>
                <ErrorNote message={error} />
                <div className="flex gap-2 justify-end">
                  <button className="btn btn-secondary" onClick={() => setEdit(false)}>Cancel</button>
                  <button className="btn btn-primary" disabled={busy} onClick={() => void saveEdit()}>Save changes</button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-[15px] font-bold text-navy">{detail.customer.name}</div>
                    <div className="text-[12px] text-muted">
                      {detail.customer.phone ?? 'No phone'} · {detail.customer.customer_type} ·{' '}
                      {detail.customer.is_profile_incomplete ? <Badge tone="warning">Profile incomplete</Badge> : <Badge tone="success">Complete</Badge>}
                    </div>
                    {detail.customer.address ? <div className="text-[12px] text-muted mt-0.5">{detail.customer.address}</div> : null}
                  </div>
                  {!detail.customer.is_walk_in ? (
                    <button
                      className="btn btn-secondary !py-1"
                      onClick={() => {
                        setForm({
                          name: detail.customer.name,
                          phone: detail.customer.phone ?? '',
                          address: detail.customer.address ?? '',
                          city: detail.customer.city ?? '',
                          customer_type: detail.customer.customer_type,
                          notes: detail.customer.notes ?? '',
                        })
                        setEdit(true)
                      }}
                    >
                      Edit profile
                    </button>
                  ) : null}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <MiniStat label="Lifetime purchases" value={<Money value={detail.sales.filter((s) => s.status === 'posted').reduce((s, x) => s + x.grand_total, 0)} />} />
                  <MiniStat label="Outstanding" value={<Money value={detail.sales.filter((s) => s.status === 'posted').reduce((s, x) => s + x.balance_due, 0)} />} />
                  <MiniStat label="Advance held" value={<Money value={detail.payments.filter((p) => !p.is_reversal).reduce((s, x) => s + x.unallocated_amount, 0)} />} />
                </div>

                <div>
                  <div className="label">Bills</div>
                  {detail.sales.length === 0 ? (
                    <div className="text-[12px] text-muted">No bills yet.</div>
                  ) : (
                    <div className="border border-line rounded-[3px] max-h-[180px] overflow-y-auto">
                      <table className="w-full text-[12px]">
                        <tbody>
                          {detail.sales.map((s) => (
                            <tr key={s.id} className="border-b border-[#eceff2] last:border-0">
                              <td className="td">
                                <Link to={`/sales/${s.id}`} className="text-navy font-semibold hover:underline" onClick={() => setSelected(null)}>
                                  {s.invoice_number ?? s.local_receipt_ref}
                                </Link>
                                <div className="text-[10.5px] text-muted">{s.sale_date}</div>
                              </td>
                              <td className="td text-right"><Money value={s.grand_total} /></td>
                              <td className="td text-right">{s.balance_due > 0 ? <span className="text-warning"><Money value={s.balance_due} /></span> : <span className="text-muted">Paid</span>}</td>
                              <td className="td">{s.status === 'posted' ? <Badge tone="success">posted</Badge> : <Badge tone="warning">{s.status}</Badge>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div>
                  <div className="label">Payments & receipts</div>
                  {detail.payments.length === 0 ? (
                    <div className="text-[12px] text-muted">No payments recorded.</div>
                  ) : (
                    <div className="border border-line rounded-[3px] max-h-[150px] overflow-y-auto">
                      <table className="w-full text-[12px]">
                        <tbody>
                          {detail.payments.map((p) => (
                            <tr key={p.id} className="border-b border-[#eceff2] last:border-0">
                              <td className="td">{p.payment_number} <span className="text-muted">· {p.payment_date}</span></td>
                              <td className="td capitalize">{p.payment_method === 'upi' ? `UPI · ${p.upi_app ?? ''}` : p.payment_method.replace('_', ' ')}</td>
                              <td className="td text-right"><Money value={p.amount} /></td>
                              <td className="td text-right">{p.unallocated_amount > 0 ? <Badge tone="success">Advance <Money value={p.unallocated_amount} /></Badge> : null}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {detail.returns.length > 0 ? (
                  <div>
                    <div className="label">Returns</div>
                    <div className="text-[12px] text-muted">
                      {detail.returns.map((r) => `${r.return_number} (${r.status})`).join(' · ')}
                    </div>
                  </div>
                ) : null}

                {detail.rules.length > 0 ? (
                  <div>
                    <div className="label">Negotiated price rules</div>
                    <div className="text-[12px] text-muted">
                      {detail.rules.map((r) => (r.agreed_price ? `Agreed ₹${r.agreed_price}` : `${r.discount_percent}% discount`)).join(' · ')}
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="py-6 text-center text-[12.5px] text-muted">Loading…</div>
        )}
      </Modal>
    </div>
  )
}

function MiniStat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="panel px-3 py-2">
      <div className="text-[10.5px] uppercase tracking-wide text-muted font-semibold">{label}</div>
      <div className="text-[14px] font-bold text-navy mt-0.5">{value}</div>
    </div>
  )
}
