import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS } from '../db/dexie'
import { pad } from '../lib/ids'

/**
 * Atomic local sequence generator. Runs inside a Dexie 'rw' transaction when called
 * from a posting function, so concurrent tabs/devices serialize correctly.
 */
export async function nextSequence(key: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const existing = await targetDb.sequences.get(key)
  const next = (existing?.current ?? 0) + 1
  await targetDb.sequences.put({ key, current: next })
  return next
}

export async function currentSequence(key: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const row = await targetDb.sequences.get(key)
  return row?.current ?? 0
}

const CATEGORY_PREFIX: Record<string, string> = {
  [SYSTEM_IDS.CAT_CARPET]: 'CAR',
  [SYSTEM_IDS.CAT_DOORMAT]: 'DM',
  [SYSTEM_IDS.CAT_RUNNER]: 'RN',
}

export function prefixForCategory(categoryId: string, skuPrefixFromDb?: string): string {
  if (skuPrefixFromDb) return skuPrefixFromDb.toUpperCase()
  return CATEGORY_PREFIX[categoryId] ?? 'GEN'
}

/**
 * Section 2 — Automatic permanent SKU, e.g. SRA-CAR-100001.
 * Generated from an atomic local sequence using the category prefix so codes are
 * permanently unique. `local_temp_sku` keeps the pre-sync device reference mapping.
 */
export async function generateSku(
  categoryId: string,
  skuPrefix: string,
  deviceCode: string,
  targetDb: SraCarpetsDatabase = db
): Promise<{ sku: string; localTempSku: string }> {
  const prefix = prefixForCategory(categoryId, skuPrefix)
  const seq = await nextSequence(`sku:${prefix}`, targetDb)
  const number = 100000 + seq
  // the permanent SKU counts per category, but the temporary one must be unique
  // across the whole device or two categories collide before they ever sync
  const deviceSeq = await nextSequence(`tempsku:${deviceCode}`, targetDb)
  return {
    sku: `SRA-${prefix}-${pad(number, 6)}`,
    localTempSku: `TMP-${deviceCode}-${pad(deviceSeq, 4)}`,
  }
}

export async function nextLocalReceiptRef(
  deviceCode: string,
  targetDb: SraCarpetsDatabase = db
): Promise<string> {
  const seq = await nextSequence(`receipt:${deviceCode}`, targetDb)
  return `${deviceCode}-R${pad(seq, 4)}`
}

export async function nextInvoiceNumber(
  invoicePrefix: string,
  fiscalYear: string,
  targetDb: SraCarpetsDatabase = db
): Promise<string> {
  const seq = await nextSequence(`invoice:${invoicePrefix}:${fiscalYear}`, targetDb)
  return `${invoicePrefix}/${fiscalYear}/${pad(seq, 4)}`
}

export async function nextDocumentNumber(
  docType: 'PUR' | 'RET' | 'PAY' | 'EXP' | 'TRF' | 'CNT' | 'JE' | 'CDS',
  invoicePrefix: string,
  targetDb: SraCarpetsDatabase = db
): Promise<string> {
  const seq = await nextSequence(`doc:${docType}`, targetDb)
  return `${docType}-${invoicePrefix}-${pad(seq, 4)}`
}
