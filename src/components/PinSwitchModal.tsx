import { useEffect, useState } from 'react'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { Modal, ErrorNote } from './ui'
import type { Location, StaffLimit, StaffMember } from '../types/domain'

export async function loadSessionForStaff(staff: StaffMember): Promise<{
  staff: StaffMember
  location: Location | null
  locations: Location[]
  limits: StaffLimit | null
}> {
  const assignments = await db.staff_counter_assignments.where('staff_id').equals(staff.id).toArray()
  const locations = (
    await Promise.all(assignments.map(async (a) => (await db.locations.get(a.location_id)) ?? null))
  ).filter((l): l is Location => !!l && l.is_active)
  const primary = assignments.find((a) => a.is_primary)
  const chosen = locations.find((l) => l.id === primary?.location_id) ?? locations[0] ?? null
  const limits = (await db.staff_limits.where('staff_id').equals(staff.id).first()) ?? null
  return { staff, location: chosen, locations, limits }
}

export function PinSwitchModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [staffList, setStaffList] = useState<StaffMember[]>([])
  const setSession = useAppStore((s) => s.setSession)
  const toast = useAppStore((s) => s.toast)
  const current = useAppStore((s) => s.currentStaff)

  useEffect(() => {
    if (!open) {
      setPin('')
      setError(null)
      return
    }
    void (async () => {
      const all = await db.staff_members.toArray()
      setStaffList(all.filter((s) => s.is_active))
    })()
  }, [open])

  async function submit() {
    setError(null)
    if (!/^\d{4}$/.test(pin)) {
      setError('Enter the 4-digit PIN.')
      return
    }
    const match = staffList.find((s) => s.pin_code === pin)
    if (!match) {
      setError('That PIN did not match an active account. Check with the owner.')
      return
    }
    const session = await loadSessionForStaff(match)
    setSession(session)
    toast(
      'success',
      match.full_name.trim().toLowerCase() === (match.role === 'owner' ? 'owner' : 'counter employee')
        ? `Switched to ${match.role === 'owner' ? 'Owner' : 'Counter employee'}.`
        : `Switched to ${match.full_name} (${match.role === 'owner' ? 'Owner' : 'Counter employee'}).`
    )
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title="Quick switch (PIN)" width={400}>
      <div className="space-y-4">
        <div>
          <div className="label">Current account</div>
          <div className="text-[13px] font-semibold text-ink">{current?.full_name ?? 'Not signed in'}</div>
          <div className="text-[11.5px] text-muted capitalize">{current?.role ?? ''}</div>
        </div>
        <div>
          <label className="label">Enter 4-digit PIN</label>
          <input
            className="field text-center text-[20px] tracking-[0.5em]"
            inputMode="numeric"
            autoFocus
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit()
            }}
          />
          <ErrorNote message={error} />
        </div>
        <div className="text-[11.5px] text-muted">
          Active accounts: {staffList.map((s) => s.full_name).join(' · ') || 'none'}
        </div>
        <div className="flex justify-end gap-2">
          <button className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={() => void submit()}>
            Switch
          </button>
        </div>
      </div>
    </Modal>
  )
}
