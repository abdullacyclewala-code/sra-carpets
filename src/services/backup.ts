import type { SraCarpetsDatabase } from '../db/dexie'
import { db } from '../db/dexie'
import { checksumOf, nowISO } from '../lib/ids'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit } from './audit'
import { verifyAllJournalsBalanced } from './journal'
import type { StaffMember } from '../types/domain'

export interface BackupFile {
  format: 'SRA_CARPETS_BACKUP'
  version: 1
  exported_at: string
  device_code: string | null
  record_count: number
  checksum: string
  data: Record<string, unknown[]>
  reconciliation: {
    journal_balanced: boolean
    total_debit: number
    total_credit: number
  }
}

const BACKUP_TABLE_NAMES = [
  'staff_members',
  'staff_limits',
  'staff_counter_assignments',
  'stock_pools',
  'locations',
  'categories',
  'products',
  'product_variants',
  'product_prices',
  'customers',
  'customer_price_rules',
  'suppliers',
  'stock_balances',
  'stock_lots',
  'rolls',
  'roll_cuts',
  'stock_movements',
  'stock_transfers',
  'stock_transfer_items',
  'stock_counts',
  'stock_adjustments',
  'financial_accounts',
  'expense_categories',
  'journal_entries',
  'journal_lines',
  'cash_sessions',
  'cash_movements',
  'cash_handovers',
  'purchases',
  'purchase_items',
  'supplier_price_history',
  'purchase_returns',
  'sales',
  'sale_items',
  'sale_item_cost_lots',
  'payments',
  'payment_allocations',
  'sale_payments',
  'sales_returns',
  'sales_return_items',
  'expenses',
  'approval_requests',
  'audit_logs',
  'sync_outbox',
  'sync_conflicts',
  'app_meta',
  'sequences',
  'id_map',
] as const

/**
 * Section 13 — Full-JSON backup with checksum and reconciliation snapshot.
 * A browser cache is not a backup; this export is the owner's portable record.
 */
export async function exportBackup(targetDb: SraCarpetsDatabase = db): Promise<BackupFile> {
  const data: Record<string, unknown[]> = {}
  let recordCount = 0
  for (const name of BACKUP_TABLE_NAMES) {
    const table = targetDb.table(name)
    const rows = await table.toArray()
    data[name] = rows
    recordCount += rows.length
  }
  const deviceRow = await targetDb.app_meta.get('device_code')
  const journals = await verifyAllJournalsBalanced(targetDb)
  const payload: Omit<BackupFile, 'checksum'> = {
    format: 'SRA_CARPETS_BACKUP',
    version: 1,
    exported_at: nowISO(),
    device_code: typeof deviceRow?.value === 'string' ? deviceRow.value : null,
    record_count: recordCount,
    data,
    reconciliation: {
      journal_balanced: journals.allBalanced,
      total_debit: 0,
      total_credit: 0,
    },
  }
  const lines = (data.journal_lines ?? []) as Array<{ debit: number; credit: number }>
  payload.reconciliation.total_debit = Math.round(lines.reduce((s, l) => s + l.debit, 0) * 100) / 100
  payload.reconciliation.total_credit = Math.round(lines.reduce((s, l) => s + l.credit, 0) * 100) / 100
  const checksum = checksumOf(JSON.stringify(payload.data))
  return { ...payload, checksum }
}

/**
 * Verified restore: checks the checksum over the data section before writing
 * anything. A corrupted or tampered file is rejected outright.
 */
export async function restoreBackup(
  file: BackupFile,
  actor: StaffMember | null,
  targetDb: SraCarpetsDatabase = db
): Promise<{ restored: number; verified: boolean }> {
  if (!file || file.format !== 'SRA_CARPETS_BACKUP' || typeof file.data !== 'object' || file.data === null) {
    throw new BusinessRuleError('This file is not an SRA Carpets backup.')
  }
  const expected = checksumOf(JSON.stringify(file.data))
  if (expected !== file.checksum) {
    throw new BusinessRuleError(
      'Backup verification failed: the checksum does not match the file contents. Restore cancelled to protect your data.'
    )
  }

  let restored = 0
  await targetDb.transaction('rw', targetDb.tables, async () => {
    for (const name of BACKUP_TABLE_NAMES) {
      if (!(name in file.data)) continue
      const table = targetDb.table(name)
      await table.clear()
      const rows = file.data[name] as Array<Record<string, unknown>>
      if (rows.length) {
        await table.bulkPut(rows)
        restored += rows.length
      }
    }
    await targetDb.backup_logs.put({
      id: `restore-${nowISO()}`,
      backup_type: 'restore_verification',
      record_count: restored,
      checksum: file.checksum,
      notes: `Restored backup exported ${file.exported_at}`,
      created_by: actor?.id,
      created_at: nowISO(),
    })
  })

  if (actor) {
    await writeAudit(
      {
        action: 'backup.restored',
        entityType: 'backup',
        entityId: file.exported_at,
        actor,
        newValues: { record_count: restored, checksum: file.checksum },
      },
      targetDb
    )
  }

  const journals = await verifyAllJournalsBalanced(targetDb)
  return { restored, verified: journals.allBalanced }
}

export function downloadBackup(file: BackupFile): void {
  const text = JSON.stringify(file, null, 2)
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
  a.download = `sra-carpets-backup-${stamp}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
