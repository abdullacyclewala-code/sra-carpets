import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@supabase/supabase-js'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings } from '../db/dexie'
import { nowISO } from '../lib/ids'
import { isBrowserOnline, supabaseConfig } from '../lib/network'
import { markOutboxFailed, markOutboxSynced } from './audit'
import { nextInvoiceNumber } from './sequences'
import { buildSyncPayload } from './syncPayload'
import { queueBootstrapRecords } from './syncBootstrap'
import { runPullDown, resetPullCheckpoints } from './syncPull'

export function buildSupabaseClient(): SupabaseClient | null {
  const cfg = supabaseConfig()
  if (!cfg) return null
  return createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true },
  })
}

export const supabase = buildSupabaseClient()

export type PushOutcome = 'synced' | 'queued' | 'conflict' | 'failed'

export interface SyncRunSummary {
  /** the cloud refused the session, or there is none: nothing could be sent or received */
  needsSignIn?: boolean
  /** why the pull failed, if it did */
  pullError?: string | null
  processed: number
  synced: number
  failed: number
  conflicts: number
  remaining: number
  /** rows received from the cloud onto this device */
  pulled?: number
  pulledTables?: number
}

/**
 * Section 11 — Push outbox items in strict dependency order:
 *   Tier 1 master records → Tier 2 purchases/stock → Tier 3 sales/payments →
 *   Tier 4 summaries. Idempotency keys make retries safe; failed items are kept
 *   (never discarded) and surfaced with retry state.
 */
export async function runSync(
  targetDb: SraCarpetsDatabase = db,
  client: SupabaseClient | null = supabase
): Promise<SyncRunSummary> {
  // Documents reference the bootstrapped shop/owner/customer rows, so make
  // sure those are queued ahead of anything tier 2 or above.
  if (isBrowserOnline()) {
    await queueBootstrapRecords(targetDb).catch(() => 0)
  }
  const summary: SyncRunSummary = { processed: 0, synced: 0, failed: 0, conflicts: 0, remaining: 0 }

  // Anything left mid-flight by a phone that was locked, killed or refreshed
  // during a push is marked 'processing' and would otherwise never be picked
  // up again - the badge would sit on "sending..." for ever. Nothing else is
  // touching these rows now, so put them back in the queue.
  const stranded = await targetDb.sync_outbox.where('status').equals('processing').toArray()
  for (const row of stranded) {
    await targetDb.sync_outbox.put({ ...row, status: 'pending' })
  }

  if (!isBrowserOnline()) {
    summary.remaining = await targetDb.sync_outbox.where('status').anyOf('pending', 'failed', 'processing').count()
    return summary
  }

  // queueBootstrapRecords above may have just added tier-1 rows, so read the
  // queue afterwards and always push the lowest dependency tier first: a sale
  // cannot land before the shop, owner, customer and product it references.
  const pending = await targetDb.sync_outbox
    .where('status')
    .anyOf('pending', 'failed')
    .sortBy('sequence_num')
  pending.sort((a, b) => a.dependency_tier - b.dependency_tier || a.sequence_num - b.sequence_num)

  if (!client) {
    // Local-first mode without cloud credentials: records are safely held, never dropped.
    summary.remaining = pending.length
    return summary
  }

  const { data: authData, error: authError } = await client.auth.getSession()
  if (authError || !authData.session) {
    // Nothing can move until the phone is signed in to the cloud. Say so: a
    // silent stop is how a shop ends up staring at yesterday's stock.
    summary.remaining = pending.length
    summary.needsSignIn = true
    return summary
  }

  for (const item of pending) {
    summary.processed++
    await targetDb.sync_outbox.put({ ...item, status: 'processing' })

    let outcome: PushOutcome
    try {
      const fullPayload = await buildSyncPayload(item.action_type, item.payload, targetDb)
      outcome = await pushItem(item.action_type, item.idempotency_key, fullPayload, client, targetDb)
    } catch (err) {
      outcome = 'failed'
      await markOutboxFailed(item.id, err instanceof Error ? err.message : String(err), false, targetDb)
      summary.failed++
      continue
    }

    if (outcome === 'synced' || outcome === 'queued') {
      if (outcome === 'synced') {
        await markOutboxSynced(item.id, targetDb)
        summary.synced++
      } else {
        await targetDb.sync_outbox.put({ ...item, status: 'pending' })
      }
    } else if (outcome === 'conflict') {
      summary.conflicts++
    } else {
      summary.failed++
    }
  }

  summary.remaining = await targetDb.sync_outbox.where('status').anyOf('pending', 'failed', 'processing').count()

  // Pull after push: another device's bills arrive here, and a device never
  // overwrites a row it has newer local edits for.
  try {
    // Version 2 of the pull watermark: builds before this filtered on created_at,
    // which stranded every edit ever made on the server. Re-reading everything
    // once fixes the devices already in the field, and costs one screen of data.
    const WATERMARK_VERSION = 2
    const versionKey = 'sra_pull_watermark_version'
    let full = false
    try {
      const seen = Number(localStorage.getItem(versionKey) ?? 0)
      if (seen < WATERMARK_VERSION) {
        await resetPullCheckpoints(targetDb)
        localStorage.setItem(versionKey, String(WATERMARK_VERSION))
        full = true
      }
    } catch {
      /* storage blocked; carry on with the incremental pull */
    }

    const pulled = await runPullDown(targetDb, client, { full })
    summary.pulled = pulled.rows
    summary.pulledTables = pulled.tables
    summary.needsSignIn = Boolean(pulled.needsSignIn)
    summary.pullError = pulled.errors.length ? pulled.errors.join('; ') : null
  } catch (err) {
    summary.pulled = 0
    summary.pullError = err instanceof Error ? err.message : String(err)
  }

  await targetDb.app_meta.put({ key: 'last_sync_at', value: nowISO(), updated_at: nowISO() })
  return summary
}

