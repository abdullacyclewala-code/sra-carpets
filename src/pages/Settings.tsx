import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, getBusinessSettings, saveBusinessSettings } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Badge, EmptyState, Tabs, ErrorNote } from '../components/ui'
import { isCloudConfigured } from '../lib/network'
import { supabaseConfig } from '../lib/network'
import { exportBackup, downloadBackup } from '../services/backup'
import type { BusinessSettings } from '../types/domain'
import { settingsSchema } from '../lib/validators'
import { writeAudit } from '../services/audit'

type Tab = 'business' | 'invoice' | 'rules' | 'staff-pin' | 'backup' | 'about'

export function SettingsPage() {
  const staff = useAppStore((s) => s.currentStaff)!
  const isOwner = staff.role === 'owner'
  const [tab, setTab] = useState<Tab>('business')

  if (!isOwner) {
    return (
      <div>
        <PageHeader title="Settings" />
        <Card>
          <EmptyState title="Owner only" body="Business profile, invoice, pricing rules and backups are owner-only by design." />
        </Card>
      </div>
    )
  }

  return (
    <div>
      <PageHeader title="Settings" subtitle="Everything here can be edited. Shop name, invoice sequence, tax switch and backup." />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'business', label: 'Business profile' },
          { id: 'invoice', label: 'Invoice & tax' },
          { id: 'rules', label: 'Pricing & stock rules' },
          { id: 'staff-pin', label: 'Owner PIN' },
          { id: 'backup', label: 'Backup & restore' },
          { id: 'about', label: 'System' },
        ]}
      />
      {tab === 'business' ? <BusinessSettingsView /> : null}
      {tab === 'invoice' ? <InvoiceSettingsView /> : null}
      {tab === 'rules' ? <RulesView /> : null}
      {tab === 'staff-pin' ? <PinView /> : null}
      {tab === 'backup' ? <BackupView /> : null}
      {tab === 'about' ? <AboutView /> : null}
    </div>
  )
}

/**
 * Loads the saved settings once, then keeps a local editable copy. The store copy
 * is only used to seed the form — every keystroke lives in component state so a
 * re-render from Dexie can never overwrite unsaved edits.
 */
function useSettings() {
  const storeSettings = useAppStore((s) => s.settings)
  const [draft, setDraft] = useState<BusinessSettings | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const row = await getBusinessSettings()
      if (cancelled) return
      setDraft(row ?? storeSettings)
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [storeSettings])

  return { settings: draft, setDraft, loading }
}

function SettingsForm({
  children,
  onSave,
  saving,
  error,
  saved,
}: {
  children: React.ReactNode
  onSave: () => void
  saving: boolean
  error: string | null
  saved: boolean
}) {
  return (
    <Card>
      <div className="space-y-3 max-w-xl">{children}</div>
      <ErrorNote message={error} />
      <div className="flex items-center gap-2 mt-3">
        <button className="btn btn-primary" disabled={saving} onClick={onSave}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
        {saved ? <Badge tone="success">Saved</Badge> : null}
      </div>
    </Card>
  )
}

function BusinessSettingsView() {
  const toast = useAppStore((s) => s.toast)
  const { settings, setDraft, loading } = useSettings()
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (loading || !settings) return <Card><div className="text-[12.5px] text-muted">Loading settings…</div></Card>
  return (
    <SettingsForm
      saving={saving}
      saved={saved}
      error={error}
      onSave={() => {
        void (async () => {
          setSaving(true)
          setError(null)
          try {
            const parsed = settingsSchema.safeParse(settings)
            if (!parsed.success) {
              setError(parsed.error.issues.map((i) => i.message).join(' '))
              return
            }
            const next = await saveBusinessSettings(settings)
            setDraft(next)
            useAppStore.getState().setSettings(next)
            setSaved(true)
            toast('success', 'Business profile saved.')
            setTimeout(() => setSaved(false), 2000)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save settings.')
          } finally {
            setSaving(false)
          }
        })()
      }}
    >
      <Field label="Business name">
        <input className="field" value={settings.business_name} onChange={(e) => setDraft({ ...settings, business_name: e.target.value })} />
      </Field>
      <Field label="Tagline / line under the name">
        <input className="field" value={settings.tagline} onChange={(e) => setDraft({ ...settings, tagline: e.target.value })} />
      </Field>
      <Field label="Phone">
        <input className="field" value={settings.phone} onChange={(e) => setDraft({ ...settings, phone: e.target.value })} />
      </Field>
      <Field label="Address">
        <textarea className="field" rows={2} value={settings.address} onChange={(e) => setDraft({ ...settings, address: e.target.value })} />
      </Field>
    </SettingsForm>
  )
}

