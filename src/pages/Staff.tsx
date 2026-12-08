import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Modal, ErrorNote, Tabs, ConfirmButton, Modal as M } from '../components/ui'
import { formatNum, money } from '../lib/sizeAndUnits'
import {
  createStaff,
  updateStaffLimits,
  setStaffActive,
  assignStaffCounter,
  removeStaffCounter,
} from '../services/catalog'
import { approveRequestedReturn, rejectRequestedReturn } from '../services/sales'
import { approveHeldSale, rejectHeldSale } from '../services/sales'

type Tab = 'staff' | 'approvals' | 'activity'

export function Staff() {
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'
  const [tab, setTab] = useState<Tab>('staff')
  const pendingApprovals = useLiveQuery(() => db.approval_requests.where('status').equals('pending').count(), [], 0)

  if (!isOwner) {
    return (
      <div>
        <PageHeader title="Staff & Approvals" />
        <Card>
          <EmptyState title="Owner only" body="Employees and approval decisions are managed by the owner account." />
        </Card>
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Staff & Approvals"
        subtitle="Add the people who work at your counter. They get their own PIN and see only their counter — never your cost or profit."
      />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'staff', label: 'Employees' },
          { id: 'approvals', label: 'Approvals', count: pendingApprovals },
          { id: 'activity', label: 'Audit log' },
        ]}
      />
      {tab === 'staff' ? <StaffList /> : null}
      {tab === 'approvals' ? <Approvals /> : null}
      {tab === 'activity' ? <Activity /> : null}
    </div>
  )
}

