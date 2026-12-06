import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, Money, EmptyState, Modal, ErrorNote, Tabs } from '../components/ui'
import { createCounterLocation, createStockPool } from '../services/catalog'
import { locationReport, todayRange, monthRange } from '../services/reports'

export function Locations() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const isOwner = staff.role === 'owner'
  const [tab, setTab] = useState<'locations' | 'pools'>('locations')
  const [addOpen, setAddOpen] = useState(false)
  const [poolOpen, setPoolOpen] = useState(false)
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [mode, setMode] = useState<'independent' | 'shared_pool'>('independent')
  const [poolId, setPoolId] = useState('')
  const [address, setAddress] = useState('')
  const [phone, setPhone] = useState('')
  const [poolName, setPoolName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const locations = useLiveQuery(async () => {
    const rows = await db.locations.toArray()
    const pools = new Map((await db.stock_pools.toArray()).map((p) => [p.id, p.name]))
    const assignments = await db.staff_counter_assignments.toArray()
    const staff = new Map((await db.staff_members.toArray()).map((s) => [s.id, s.full_name]))
    return rows.map((l) => ({
      ...l,
      pool_name: l.stock_pool_id ? pools.get(l.stock_pool_id) ?? '' : '',
      team: assignments.filter((a) => a.location_id === l.id).map((a) => staff.get(a.staff_id) ?? ''),
    }))
  }, [], [])

  const pools = useLiveQuery(async () => {
    const rows = await db.stock_pools.toArray()
    const locs = await db.locations.toArray()
    const balances = await db.stock_balances.toArray()
    return rows.map((p) => ({
      ...p,
      members: locs.filter((l) => l.stock_pool_id === p.id),
      variants: balances.filter((b) => b.holder_key === `pool:${p.id}` && b.sellable_qty > 0).length,
    }))
  }, [], [])

  const report = useLiveQuery(async () => {
    const today = todayRange()
    const month = monthRange()
    const [t, m] = await Promise.all([locationReport(today), locationReport(month)])
    return { today: t, month: m }
  }, [], { today: [], month: [] })

  if (!isOwner) {
    return (
      <div>
        <PageHeader title="Locations" />
        <Card>
          <EmptyState title="Owner only" body="Counters, pools and their performance are visible to the owner account only." />
        </Card>
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Locations & counters"
        subtitle="Every quantity belongs to a physical location or a defined shared pool. Shared stock is counted once."
        actions={
          <>
            <button className="btn btn-secondary" onClick={() => setPoolOpen(true)}>+ New shared pool</button>
            <button className="btn btn-primary" onClick={() => setAddOpen(true)}>+ New counter</button>
          </>
        }
      />
      <Tabs<'locations' | 'pools'> value={tab} onChange={setTab} tabs={[{ id: 'locations', label: 'Locations' }, { id: 'pools', label: 'Shared pools' }]} />

      {tab === 'locations' ? (
        <div className="space-y-3">
          {locations.map((l) => {
            const monthRow = report.month.find((r) => r.location_id === l.id)
            return (
              <Card key={l.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-[14px] font-bold text-navy">{l.name}</h3>
                      <Badge tone="navy">{l.code}</Badge>
                      <Badge tone={l.location_type === 'main_shop' ? 'accent' : 'muted'}>{l.location_type.replace('_', ' ')}</Badge>
                      <Badge tone={l.stock_mode === 'shared_pool' ? 'warning' : 'success'}>
                        {l.stock_mode === 'shared_pool' ? `Shared pool · ${l.pool_name}` : 'Independent stock'}
                      </Badge>
                      {!l.is_active ? <Badge tone="danger">Inactive</Badge> : null}
                    </div>
                    <div className="text-[11.5px] text-muted mt-1">
                      {l.address || 'No address'} {l.phone ? `· ${l.phone}` : ''}
                    </div>
                    <div className="text-[11.5px] text-muted">Team: {l.team.length ? l.team.join(', ') : 'Owner only'}</div>
                  </div>
                  <div className="grid grid-cols-3 gap-4 text-right">
                    <div>
                      <div className="stat-label">Today sales</div>
                      <div className="text-[13px] font-bold text-navy">
                        <Money value={report.today.find((r) => r.location_id === l.id)?.sales_total ?? 0} />
                      </div>
                    </div>
                    <div>
                      <div className="stat-label">Month sales</div>
                      <div className="text-[13px] font-bold text-navy"><Money value={monthRow?.sales_total ?? 0} /></div>
                    </div>
                    <div>
                      <div className="stat-label">Cash diff (month)</div>
                      <div className={`text-[13px] font-bold ${(monthRow?.cash_difference ?? 0) === 0 ? 'text-success' : 'text-danger'}`}>
                        <Money value={monthRow?.cash_difference ?? 0} />
                      </div>
                    </div>
                  </div>
                </div>
              </Card>
            )
          })}
        </div>
      ) : (
        <div className="space-y-3">
          {pools.length === 0 ? (
            <Card>
              <EmptyState
                title="No shared pools yet"
                body="A shared pool lets several counters draw from one quantity. Every sale still records the counter that made it, while stock is deducted once."
                action={<button className="btn btn-primary" onClick={() => setPoolOpen(true)}>Create a pool</button>}
              />
            </Card>
          ) : (
            pools.map((p) => (
              <Card key={p.id}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[14px] font-bold text-navy">{p.name}</h3>
                    <div className="text-[11.5px] text-muted">{p.description || 'Shared stock pool'} · {p.variants} variant(s) with stock</div>
                  </div>
                  <div className="text-[12px] text-muted">
                    Members: {p.members.length ? p.members.map((m) => m.name).join(', ') : 'none yet'}
                  </div>
                </div>
              </Card>
            ))
          )}
        </div>
      )}

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="New counter" width={480}>
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">Counter name</label>
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Dadar Counter" />
            </div>
            <div>
              <label className="label">Short code</label>
              <input className="field uppercase" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="DDR" maxLength={8} />
            </div>
          </div>
          <div>
            <label className="label">Stock mode</label>
            <select className="field" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="independent">Independent stock (receives its own transfers)</option>
              <option value="shared_pool">Draws on a shared stock pool</option>
            </select>
          </div>
          {mode === 'shared_pool' ? (
            <div>
              <label className="label">Shared pool</label>
              <select className="field" value={poolId} onChange={(e) => setPoolId(e.target.value)}>
                <option value="">Choose a pool…</option>
                {pools.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          ) : null}
          <div>
            <label className="label">Address (optional)</label>
            <input className="field" value={address} onChange={(e) => setAddress(e.target.value)} />
          </div>
          <div>
            <label className="label">Phone (optional)</label>
            <input className="field" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
          <div className="text-[11px] text-muted">
            A cash drawer, UPI and bank account are created automatically for this counter. UPI and bank accounts still need to be
            matched to the real accounts when reconciling statements.
          </div>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setAddOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                void (async () => {
                  setError(null)
                  setBusy(true)
                  try {
                    await createCounterLocation({ name, code, stock_mode: mode, stock_pool_id: mode === 'shared_pool' ? poolId : null, address, phone }, staff)
                    toast('success', 'Counter created with its own cash drawer account.')
                    setAddOpen(false)
                    setName('')
                    setCode('')
                    setAddress('')
                    setPhone('')
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Could not create the counter.')
                  } finally {
                    setBusy(false)
                  }
                })()
              }}
            >
              Create counter
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={poolOpen} onClose={() => setPoolOpen(false)} title="New shared stock pool" width={420}>
        <div className="space-y-2">
          <div>
            <label className="label">Pool name</label>
            <input className="field" value={poolName} onChange={(e) => setPoolName(e.target.value)} placeholder="e.g. Counter Pool" />
          </div>
          <div className="text-[11px] text-muted">
            Stock received into the pool is deducted once when any member counter sells it. Sales are still attributed to the
            selling counter.
          </div>
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setPoolOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              onClick={() => {
                void (async () => {
                  try {
                    await createStockPool({ name: poolName }, staff)
                    toast('success', 'Pool created. Assign counters to it when creating them.')
                    setPoolOpen(false)
                    setPoolName('')
                  } catch (err) {
                    toast('error', err instanceof Error ? err.message : 'Could not create pool.')
                  }
                })()
              }}
            >
              Create pool
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}