function InvoiceSettingsView() {
  const toast = useAppStore((s) => s.toast)
  const { settings, setDraft, loading } = useSettings()
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (loading || !settings) return <Card><div className="text-[12.5px] text-muted">Loading settings…</div></Card>
  return (
    <SettingsForm
      saving={saving}
      saved={saved}
      error={error}
      onSave={() => {
        void (async () => {
          setSaving(true)
          setError(null)
          try {
            const parsed = settingsSchema.safeParse(settings)
            if (!parsed.success) {
              setError(parsed.error.issues.map((i) => i.message).join(' '))
              return
            }
            const next = await saveBusinessSettings(settings)
            setDraft(next)
            useAppStore.getState().setSettings(next)
            setSaved(true)
            toast('success', 'Invoice settings saved.')
            setTimeout(() => setSaved(false), 2000)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save settings.')
          } finally {
            setSaving(false)
          }
        })()
      }}
    >
      <Field label="Invoice prefix" hint="Used for permanent invoice numbers: {PREFIX}/{FY}/{0001}. Letters, numbers and hyphens only.">
        <input className="field uppercase" value={settings.invoice_prefix} onChange={(e) => setDraft({ ...settings, invoice_prefix: e.target.value.toUpperCase() })} />
      </Field>
      <Field label="Fiscal year label">
        <input className="field" value={settings.fiscal_year} onChange={(e) => setDraft({ ...settings, fiscal_year: e.target.value })} />
      </Field>
      <Field label="Default dimension unit">
        <select className="field" value={settings.default_dimension_unit} onChange={(e) => setDraft({ ...settings, default_dimension_unit: e.target.value as 'ft' })}>
          <option value="ft">Feet (recommended)</option>
        </select>
        <div className="text-[11px] text-muted mt-1">Sizes are typed and displayed in feet. Metres/inches are available for products that need them later.</div>
      </Field>
      <label className="flex items-center gap-2 text-[12.5px]">
        <input type="checkbox" checked={settings.gst_enabled} onChange={(e) => setDraft({ ...settings, gst_enabled: e.target.checked })} />
        Enable GST calculation on bills (off by default, configurable)
      </label>
      {settings.gst_enabled ? (
        <div className="grid grid-cols-2 gap-2">
          <Field label="GSTIN">
            <input className="field" value={settings.gstin} onChange={(e) => setDraft({ ...settings, gstin: e.target.value })} />
          </Field>
          <Field label="Default tax %">
            <input className="field" type="number" min={0} max={28} value={settings.default_tax_percent} onChange={(e) => setDraft({ ...settings, default_tax_percent: Number(e.target.value) })} />
          </Field>
        </div>
      ) : (
        <div className="text-[11.5px] text-muted">
          GST stays off. Tax fields are preserved in the data model so it can be switched on later with correct configuration.
        </div>
      )}
      <Field label="Invoice footer note">
        <input className="field" value={settings.invoice_footer_note} onChange={(e) => setDraft({ ...settings, invoice_footer_note: e.target.value })} />
      </Field>
    </SettingsForm>
  )
}

