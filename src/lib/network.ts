/**
 * Network + cloud availability state.
 * - `simulatedOffline` lets the owner (and automated tests) exercise the offline
 *   outbox path even when the browser is connected. It survives a reload so a
 *   counter can be tested end to end without touching router settings.
 * - Cloud sync only activates once Supabase env vars are configured.
 *
 * A local-only install (no Supabase credentials) still issues permanent invoice
 * numbers on this device: the sequence lives in IndexedDB and every bill keeps
 * its local receipt reference too, so nothing is lost or reused when a cloud
 * project is connected later.
 */
export const networkState = {
  simulatedOffline: false,
}

const SIM_KEY = 'sra.simulatedOffline.v1'

export function readSimulatedOffline(): boolean {
  try {
    return localStorage.getItem(SIM_KEY) === '1'
  } catch {
    return false
  }
}

export function persistSimulatedOffline(value: boolean): void {
  try {
    if (value) localStorage.setItem(SIM_KEY, '1')
    else localStorage.removeItem(SIM_KEY)
  } catch {
    // Storage blocked — the in-memory flag still works for this visit.
  }
}

export function supabaseConfig(): { url: string; anonKey: string } | null {
  const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim()
  const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim()
  if (!url || !anonKey) return null
  if (!/^https:\/\/.+\.supabase\.co\/?$/.test(url)) return null
  return { url, anonKey }
}

export function isCloudConfigured(): boolean {
  return supabaseConfig() !== null
}

/** True when the device is connected to the internet (ignores the simulator). */
export function isDeviceOnline(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') return navigator.onLine
  return true
}

/**
 * True when a bill may take a permanent invoice number straight away. Only the
 * offline simulator and a real loss of connectivity force the local-reference
 * path.
 */
export function isBrowserOnline(): boolean {
  if (networkState.simulatedOffline) return false
  return isDeviceOnline()
}

export type ConnectionLabel = 'Online' | 'Offline (local mode)'

export function connectionLabel(): ConnectionLabel {
  return isBrowserOnline() ? 'Online' : 'Offline (local mode)'
}

/** Human-readable explanation of the current connection state. */
export function connectionReason(): string {
  if (networkState.simulatedOffline) return 'Offline mode is switched on in Sync & Conflicts.'
  if (!isDeviceOnline()) return 'This device has no internet connection.'
  if (!isCloudConfigured()) {
    return 'Internet is available, so bills get permanent numbers on this device. No cloud project is connected yet — records are queued until one is.'
  }
  return 'Connected. Bills get permanent numbers here and queue for the cloud.'
}
