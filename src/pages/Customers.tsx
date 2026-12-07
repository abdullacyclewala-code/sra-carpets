import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { Search, UserPlus, Phone, X, Users, ChevronRight } from 'lucide-react'
import { clsx } from 'clsx'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { createCustomer } from '../services/catalog'

/**
 * Parties.
 *
 * Everyone the shop sells to, with what they owe right on the card. Adding one
 * takes two fields — name and phone — because that is all a counter has time
 * for when a new customer walks in.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function Customers() {
  const staff = useAppStore((s) => s.currentStaff)
  const toast = useAppStore((s) => s.toast)

  const [search, setSearch] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [type, setType] = useState<'retail' | 'wholesale'>('retail')
  const [busy, setBusy] = useState(false)

  const parties = useLiveQuery(async () => {
    const [customers, sales] = await Promise.all([
      db.customers.filter((c) => c.is_active && !c.is_walk_in).toArray(),
      db.sales.where('status').equals('posted').toArray(),
    ])
    const owing = new Map<string, number>()
    const bills = new Map<string, number>()
    for (const s of sales) {
      if ((s.balance_due ?? 0) > 0.004) owing.set(s.customer_id, (owing.get(s.customer_id) ?? 0) + s.balance_due)
      bills.set(s.customer_id, (bills.get(s.customer_id) ?? 0) + 1)
    }
    return customers
      .map((c) => ({
        ...c,
        outstanding: owing.get(c.id) ?? 0,
        billCount: bills.get(c.id) ?? 0,
      }))
      .sort((a, b) => b.outstanding - a.outstanding || a.name.localeCompare(b.name))
  }, [], [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return parties ?? []
    return (parties ?? []).filter(
      (p) => p.name.toLowerCase().includes(q) || (p.phone ?? '').includes(q)
    )
  }, [parties, search])

  async function save() {
    if (!staff) return
    if (!name.trim()) {
      toast('warning', 'Enter a name.')
      return
    }
    setBusy(true)
    try {
      await createCustomer(
        {
          name: name.trim(),
          phone: phone.trim(),
          customer_type: type,
        },
        staff
      )
      toast('success', `${name.trim()} added.`)
      setAddOpen(false)
      setName('')
      setPhone('')
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not add this party.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-[860px] mx-auto">
      <div className="flex items-start justify-between mb-3">
        <div>
          <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Parties</h1>
          <div className="text-[12px] text-muted">{filtered.length} customer(s)</div>
        </div>
        <button className="btn btn-primary !min-h-0 !py-2.5 !px-4 text-[13.5px]" onClick={() => setAddOpen(true)}>
          <UserPlus size={15} /> Add
        </button>
      </div>

      <div className="relative mb-3">
        <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          className="field field-icon"
          placeholder="Search name or phone"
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

      {(parties ?? []).length === 0 ? (
        <div className="card p-10 text-center">
          <Users size={27} className="text-muted mx-auto mb-2.5" />
          <div className="text-[15px] font-semibold text-ink">No parties yet</div>
          <div className="text-[12.5px] text-muted mt-1 max-w-[290px] mx-auto">
            Add the regulars first. Their credit and payment history stays attached to them.
          </div>
          <button className="btn btn-primary mt-4" onClick={() => setAddOpen(true)}>
            <UserPlus size={16} /> Add a party
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="card p-8 text-center text-[13px] text-muted">Nothing matched “{search}”.</div>
      ) : (
        <div className="card overflow-hidden divide-y divide-line">
          {filtered.map((p) => (
            <div key={p.id} className="px-4 py-3 flex items-center gap-3">
              <div
                className={clsx(
                  'w-10 h-10 rounded-full flex items-center justify-center text-[12.5px] font-bold shrink-0',
                  p.outstanding > 0.004 ? 'bg-warning/15 text-warning' : 'bg-accent/15 text-accent'
                )}
              >
                {p.name.slice(0, 2).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-ink truncate leading-tight">{p.name}</div>
                <div className="text-[11px] text-muted mt-0.5 flex items-center gap-2">
                  {p.phone ? (
                    <a href={`tel:${p.phone}`} className="inline-flex items-center gap-1 text-accent">
                      <Phone size={10} /> {p.phone}
                    </a>
                  ) : (
                    <span>No phone</span>
                  )}
                  <span className="text-muted/50">·</span>
                  <span className="capitalize">{p.customer_type}</span>
                </div>
              </div>
              <div className="text-right shrink-0">
                {p.outstanding > 0.004 ? (
                  <>
                    <div className="text-[14px] font-bold text-warning mono leading-tight">{rupee(p.outstanding)}</div>
                    <div className="text-[10px] text-muted">owed</div>
                  </>
                ) : (
                  <>
                    <div className="text-[13px] font-semibold text-ink mono">{p.billCount}</div>
                    <div className="text-[10px] text-muted">bill(s)</div>
                  </>
                )}
              </div>
              {p.outstanding > 0.004 ? (
                <Link to="/credit" className="text-muted shrink-0" aria-label="Open credit book">
                  <ChevronRight size={17} />
                </Link>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {/* add party */}
      {addOpen ? (
        <div className="fixed inset-0 z-50">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={() => setAddOpen(false)} />
          <div className="absolute bottom-0 inset-x-0 bg-navy-deep rounded-t-3xl border-t border-line p-4 safe-bottom">
            <div className="flex items-start justify-between mb-3">
              <div>
                <div className="text-[16px] font-bold text-ink">Add a party</div>
                <div className="text-[11.5px] text-muted">Name and phone is enough</div>
              </div>
              <button onClick={() => setAddOpen(false)} className="text-muted" aria-label="Close">
                <X size={19} />
              </button>
            </div>

            <div className="space-y-2.5">
              <input
                className="field"
                placeholder="Name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
              />
              <input
                className="field"
                placeholder="Phone (optional)"
                inputMode="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value.replace(/[^\d+]/g, ''))}
              />
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { key: 'retail', label: 'Retail' },
                    { key: 'wholesale', label: 'Wholesale' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.key}
                    onClick={() => setType(t.key)}
                    className={clsx(
                      'rounded-xl py-2.5 text-[13px] font-semibold border transition',
                      type === t.key ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted'
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <button className="btn btn-primary w-full !min-h-[50px] mt-4" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save party'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