function RulesView() {
  const toast = useAppStore((s) => s.toast)
  const { settings, setDraft, loading } = useSettings()
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  if (loading || !settings) return <Card><div className="text-[12.5px] text-muted">Loading settings…</div></Card>
  return (
    <SettingsForm
      saving={saving}
      saved={saved}
      error={null}
      onSave={() => {
        void (async () => {
          setSaving(true)
          try {
            const next = await saveBusinessSettings(settings)
            setDraft(next)
            useAppStore.getState().setSettings(next)
            setSaved(true)
            toast('success', 'Rules saved.')
            setTimeout(() => setSaved(false), 2000)
          } finally {
            setSaving(false)
          }
        })()
      }}
    >
      <div className="text-[12.5px] text-muted">
        Confirmed costing rules: FIFO valuation, retail as a suggestion only, wholesale with dated history, and negative stock
        blocked by default.
      </div>
      <label className="flex items-start gap-2 text-[12.5px]">
        <input type="checkbox" className="mt-0.5" checked={settings.block_negative_stock} onChange={(e) => setDraft({ ...settings, block_negative_stock: e.target.checked })} />
        Block negative stock on posting (recommended). Owner-approved exceptions remain visible and reconciled.
      </label>
      <label className="flex items-start gap-2 text-[12.5px]">
        <input type="checkbox" className="mt-0.5" checked={settings.allow_owner_negative_override} onChange={(e) => setDraft({ ...settings, allow_owner_negative_override: e.target.checked })} />
        Allow owner-authorized negative stock exceptions (clearly flagged)
      </label>
      <label className="flex items-start gap-2 text-[12.5px]">
        <input type="checkbox" className="mt-0.5" checked={settings.allow_unknown_supplier} onChange={(e) => setDraft({ ...settings, allow_unknown_supplier: e.target.checked })} />
        Allow “unknown supplier” placeholders for stock that arrived before the bill
      </label>
      <div className="border-t border-line pt-3 mt-1">
        <div className="text-[12.5px] font-bold text-ink mb-1">Counter profit — the shop default</div>
        <p className="text-[11.5px] text-muted mb-2">
          How a counter&apos;s daily profit is worked out when the employee has no rule of his own. You can give any
          one employee a different rule in Staff &amp; approvals — that always wins over this.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">How it is worked out</label>
            <select
              className="field"
              value={settings.counter_profit_mode ?? 'manual'}
              onChange={(e) =>
                setDraft({ ...settings, counter_profit_mode: e.target.value as 'manual' | 'percent' })
              }
            >
              <option value="manual">The employee writes it</option>
              <option value="percent">A share of what he sold</option>
            </select>
          </div>
          <div>
            <label className="label">His share %</label>
            <input
              className="field"
              type="number"
              min={0}
              max={100}
              step={1}
              disabled={(settings.counter_profit_mode ?? 'manual') !== 'percent'}
              value={settings.counter_profit_percent ?? 40}
              onChange={(e) =>
                setDraft({ ...settings, counter_profit_percent: Number(e.target.value) || 0 })
              }
            />
          </div>
        </div>
        {(settings.counter_profit_mode ?? 'manual') === 'percent' ? (
          <div className="text-[11.5px] text-muted mt-1.5">
            Sold ₹{Math.round(10000).toLocaleString('en-IN')} today with {settings.counter_profit_percent ?? 40}% → the counter keeps ₹
            {Math.round((10000 * (settings.counter_profit_percent ?? 40)) / 100).toLocaleString('en-IN')} and pays the shop ₹
            {Math.round(10000 - (10000 * (settings.counter_profit_percent ?? 40)) / 100).toLocaleString('en-IN')}.
          </div>
        ) : null}
      </div>

      <div className="panel px-3 py-2 text-[12px] text-muted">
        Costing: <strong className="text-ink">FIFO lots</strong>. Net rate is a reference only; the real cost comes from purchase lots
        and freight allocation. Provisional purchase costs are flagged until verified, then COGS and profit are recalculated with an
        audit entry.
      </div>
    </SettingsForm>
  )
}

function PinView() {
  const staff = useAppStore((s) => s.currentStaff)!
  const toast = useAppStore((s) => s.toast)
  const [currentPin, setCurrentPin] = useState('')
  const [newPin, setNewPin] = useState('')
  const [error, setError] = useState<string | null>(null)

  return (
    <Card>
      <h2 className="text-[13px] font-bold text-ink mb-2">Owner PIN (quick switch)</h2>
      <div className="space-y-2 max-w-sm">
        <div>
          <label className="label">Current PIN</label>
          <input className="field" inputMode="numeric" maxLength={4} value={currentPin} onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, ''))} />
        </div>
        <div>
          <label className="label">New 4-digit PIN</label>
          <input className="field" inputMode="numeric" maxLength={4} value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ''))} />
        </div>
        <ErrorNote message={error} />
        <button
          className="btn btn-primary"
          onClick={() => {
            void (async () => {
              setError(null)
              try {
                const row = await db.staff_members.get(staff.id)
                if (!row) throw new Error('Owner account not found.')
                if (row.pin_code !== currentPin) throw new Error('Current PIN did not match.')
                if (!/^\d{4}$/.test(newPin)) throw new Error('New PIN must be exactly 4 digits.')
                await db.staff_members.put({ ...row, pin_code: newPin, updated_at: new Date().toISOString() })
                await writeAudit({ action: 'staff.pin_changed', entityType: 'staff_member', entityId: row.id, actor: staff })
                toast('success', 'Owner PIN updated.')
                setCurrentPin('')
                setNewPin('')
              } catch (err) {
                setError(err instanceof Error ? err.message : 'Could not update PIN.')
              }
            })()
          }}
        >
          Update PIN
        </button>
        <p className="text-[11px] text-muted">
          The default PIN is 0000 on a fresh install. Change it now so nobody borrows the owner session on a shared counter device.
        </p>
      </div>
    </Card>
  )
}