function StaffList() {
  const owner = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const [open, setOpen] = useState(false)
  const [limitsFor, setLimitsFor] = useState<string | null>(null)
  const [assignmentsFor, setAssignmentsFor] = useState<string | null>(null)

  const rows = useLiveQuery(async () => {
    const staff = await db.staff_members.toArray()
    const limits = new Map((await db.staff_limits.toArray()).map((l) => [l.staff_id, l]))
    const assignments = await db.staff_counter_assignments.toArray()
    const locations = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    const sessions = await db.cash_sessions.toArray()
    return staff.map((s) => ({
      staff: s,
      limits: limits.get(s.id) ?? null,
      counters: assignments.filter((a) => a.staff_id === s.id).map((a) => ({ id: a.location_id, name: locations.get(a.location_id) ?? '', primary: a.is_primary })),
      cashDiff: money(
        sessions.filter((x) => x.staff_id === s.id && x.status === 'closed').reduce((sum, x) => sum + (x.cash_difference ?? 0), 0)
      ),
    }))
  }, [], [])

  return (
    <>
      <div className="flex justify-end mb-2">
        <button className="btn btn-primary" onClick={() => setOpen(true)}>+ Add employee</button>
      </div>
      <Card padded={false}>
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr>
                <th className="th">Employee</th>
                <th className="th">Role</th>
                <th className="th">Counters</th>
                <th className="th">Limits</th>
                <th className="th">Cash difference</th>
                <th className="th">Status</th>
                <th className="th" />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ staff, limits, counters, cashDiff }) => (
                <tr key={staff.id}>
                  <td className="td">
                    <div className="font-semibold">{staff.full_name}</div>
                    <div className="text-[11px] text-muted">{staff.phone ?? 'No phone'} · PIN {staff.pin_code ? '••••' : 'not set'}</div>
                  </td>
                  <td className="td">
                    <Badge tone={staff.role === 'owner' ? 'accent' : 'navy'}>{staff.role === 'owner' ? 'Owner' : 'Counter employee'}</Badge>
                  </td>
                  <td className="td">
                    {counters.length ? (
                      counters.map((c) => c.name).join(', ')
                    ) : (
                      <span className="text-warning">None yet — tick one to let them bill</span>
                    )}
                  </td>
                  <td className="td text-muted">
                    {staff.role === 'owner' ? (
                      'Full access'
                    ) : limits ? (
                      <>
                        price ≥ {100 - limits.max_price_floor_percent}% of suggested · discount ≤ {limits.max_discount_percent}%
                        <div className="text-[11px]">
                          {limits.allow_credit_sale ? 'Credit allowed' : 'No credit'} · {limits.allow_return_approval ? 'Return approvals' : 'Requests only'}
                        </div>
                      </>
                    ) : (
                      'No limits set (everything requires approval)'
                    )}
                  </td>
                  <td className="td text-right"><span className={cashDiff === 0 ? 'text-success' : 'text-danger'}><Money value={cashDiff} /></span></td>
                  <td className="td">{staff.is_active ? <Badge tone="success">Active</Badge> : <Badge tone="danger">Disabled</Badge>}</td>
                  <td className="td text-right whitespace-nowrap">
                    {staff.role !== 'owner' ? (
                      <>
                        <button className="btn-ghost btn !text-[11.5px]" onClick={() => setLimitsFor(staff.id)}>Limits</button>
                        <button className="btn-ghost btn !text-[11.5px]" onClick={() => setAssignmentsFor(staff.id)}>Counters</button>
                        <button
                          className="btn-ghost btn !text-[11.5px]"
                          onClick={() => {
                            void (async () => {
                              try {
                                await setStaffActive(staff.id, !staff.is_active, owner)
                                toast('success', staff.is_active ? 'Employee disabled. Past records stay intact.' : 'Employee re-enabled.')
                              } catch (err) {
                                toast('error', err instanceof Error ? err.message : 'Could not change status.')
                              }
                            })()
                          }}
                        >
                          {staff.is_active ? 'Disable' : 'Enable'}
                        </button>
                      </>
                    ) : (
                      <span className="text-[11px] text-muted">Protected account</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <AddStaffModal open={open} onClose={() => setOpen(false)} />

      {limitsFor ? <LimitsModal staffId={limitsFor} onClose={() => setLimitsFor(null)} /> : null}
      {assignmentsFor ? <AssignmentsModal staffId={assignmentsFor} onClose={() => setAssignmentsFor(null)} /> : null}
    </>
  )
}

function AddStaffModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const owner = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const locations = useLiveQuery(() => db.locations.toArray(), [], [])
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [pin, setPin] = useState('')
  const [locationIds, setLocationIds] = useState<string[]>([])
  const [maxDiscount, setMaxDiscount] = useState('0')
  const [floorPercent, setFloorPercent] = useState('0')
  const [allowCredit, setAllowCredit] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <Modal open={open} onClose={onClose} title="Add counter employee" width={520}>
      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">Full name</label>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label className="label">Phone (optional)</label>
            <input className="field" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
          <div>
            <label className="label">4-digit PIN (used for quick switch)</label>
            <input className="field" inputMode="numeric" maxLength={4} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
          </div>
          <div>
            <label className="label">Max discount %</label>
            <input className="field" type="number" min={0} value={maxDiscount} onChange={(e) => setMaxDiscount(e.target.value)} />
          </div>
          <div>
            <label className="label">Max % below suggested price</label>
            <input className="field" type="number" min={0} value={floorPercent} onChange={(e) => setFloorPercent(e.target.value)} />
          </div>
          <label className="flex items-end gap-2 text-[12.5px] pb-1">
            <input type="checkbox" checked={allowCredit} onChange={(e) => setAllowCredit(e.target.checked)} />
            Allow credit / part-paid sales
          </label>
        </div>
        <div>
          <label className="label">Which counter do they work at?</label>
          <div className="text-[11px] text-muted mb-1.5">
            Tick at least one, or they will not be able to open any counter.
          </div>
          <div className="border border-line rounded-[3px] divide-y divide-[#eceff2]">
            {locations.map((l) => (
              <label key={l.id} className="flex items-center gap-2 px-3 py-1.5 text-[12.5px]">
                <input
                  type="checkbox"
                  checked={locationIds.includes(l.id)}
                  onChange={(e) =>
                    setLocationIds((ids) => (e.target.checked ? [...ids, l.id] : ids.filter((x) => x !== l.id)))
                  }
                />
                {l.name} <span className="text-muted">({l.stock_mode === 'shared_pool' ? 'shared stock' : 'own stock'})</span>
              </label>
            ))}
          </div>
        </div>
        <div className="text-[11px] text-muted">
          They will see only their own counter, and never see what you paid, your margin or your profit. They cannot edit a
          posted bill or change settings. A bill below your price floor or above their discount limit waits for your approval.
        </div>
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void (async () => {
                setError(null)
                setBusy(true)
                try {
                  await createStaff(
                    {
                      full_name: name,
                      role: 'employee',
                      pin_code: pin,
                      phone: phone || undefined,
                      location_ids: locationIds,
                      max_discount_percent: Number(maxDiscount) || 0,
                      max_price_floor_percent: Number(floorPercent) || 0,
                      allow_credit_sale: allowCredit,
                    },
                    owner
                  )
                  toast('success', 'Employee added. They can now use the PIN switch at their counters.')
                  onClose()
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not add the employee.')
                } finally {
                  setBusy(false)
                }
              })()
            }}
          >
            Add employee
          </button>
        </div>
      </div>
    </Modal>
  )
}

