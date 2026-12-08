import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, EmptyState, Tabs, ErrorNote } from '../components/ui'
import { isCloudConfigured, supabaseConfig, connectionReason, isDeviceOnline } from '../lib/network'
import { runSync } from '../services/syncEngine'
import { exportBackup, downloadBackup, restoreBackup } from '../services/backup'
import { CloudSignIn } from '../components/CloudSignIn'
import { eraseDevice, localFootprint, pendingCount } from '../services/deviceReset'

type Tab = 'outbox' | 'conflicts' | 'device' | 'recovery'

export function SyncPage() {
  const [tab, setTab] = useState<Tab>('outbox')
  const toast = useAppStore((s) => s.toast)
  const online = useAppStore((s) => s.online)
  const simulatedOffline = useAppStore((s) => s.simulatedOffline)
  const setSimulatedOffline = useAppStore((s) => s.setSimulatedOffline)
  const [syncing, setSyncing] = useState(false)
  const [summary, setSummary] = useState<{ processed: number; synced: number; failed: number; conflicts: number; remaining: number } | null>(null)

  const outbox = useLiveQuery(async () => {
    const rows = await db.sync_outbox.orderBy('sequence_num').reverse().toArray()
    return rows.slice(0, 200)
  }, [], [])
  const counts = useLiveQuery(async () => {
    const all = await db.sync_outbox.toArray()
    return {
      pending: all.filter((o) => o.status === 'pending' || o.status === 'processing').length,
      synced: all.filter((o) => o.status === 'synced').length,
      failed: all.filter((o) => o.status === 'failed').length,
      conflict: all.filter((o) => o.status === 'conflict').length,
    }
  }, [], { pending: 0, synced: 0, failed: 0, conflict: 0 })
  const conflicts = useLiveQuery(() => db.sync_conflicts.orderBy('created_at').reverse().toArray(), [], [])
  const device = useLiveQuery(async () => {
    const code = await db.app_meta.get('device_code')
    const last = await db.app_meta.get('last_sync_at')
    return {
      code: typeof code?.value === 'string' ? code.value : 'unknown',
      lastSync: typeof last?.value === 'string' ? last.value : null,
    }
  }, [], { code: '', lastSync: null })
  const config = supabaseConfig()

  return (
    <div>
      <PageHeader
        title="Sync & Conflicts"
        subtitle="Every record is saved on this device first. Sync happens in dependency order, retries safely and never silently overwrites."
        actions={
          <button
            className="btn btn-primary"
            disabled={syncing}
            onClick={() => {
              void (async () => {
                setSyncing(true)
                try {
                  const res = await runSync()
                  setSummary(res)
                  if (!isCloudConfigured()) {
                    toast('info', 'No cloud project connected. Records stay safe on this device — connect Supabase in Settings.')
                  } else if (res.synced > 0 || (res.pulled ?? 0) > 0) {
                    const bits: string[] = []
                    if (res.synced > 0) bits.push(`sent ${res.synced}`)
                    if ((res.pulled ?? 0) > 0) bits.push(`received ${res.pulled}`)
                    toast('success', `Sync complete — ${bits.join(', ')} record(s).`)
                  } else if (res.conflicts > 0) {
                    toast('warning', `${res.conflicts} conflict(s) need review.`)
                  } else {
                    toast('info', res.remaining > 0 ? `${res.remaining} record(s) still waiting (sign in required).` : 'Everything is up to date.')
                  }
                } catch (err) {
                  toast('error', err instanceof Error ? err.message : 'Sync failed — records remain saved locally.')
                } finally {
                  setSyncing(false)
                }
              })()
            }}
          >
            {syncing ? 'Syncing…' : 'Sync now'}
          </button>
        }
      />

      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'outbox', label: 'Outbox', count: counts.pending + counts.failed },
          { id: 'conflicts', label: 'Conflict queue', count: conflicts.filter((c) => c.resolution_status === 'needs_review').length },
          { id: 'device', label: 'Device & connection' },
          { id: 'recovery', label: 'Recovery & backup' },
        ]}
      />

      {tab === 'outbox' ? (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
            <Card><div className="stat-label">Waiting</div><div className="stat-value text-warning">{counts.pending}</div></Card>
            <Card><div className="stat-label">Synced</div><div className="stat-value text-success">{counts.synced}</div></Card>
            <Card><div className="stat-label">Failed (retry safely)</div><div className="stat-value text-danger">{counts.failed}</div></Card>
            <Card><div className="stat-label">Conflicts</div><div className="stat-value text-danger">{counts.conflict}</div></Card>
          </div>
          {summary ? (
            <div className="mb-3 text-[12px] text-muted">
              Last run: processed {summary.processed}, synced {summary.synced}, failed {summary.failed}, conflicts {summary.conflicts}, remaining {summary.remaining}.
            </div>
          ) : null}
          <Card padded={false}>
            {outbox.length === 0 ? (
              <EmptyState title="Outbox is empty" body="Every posted transaction queues here with its dependency tier, idempotency key and retry state." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="th">#</th>
                      <th className="th">Action</th>
                      <th className="th">Tier</th>
                      <th className="th">Idempotency key</th>
                      <th className="th">Device</th>
                      <th className="th">Created</th>
                      <th className="th">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {outbox.map((o) => (
                      <tr key={o.id} className="row-hover">
                        <td className="td text-muted">{o.sequence_num}</td>
                        <td className="td font-medium">{o.action_type}</td>
                        <td className="td">
                          {o.dependency_tier === 1 ? 'Master' : o.dependency_tier === 2 ? 'Purchases & stock' : o.dependency_tier === 3 ? 'Sales & payments' : 'Summaries'}
                        </td>
                        <td className="td mono text-[10.5px] text-muted max-w-[220px] truncate">{o.idempotency_key}</td>
                        <td className="td text-muted">{o.device_code}</td>
                        <td className="td text-muted">{o.local_created_at.slice(0, 16).replace('T', ' ')}</td>
                        <td className="td">
                          <Badge tone={o.status === 'synced' ? 'success' : o.status === 'conflict' ? 'danger' : o.status === 'failed' ? 'danger' : 'warning'}>
                            {o.status}
                          </Badge>
                          {o.error_message ? <div className="text-[10.5px] text-danger mt-0.5 max-w-[200px]">{o.error_message}</div> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : null}

      {tab === 'conflicts' ? (
        <Card padded={false}>
          {conflicts.length === 0 ? (
            <EmptyState title="No conflicts" body="If two devices sell the same unallocated stock, the server rejects the second bill here for review — it is never silently overwritten." />
          ) : (
            <div className="divide-y divide-[#eceff2]">
              {conflicts.map((c) => (
                <div key={c.id} className="px-4 py-3 text-[12.5px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold capitalize">{c.conflict_type.replace('_', ' ')} · {c.entity_type}</div>
                      <div className="text-[11.5px] text-muted">{c.device_code} · {c.created_at.slice(0, 16).replace('T', ' ')}</div>
                    </div>
                    <Badge tone={c.resolution_status === 'needs_review' ? 'danger' : c.resolution_status === 'resolved' ? 'success' : 'warning'}>
                      {c.resolution_status.replace('_', ' ')}
                    </Badge>
                  </div>
                  {c.server_state ? (
                    <div className="text-[11.5px] text-muted mt-1">Server: {JSON.stringify(c.server_state)}</div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </Card>
      ) : null}

      {tab === 'device' ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <Card>
            <h2 className="text-[13px] font-bold text-ink mb-2">This device</h2>
            <div className="space-y-1.5 text-[12.5px]">
              <div className="flex justify-between"><span className="text-muted">Device code</span><span className="mono">{device.code}</span></div>
              <div className="flex justify-between">
                <span className="text-muted">Connection</span>
                <span>{online && !simulatedOffline ? <Badge tone="success">Internet available</Badge> : <Badge tone="warning">No internet</Badge>}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted">Bill numbering</span>
                <span>
                  {isDeviceOnline() && !simulatedOffline ? (
                    <Badge tone="success">Permanent numbers on this device</Badge>
                  ) : (
                    <Badge tone="warning">Local reference, permanent number on sync</Badge>
                  )}
                </span>
              </div>
              <div className="flex justify-between"><span className="text-muted">Last sync</span><span>{device.lastSync ? device.lastSync.slice(0, 16).replace('T', ' ') : 'Never'}</span></div>
              <div className="flex justify-between"><span className="text-muted">Cloud project</span><span>{config ? <Badge tone="success">Configured</Badge> : <Badge tone="muted">Not connected</Badge>}</span></div>
            </div>
            <p className="text-[11.5px] text-muted mt-2">{connectionReason()}</p>
            <div className="mt-3 border-t border-line pt-2">
              <label className="flex items-center gap-2 text-[12.5px]">
                <input type="checkbox" checked={simulatedOffline} onChange={(e) => setSimulatedOffline(e.target.checked)} />
                Simulate offline mode (test that bills still post and queue locally)
              </label>
              <p className="text-[11px] text-muted mt-1">
                When offline, bills get a local receipt reference. On sync, the permanent invoice number is assigned and the local
                reference is kept alongside it. Numbers are never reused or silently skipped.
              </p>
            </div>
          </Card>
          <Card>
            <h2 className="text-[13px] font-bold text-ink mb-2">Cloud connection</h2>
            {config ? (
              <div className="space-y-2">
                <div className="text-[12.5px] space-y-1">
                  <div className="flex justify-between"><span className="text-muted">Supabase URL</span><span className="mono truncate max-w-[240px]">{config.url}</span></div>
                  <div className="flex justify-between"><span className="text-muted">Anon key</span><span>••••••{config.anonKey.slice(-4)}</span></div>
                </div>
                <div className="border-t border-line pt-2">
                  <CloudSignIn />
                </div>
              </div>
            ) : (
              <div className="text-[12.5px] text-muted">
                Not connected yet. Add <code className="bg-panel px-1">VITE_SUPABASE_URL</code> and{' '}
                <code className="bg-panel px-1">VITE_SUPABASE_ANON_KEY</code> to your environment, run the SQL migrations in{' '}
                <code className="bg-panel px-1">supabase/migrations</code>, then redeploy. Until then everything works fully offline
                on this device.
              </div>
            )}
          </Card>
        </div>
      ) : null}

      {tab === 'recovery' ? (
        <Recovery />
      ) : null}
    </div>
  )
}

function Recovery() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Export full backup</h2>
        <p className="text-[12px] text-muted mb-3">
          A JSON backup of every table, with record count, checksum and a journal reconciliation snapshot. A browser cache is not a
          backup — download one regularly and test a restore.
        </p>
        <button
          className="btn btn-primary"
          onClick={() => {
            void (async () => {
              try {
                const backup = await exportBackup()
                downloadBackup(backup)
                toast('success', `Backup downloaded with ${backup.record_count} records.`)
              } catch (err) {
                toast('error', err instanceof Error ? err.message : 'Could not export the backup.')
              }
            })()
          }}
        >
          Download backup
        </button>
      </Card>
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Restore from backup</h2>
        <p className="text-[12px] text-muted mb-2">
          The checksum is verified before anything is written. Corrupted or tampered files are rejected outright and your current
          data stays untouched.
        </p>
        <input
          type="file"
          accept="application/json"
          className="field"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (!file) return
            void (async () => {
              setBusy(true)
              setError(null)
              setResult(null)
              try {
                const text = await file.text()
                const parsed = JSON.parse(text)
                const res = await restoreBackup(parsed, staff)
                setResult(`Restored ${res.restored} records. Journals ${res.verified ? 'verified balanced' : 'need attention'}.`)
                toast('success', 'Backup restored and reconciled.')
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Restore failed. Your current data is unchanged.')
              } finally {
                setBusy(false)
              }
            })()
          }}
        />
        <ErrorNote message={error} />
        {result ? <div className="mt-2 text-[12px] text-success">{result}</div> : null}
      </Card>

      <ErasePhone />
    </div>
  )
}

/**
 * Start this phone again from nothing.
 * The cloud is untouched - after erasing, sign in and sync to pull the real book back down.
 */
function ErasePhone() {
  const toast = useAppStore((s) => s.toast)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmWord, setConfirmWord] = useState('')
  const [keepAuth, setKeepAuth] = useState(true)
  const footprint = useLiveQuery(() => localFootprint(), [], [])
  const pending = useLiveQuery(() => pendingCount(), [], 0)
  const totalRows = (footprint ?? []).filter((f) => f.label !== 'Waiting to send').reduce((s, f) => s + f.count, 0)

  async function doErase() {
    setBusy(true)
    try {
      const res = await eraseDevice(undefined, { keepCloudSignIn: keepAuth })
      toast(
        'success',
        `This phone is empty now${res.pendingDiscarded ? ` - ${res.pendingDiscarded} unsent change(s) discarded` : ''}. Sign in and sync to bring the real book back.`
      )
      window.location.reload()
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not erase this phone.')
      setBusy(false)
    }
  }

  return (
    <Card>
      <h2 className="text-[13px] font-bold text-danger mb-2">Start this phone again</h2>
      <p className="text-[12px] text-muted mb-3">
        Erases everything on <b>this phone only</b> - products, stock, bills, parties, the waiting queue, everything. The cloud is not
        touched. Afterwards, sign in and tap Sync to download the real book again.
      </p>
      {pending > 0 ? (
        <div className="mb-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          <b>{pending}</b> change{pending === 1 ? '' : 's'} on this phone {pending === 1 ? 'has' : 'have'} not been sent yet. They will
          be thrown away and will not reach the cloud.
        </div>
      ) : null}

      {!open ? (
        <button className="btn btn-secondary !text-danger !border-danger/40" onClick={() => setOpen(true)}>
          Erase this phone
        </button>
      ) : (
        <div className="rounded-xl border border-danger/40 p-3">
          <div className="text-[12px] text-ink mb-2">
            This phone holds <b>{totalRows}</b> records. Type <b className="mono">ERASE</b> to confirm.
          </div>
          <ul className="text-[11.5px] text-muted mb-2 space-y-0.5">
            {(footprint ?? []).map((f) => (
              <li key={f.label} className="flex justify-between">
                <span>{f.label}</span>
                <span className="mono">{f.count}</span>
              </li>
            ))}
          </ul>
          <input
            className="field mb-2"
            placeholder="ERASE"
            value={confirmWord}
            onChange={(e) => setConfirmWord(e.target.value.toUpperCase())}
            disabled={busy}
          />
          <label className="flex items-center gap-2 text-[12px] text-muted mb-3">
            <input type="checkbox" checked={keepAuth} onChange={(e) => setKeepAuth(e.target.checked)} disabled={busy} />
            Keep me signed in to the cloud
          </label>
          {pending > 0 ? (
            <div className="mb-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">
              Erase is blocked while {pending} change{pending === 1 ? '' : 's'} {pending === 1 ? 'is' : 'are'} still on this phone.
              Send {pending === 1 ? 'it' : 'them'} first, or those pieces stay here and never reach the cloud.
            </div>
          ) : null}
          <div className="flex gap-2">
            <button className="btn btn-secondary flex-1" onClick={() => { setOpen(false); setConfirmWord('') }} disabled={busy}>
              Cancel
            </button>
            <button
              className="btn btn-primary flex-1 !bg-danger !text-white"
              disabled={busy || confirmWord !== 'ERASE' || pending > 0}
              title={pending > 0 ? 'Send the waiting changes first' : undefined}
              onClick={() => void doErase()}
            >
              {busy ? 'Erasing...' : 'Erase now'}
            </button>
          </div>
        </div>
      )}
    </Card>
  )
}