async function pushItem(
  actionType: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
  client: SupabaseClient,
  targetDb: SraCarpetsDatabase
): Promise<PushOutcome> {
  // The database functions in 002_rpc_and_rls.sql are idempotent on the key.
  const fn = ACTION_RPC[actionType]
  if (!fn) return 'queued'

  const { data, error } = await client.rpc(fn, {
    p_idempotency_key: idempotencyKey,
    p_payload: payload,
  })
  if (error) {
    // Another device already owns this invoice number or SKU. The server is the
    // only place that can arbitrate, so ask it for the next free one, rename
    // the local row and let the retry land. The local reference is kept, so the
    // counter's paperwork still matches.
    if (/duplicate key value/i.test(error.message)) {
      const renumbered = await resolveDuplicateNumber(payload, error.message, client, targetDb)
      if (renumbered) {
        const retryPayload = await buildSyncPayload(actionType, payload, targetDb)
        const retry = await client.rpc(fn, { p_idempotency_key: idempotencyKey, p_payload: retryPayload })
        if (!retry.error) return 'synced'
        await markOutboxFailed(idempotencyKeyFor(idempotencyKey), retry.error.message, false, targetDb).catch(() => undefined)
        throw new Error(retry.error.message)
      }
    }
    await markOutboxFailed(idempotencyKeyFor(idempotencyKey), error.message, false, targetDb).catch(() => undefined)
    throw new Error(error.message)
  }

  const assigned = data as
    | { sku?: string; invoice_number?: string; local_reference?: string; conflict?: boolean; reason?: string }
    | null

  if (assigned?.conflict) {
    const outbox = await targetDb.sync_outbox.where('idempotency_key').equals(idempotencyKey).first()
    await targetDb.sync_conflicts.put({
      id: `conflict:${idempotencyKey}`,
      outbox_id: outbox?.id,
      device_code: outbox?.device_code ?? 'UNKNOWN',
      // The server rejected the shape of the record, not its quantities. Calling
      // this 'insufficient stock' sent the shop looking for missing goods that
      // were never missing.
      conflict_type: 'record_version_mismatch',
      entity_type: actionType,
      entity_id: idempotencyKey,
      local_payload: payload,
      server_state: { reason: assigned.reason ?? 'Server rejected the action.' },
      resolution_status: 'needs_review',
      created_at: nowISO(),
    })
    if (outbox) {
      await targetDb.sync_outbox.put({ ...outbox, status: 'conflict', error_message: assigned.reason })
    }
    return 'conflict'
  }

  // Permanent identifiers assigned by the server map back to local temporary references.
  if (assigned?.local_reference && assigned.invoice_number) {
    await targetDb.id_map.put({
      key: `invoice:${assigned.local_reference}`,
      local_value: assigned.local_reference,
      server_value: assigned.invoice_number,
      mapped_at: nowISO(),
    })
    const sale = await targetDb.sales.where('local_receipt_ref').equals(assigned.local_reference).first()
    if (sale && !sale.invoice_number) {
      await targetDb.sales.put({ ...sale, invoice_number: assigned.invoice_number, sync_status: 'synced' })
    }
  }
  if (assigned?.sku && typeof payload.local_temp_sku === 'string') {
    await targetDb.id_map.put({
      key: `sku:${payload.local_temp_sku}`,
      local_value: payload.local_temp_sku,
      server_value: assigned.sku,
      mapped_at: nowISO(),
    })
  }

  return 'synced'
}

function idempotencyKeyFor(k: string): string {
  return k
}

/**
 * Reassign a number the server rejected, then let the caller retry.
 * Returns true when a rename was applied.
 */