function LimitsModal({ staffId, onClose }: { staffId: string; onClose: () => void }) {
  const owner = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const existing = useLiveQuery(async () => (await db.staff_limits.where('staff_id').equals(staffId).first()) ?? null, [staffId], null)
  const staff = useLiveQuery(() => db.staff_members.get(staffId), [staffId], undefined)
  const [discount, setDiscount] = useState(existing ? String(existing.max_discount_percent) : '0')
  const [floor, setFloor] = useState(existing ? String(existing.max_price_floor_percent) : '0')
  const [credit, setCredit] = useState(existing?.allow_credit_sale ?? false)
  const [returnApprove, setReturnApprove] = useState(existing?.allow_return_approval ?? false)
  // '' means "follow the shop default"
  const [profitMode, setProfitMode] = useState<'follow' | 'manual' | 'percent'>(
    existing?.counter_profit_mode ?? 'follow'
  )
  const [profitPercent, setProfitPercent] = useState(
    existing?.counter_profit_percent === null || existing?.counter_profit_percent === undefined
      ? '40'
      : String(existing.counter_profit_percent)
  )
  const [busy, setBusy] = useState(false)

  return (
    <Modal open onClose={onClose} title={`Limits · ${staff?.full_name ?? ''}`} width={440}>
      <div className="space-y-2">
        <div>
          <label className="label">Max bill discount %</label>
          <input className="field" type="number" min={0} value={discount} onChange={(e) => setDiscount(e.target.value)} />
        </div>
        <div>
          <label className="label">Max % below suggested price</label>
          <input className="field" type="number" min={0} value={floor} onChange={(e) => setFloor(e.target.value)} />
          <div className="text-[11px] text-muted mt-1">Anything below this floor is held for your approval before it posts.</div>
        </div>
        <label className="flex items-center gap-2 text-[12.5px]">
          <input type="checkbox" checked={credit} onChange={(e) => setCredit(e.target.checked)} /> Allow credit / part-paid sales
        </label>
        <label className="flex items-center gap-2 text-[12.5px]">
          <input type="checkbox" checked={returnApprove} onChange={(e) => setReturnApprove(e.target.checked)} /> Allow return approvals (optional)
        </label>

        <div className="border-t border-line pt-2 mt-1">
          <label className="label">His counter profit</label>
          <select
            className="field"
            value={profitMode}
            onChange={(e) => setProfitMode(e.target.value as 'follow' | 'manual' | 'percent')}
          >
            <option value="follow">Same as the shop default</option>
            <option value="manual">He writes his own profit</option>
            <option value="percent">A share of what he sold</option>
          </select>
          {profitMode === 'percent' ? (
            <>
              <label className="label mt-2">His share %</label>
              <input
                className="field"
                type="number"
                min={0}
                max={100}
                value={profitPercent}
                onChange={(e) => setProfitPercent(e.target.value)}
              />
              <div className="text-[11px] text-muted mt-1">
                Sold ₹10,000 → he keeps ₹
                {Math.round((10000 * (Number(profitPercent) || 0)) / 100).toLocaleString('en-IN')} and pays the shop ₹
                {Math.round(10000 - (10000 * (Number(profitPercent) || 0)) / 100).toLocaleString('en-IN')}.
              </div>
            </>
          ) : null}
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void (async () => {
                setBusy(true)
                try {
                  await updateStaffLimits(
                    staffId,
                    {
                      max_discount_percent: Number(discount) || 0,
                      max_price_floor_percent: Number(floor) || 0,
                      allow_credit_sale: credit,
                      allow_return_approval: returnApprove,
                      counter_profit_mode: profitMode === 'follow' ? null : profitMode,
                      counter_profit_percent: profitMode === 'percent' ? Number(profitPercent) || 0 : null,
                    },
                    owner
                  )
                  toast('success', 'Limits updated. Changes are written to the audit log.')
                  onClose()
                } catch (err) {
                  toast('error', err instanceof Error ? err.message : 'Could not update limits.')
                } finally {
                  setBusy(false)
                }
              })()
            }}
          >
            Save limits
          </button>
        </div>
      </div>
    </Modal>
  )
}

