import { db } from '../db/dexie'
import { exportBackup, downloadBackup, type BackupFile } from './backup'

/**
 * Wipes this phone down to a clean slate.
 *
 * Why this is not just "clear local storage":
 *  - the app keeps its data in IndexedDB, not localStorage
 *  - a normal sync only ever *adds* rows; it never deletes, so anything the
 *    cloud no longer has would otherwise live on this phone for ever
 *
 * This is the one operation that actually removes rows. It is deliberately
 * hard to reach and always offers a backup first.
 */

export interface EraseSummary {
  backedUp: boolean
  pendingDiscarded: number
}

/** How much is waiting to be sent, so we can warn before discarding it. */
export async function pendingCount(targetDb = db): Promise<number> {
  try {
    const pending = await targetDb.sync_outbox
      .where('status')
      .anyOf('pending', 'processing', 'failed', 'conflict')
      .count()
    return pending
  } catch {
    return 0
  }
}

/** Everything the phone holds, as counts — shown on the confirm screen. */
export async function localFootprint(targetDb = db): Promise<Array<{ label: string; count: number }>> {
  const checks: Array<[string, () => Promise<number>]> = [
    ['Products', () => targetDb.products.count()],
    ['Sizes', () => targetDb.product_variants.count()],
    ['Stock lots', () => targetDb.stock_lots.count()],
    ['Stock balances', () => targetDb.stock_balances.count()],
    ['Bills', () => targetDb.sales.count()],
    ['Customers', () => targetDb.customers.count()],
    ['Suppliers', () => targetDb.suppliers.count()],
    ['Waiting to send', () => pendingCount(targetDb)],
  ]
  const out: Array<{ label: string; count: number }> = []
  for (const [label, fn] of checks) {
    try {
      out.push({ label, count: await fn() })
    } catch {
      out.push({ label, count: 0 })
    }
  }
  return out
}

/**
 * Erase everything on this phone.
 *
 * Keep the cloud login (so the phone can pull straight back down) but drop the
 * local book, the device code, the checkpoints and the pending queue.
 */
export async function eraseDevice(
  targetDb = db,
  options: { keepCloudSignIn?: boolean } = {}
): Promise<EraseSummary> {
  const pending = await pendingCount(targetDb)
  const backedUp = false
  const keepCloudSignIn = options.keepCloudSignIn ?? true

  // Remember the cloud session so the user does not have to sign in again.
  const keepAuth: Array<[string, string | null]> = []
  try {
    if (keepCloudSignIn) {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      if (key.startsWith('sb-') || key.includes('supabase')) {
        keepAuth.push([key, localStorage.getItem(key)])
      }
    }
    }
  } catch {
    /* storage may be blocked; carry on */
  }

  await targetDb.transaction('rw', targetDb.tables, async () => {
    for (const table of targetDb.tables) {
      await table.clear()
    }
  })

  // Clear caches that live outside the tables.
  try {
    localStorage.removeItem('sra_last_pull_at')
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('sra_') && key !== 'sra_cloud_config') localStorage.removeItem(key)
    }
    // put the cloud session back (unless the user chose to sign out)
    for (const [key, value] of keepAuth) {
      if (value !== null) localStorage.setItem(key, value)
    }
    if (!keepCloudSignIn) {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('sb-') || key.includes('supabase')) localStorage.removeItem(key)
      }
    }
  } catch {
    /* ignore */
  }

  try {
    // every cache the service worker may hold, so the app really starts fresh
    if ('caches' in window) {
      const names = await caches.keys()
      await Promise.all(names.map((n) => caches.delete(n)))
    }
  } catch {
    /* ignore */
  }

  return { backedUp, pendingDiscarded: pending }
}

/** Take a backup file first, then erase. */
export async function backupThenErase(targetDb = db): Promise<EraseSummary> {
  let backedUp = false
  try {
    const file: BackupFile = await exportBackup(targetDb)
    downloadBackup(file)
    backedUp = true
  } catch {
    backedUp = false
  }
  const summary = await eraseDevice(targetDb)
  return { ...summary, backedUp }
}