async function resolveDuplicateNumber(
  payload: Record<string, unknown>,
  message: string,
  client: SupabaseClient,
  targetDb: SraCarpetsDatabase
): Promise<boolean> {
  // --- invoice number collision ---
  if (/sales_invoice_number_key/i.test(message) || /invoice_number/i.test(message)) {
    const sale = (payload.sale ?? {}) as Record<string, unknown>
    const saleId = sale.id as string | undefined
    if (!saleId) return false

    const settings = await getBusinessSettings(targetDb)
    const prefix = (settings.invoice_prefix ?? 'SRA').replace(/\/$/, '')
    const fiscalYear = settings.fiscal_year ?? '2026-27'

    const { data, error } = await client.rpc('rpc_assign_invoice_number', {
      p_sale_id: saleId,
      p_prefix: prefix,
      p_fiscal_year: fiscalYear,
    })
    if (error || !data) return false

    const assigned = data as string
    // keep the local reference so the printed memo and the cloud agree
    const localRef = (sale.local_receipt_ref as string | undefined) ?? (sale.invoice_number as string | undefined) ?? null
    await targetDb.sales.update(saleId, {
      invoice_number: assigned,
      local_receipt_ref: localRef,
    } as never)
    return true
  }

  // --- temporary SKU collision ---
  // local_temp_sku only exists to label a row before it reaches the cloud. Two
  // devices can mint the same value, so on a clash the cloud's copy wins and
  // this row drops its marker rather than failing forever.
  if (/local_temp_sku_key/i.test(message)) {
    const product = payload.product as Record<string, unknown> | undefined
    const variants = (payload.variants as Array<Record<string, unknown>> | undefined) ?? []
    if (product?.id) {
      await targetDb.products.update(product.id as string, { local_temp_sku: undefined } as never)
      if (product) delete (product as Record<string, unknown>).local_temp_sku
    }
    for (const v of variants) {
      if (v.id) {
        await targetDb.product_variants.update(v.id as string, { local_temp_sku: undefined } as never)
        delete (v as Record<string, unknown>).local_temp_sku
      }
    }
    return product?.id !== undefined
  }

  // --- SKU collision ---
  if (/products_sku_key/i.test(message) || /variant_sku/i.test(message)) {
    const product = (payload.product ?? payload.variant) as Record<string, unknown> | undefined
    if (!product) return false
    const sku = (product.sku ?? product.variant_sku) as string | undefined
    const id = (product.id ?? product.product_id) as string | undefined
    if (!sku || !id) return false

    const series = sku.replace(/\d+$/, '')
    const { data, error } = await client.rpc('rpc_assign_sku', { p_series: series, p_owner_id: id })
    if (error || !data) return false

    const fresh = data as string
    if (payload.product) {
      await targetDb.products.update(id, { sku: fresh } as never)
      const variants = (payload.variants as Array<Record<string, unknown>> | undefined) ?? []
      if (variants.length === 1) {
        await targetDb.product_variants.update(variants[0].id as string, { variant_sku: fresh } as never)
      }
    } else if (payload.variant) {
      await targetDb.product_variants.update(id, { variant_sku: fresh } as never)
    }
    return true
  }

  return false
}

const ACTION_RPC: Record<string, string> = {
  upsert_category: 'rpc_push_master_record',
  upsert_stock_balance: 'rpc_push_master_record',
  upsert_stock_lot: 'rpc_push_master_record',
  upsert_product: 'rpc_push_master_record',
  upsert_customer: 'rpc_push_master_record',
  upsert_supplier: 'rpc_push_master_record',
  upsert_location: 'rpc_push_master_record',
  upsert_staff: 'rpc_push_master_record',
  post_purchase: 'rpc_post_purchase',
  post_purchase_return: 'rpc_post_purchase_return',
  post_transfer: 'rpc_post_transfer',
  post_stock_adjustment: 'rpc_post_stock_adjustment',
  post_sale: 'rpc_post_sale',
  post_sale_return: 'rpc_post_sale_return',
  post_payment: 'rpc_post_payment',
  post_expense: 'rpc_post_expense',
  post_cash_session: 'rpc_post_cash_session',
  resolve_cost: 'rpc_resolve_provisional_lot_cost',
  post_summary: 'rpc_post_summary',
}

/**
 * Assigns the permanent invoice number to a bill that was posted offline.
 * Called after the server accepts the sale; keeps the local reference alongside.
 */
export async function assignPermanentInvoiceNumber(
  saleId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<string | null> {
  const sale = await targetDb.sales.get(saleId)
  if (!sale) return null
  if (sale.invoice_number) return sale.invoice_number
  const settings = await getBusinessSettings(targetDb)
  return targetDb.transaction('rw', targetDb.sales, targetDb.id_map, targetDb.sequences, async () => {
    const number = await nextInvoiceNumber(settings.invoice_prefix, settings.fiscal_year, targetDb)
    await targetDb.sales.put({ ...sale, invoice_number: number })
    await targetDb.id_map.put({
      key: `invoice:${sale.local_receipt_ref}`,
      local_value: sale.local_receipt_ref,
      server_value: number,
      mapped_at: nowISO(),
    })
    return number
  })
}