function AssignmentsModal({ staffId, onClose }: { staffId: string; onClose: () => void }) {
  const owner = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const locations = useLiveQuery(() => db.locations.toArray(), [], [])
  const current = useLiveQuery(() => db.staff_counter_assignments.where('staff_id').equals(staffId).toArray(), [staffId], [])
  const staff = useLiveQuery(() => db.staff_members.get(staffId), [staffId], undefined)

  return (
    <Modal open onClose={onClose} title={`Counters · ${staff?.full_name ?? ''}`} width={460}>
      <div className="space-y-2">
        {locations.map((l) => {
          const assigned = current.find((c) => c.location_id === l.id)
          return (
            <label key={l.id} className="flex items-center justify-between gap-2 border border-line rounded-[3px] px-3 py-2 text-[12.5px]">
              <span>
                {l.name} <span className="text-muted">({l.stock_mode === 'shared_pool' ? 'shared stock' : 'own stock'})</span>
                {assigned?.is_primary ? <Badge tone="accent">Primary</Badge> : null}
              </span>
              <input
                type="checkbox"
                checked={!!assigned}
                onChange={(e) => {
                  void (async () => {
                    try {
                      if (e.target.checked) await assignStaffCounter(staffId, l.id, current.length === 0, owner)
                      else await removeStaffCounter(staffId, l.id, owner)
                      toast('success', 'Counter assignment updated.')
                    } catch (err) {
                      toast('error', err instanceof Error ? err.message : 'Could not update counters.')
                    }
                  })()
                }}
              />
            </label>
          )
        })}
      </div>
    </Modal>
  )
}