function BackupView() {
  const toast = useAppStore((s) => s.toast)
  const [busy, setBusy] = useState(false)
  const logs = useLiveQuery(() => db.backup_logs.orderBy('created_at').reverse().limit(10).toArray(), [], [])
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Download full backup</h2>
        <p className="text-[12px] text-muted mb-3">
          Everything in one JSON file with a checksum. This is the file you keep safe — a browser cache is not a backup.
        </p>
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            void (async () => {
              setBusy(true)
              try {
                const backup = await exportBackup()
                downloadBackup(backup)
                toast('success', `Backup downloaded (${backup.record_count} records).`)
              } catch (err) {
                toast('error', err instanceof Error ? err.message : 'Export failed.')
              } finally {
                setBusy(false)
              }
            })()
          }}
        >
          Download backup
        </button>
      </Card>
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Backup history</h2>
        {logs.length === 0 ? (
          <div className="text-[12px] text-muted">No restores or checks yet.</div>
        ) : (
          <div className="space-y-1 text-[12px]">
            {logs.map((l) => (
              <div key={l.id} className="flex justify-between gap-2">
                <span className="text-muted">{l.created_at.slice(0, 16).replace('T', ' ')}</span>
                <span>{l.backup_type.replace(/_/g, ' ')} · {l.record_count} records</span>
              </div>
            ))}
          </div>
        )}
        <p className="text-[11px] text-muted mt-2">
          For restore, use Sync & Conflicts → Recovery & backup. Restores verify the checksum before writing anything.
        </p>
      </Card>
    </div>
  )
}

function AboutView() {
  const settings = useAppStore((s) => s.settings)
  const config = supabaseConfig()
  return (
    <div className="space-y-3">
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">SRA Carpets Business Management</h2>
        <div className="text-[12.5px] space-y-1">
          <div className="flex justify-between"><span className="text-muted">Version</span><span>2.3</span></div>
          <div className="flex justify-between"><span className="text-muted">Business</span><span>{settings.business_name}</span></div>
          <div className="flex justify-between"><span className="text-muted">Costing</span><span>FIFO lots</span></div>
          <div className="flex justify-between"><span className="text-muted">Cloud</span><span>{isCloudConfigured() ? 'Connected' : 'Local mode'}</span></div>
          {config ? <div className="flex justify-between"><span className="text-muted">Supabase</span><span className="mono truncate max-w-[240px]">{config.url}</span></div> : null}
        </div>
      </Card>
      <Card>
        <h2 className="text-[13px] font-bold text-ink mb-2">Deployment checklist</h2>
        <ol className="text-[12px] text-muted list-decimal pl-5 space-y-1">
          <li>Create a Supabase project and run the two SQL migrations in <code className="bg-panel px-1">supabase/migrations</code>.</li>
          <li>Add <code className="bg-panel px-1">VITE_SUPABASE_URL</code> and <code className="bg-panel px-1">VITE_SUPABASE_ANON_KEY</code> to Vercel environment variables.</li>
          <li>Deploy this repo to Vercel (SPA rewrite already configured in <code className="bg-panel px-1">vercel.json</code>).</li>
          <li>Sign in with Supabase Auth, then use Sync to push any local records.</li>
        </ol>
      </Card>
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
      {hint ? <div className="text-[11px] text-muted mt-1">{hint}</div> : null}
    </div>
  )
}
