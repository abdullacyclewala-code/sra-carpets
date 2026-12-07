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
  processed: number
  synced: number
  failed: number
  conflicts: number
  remaining: number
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
  if (!isBrowserOnline()) {
    summary.remaining = await targetDb.sync_outbox.where('status').anyOf('pending', 'failed').count()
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
    summary.remaining = pending.length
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

  summary.remaining = await targetDb.sync_outbox.where('status').anyOf('pending', 'failed').count()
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
      conflict_type: 'insufficient_stock',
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

const ACTION_RPC: Record<string, string> = {
  upsert_category: 'rpc_push_master_record',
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