function Approvals() {
  const owner = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const approvals = useLiveQuery(async () => {
    const rows = await db.approval_requests.where('status').equals('pending').toArray()
    const staff = new Map((await db.staff_members.toArray()).map((s) => [s.id, s.full_name]))
    const locations = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
    const sales = new Map((await db.sales.toArray()).map((s) => [s.id, s]))
    return rows.map((r) => ({
      ...r,
      staff_name: staff.get(r.requested_by) ?? r.requested_by_name,
      location_name: locations.get(r.location_id) ?? '',
      sale: r.reference_type === 'sale' ? sales.get(r.reference_id) : undefined,
    }))
  }, [], [])
  const [rejectFor, setRejectFor] = useState<string | null>(null)
  const [rejectNotes, setRejectNotes] = useState('')
  const [busy, setBusy] = useState(false)

  return (
    <>
      {approvals.length === 0 ? (
        <Card>
          <EmptyState title="No approvals waiting" body="Bills or returns beyond an employee's limit appear here for your decision. Nothing posts until you decide." />
        </Card>
      ) : (
        <div className="space-y-3">
          {approvals.map((a) => (
            <Card key={a.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-bold text-ink capitalize">{a.request_type.replace('_', ' ')}</div>
                  <div className="text-[12px] text-ink mt-1">{a.reason}</div>
                  <div className="text-[11.5px] text-muted mt-1">
                    Requested by {a.staff_name} · {a.location_name} · {a.created_at.slice(0, 16).replace('T', ' ')}
                    {a.sale ? ` · Bill ${a.sale.invoice_number ?? a.sale.local_receipt_ref} · ${formatNum(a.sale.grand_total)}` : ''}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    className="btn btn-success"
                    disabled={busy}
                    onClick={() => {
                      void (async () => {
                        setBusy(true)
                        try {
                          if (a.request_type === 'return_cancellation') {
                            await approveRequestedReturn(a.reference_id, owner)
                          } else {
                            await approveHeldSale(a.id, owner)
                          }
                          toast('success', 'Approved and posted. Every approval is written to the audit log.')
                        } catch (err) {
                          toast('error', err instanceof Error ? err.message : 'Approval failed.')
                        } finally {
                          setBusy(false)
                        }
                      })()
                    }}
                  >
                    Approve
                  </button>
                  <ConfirmButton
                    title="Reject this request? Nothing will post."
                    onConfirm={() => {
                      void (async () => {
                        try {
                          if (a.request_type === 'return_cancellation') {
                            await rejectRequestedReturn(a.reference_id, owner, 'Rejected by owner')
                          } else {
                            await rejectHeldSale(a.id, owner, 'Rejected by owner')
                          }
                          toast('info', 'Request rejected.')
                        } catch (err) {
                          toast('error', err instanceof Error ? err.message : 'Rejection failed.')
                        }
                      })()
                    }}
                  >
                    Reject
                  </ConfirmButton>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      <M open={!!rejectFor} onClose={() => setRejectFor(null)} title="Reject request" width={420}>
        <div className="space-y-2">
          <label className="label">Notes for the record</label>
          <input className="field" value={rejectNotes} onChange={(e) => setRejectNotes(e.target.value)} />
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setRejectFor(null)}>Cancel</button>
            <button className="btn btn-danger" onClick={() => setRejectFor(null)}>Reject</button>
          </div>
        </div>
      </M>
    </>
  )
}

function Activity() {
  const logs = useLiveQuery(async () => {
    const rows = await db.audit_logs.orderBy('created_at').reverse().limit(200).toArray()
    return rows
  }, [], [])

  return (
    <Card padded={false}>
      <div className="px-4 py-2.5 border-b border-line text-[13px] font-bold text-ink">Audit log (most recent 200)</div>
      {logs.length === 0 ? (
        <EmptyState title="No activity yet" body="Prices, stock adjustments, returns, cancellations, approvals, cash closes and settings changes are all recorded." />
      ) : (
        <div className="divide-y divide-[#eceff2] max-h-[600px] overflow-y-auto">
          {logs.map((l) => (
            <div key={l.id} className="px-4 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="navy">{l.action}</Badge>
                <span className="font-semibold">{l.actor_name_snapshot}</span>
                <span className="text-muted">{l.created_at.slice(0, 16).replace('T', ' ')}</span>
                <span className="text-muted">· {l.entity_type}</span>
              </div>
              {l.reason ? <div className="text-[11.5px] text-muted mt-0.5">{l.reason}</div> : null}
              {l.new_values ? (
                <details className="text-[11px] text-muted">
                  <summary className="cursor-pointer">Details</summary>
                  <pre className="whitespace-pre-wrap break-all bg-panel p-2 mt-1 rounded-[2px]">{JSON.stringify(l.new_values, null, 1)}</pre>
                </details>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
