import type { StaffMember } from '../types/domain'

const KEY = 'sra.session.v1'

export interface StoredSession {
  staff_id: string
  location_id: string | null
}

export function readStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSession>
    if (!parsed || typeof parsed.staff_id !== 'string') return null
    return { staff_id: parsed.staff_id, location_id: typeof parsed.location_id === 'string' ? parsed.location_id : null }
  } catch {
    return null
  }
}

export function writeStoredSession(staff: StaffMember | null, locationId: string | null): void {
  try {
    if (!staff) {
      localStorage.removeItem(KEY)
      return
    }
    localStorage.setItem(KEY, JSON.stringify({ staff_id: staff.id, location_id: locationId }))
  } catch {
    // Storage blocked (private mode) — the app still works for this visit.
  }
}
