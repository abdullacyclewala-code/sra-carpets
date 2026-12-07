import type { AuditLog, SyncOutboxItem, StaffMember } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getDeviceCode } from '../db/dexie'
import { uuid, nowISO } from '../lib/ids'
import { nextSequence } from './sequences'

export async function writeAudit(
  input: {
    action: string
    entityType: string
    entityId: string
    locationId?: string | null
    actor?: StaffMember | null
    actorName?: string
    oldValues?: Record<string, unknown> | null
    newValues?: Record<string, unknown> | null
    reason?: string
  },
  targetDb: SraCarpetsDatabase = db
): Promise<AuditLog> {
  const device = await getDeviceCode(targetDb)
  const log: AuditLog = {
    id: uuid(),
    action: input.action,
    entity_type: input.entityType,
    entity_id: input.entityId,
    location_id: input.locationId ?? null,
    actor_id: input.actor?.id ?? null,
    actor_name_snapshot: input.actor?.full_name ?? input.actorName ?? 'System',
    old_values: input.oldValues ?? null,
    new_values: input.newValues ?? null,
    reason: input.reason,
    device_id: device,
    created_at: nowISO(),
  }
  await targetDb.audit_logs.put(log)
  return log
}

const TIER_FOR_ACTION: Record<string, 1 | 2 | 3 | 4> = {
  upsert_stock_balance: 2,
  upsert_stock_lot: 2,
  upsert_staff: 1,
  upsert_location: 1,
  upsert_category: 1,
  upsert_product: 1,
  upsert_customer: 1,
  upsert_supplier: 1,
  post_purchase: 2,
  post_purchase_return: 2,
  post_transfer: 2,
  post_stock_adjustment: 2,
  post_sale: 3,
  post_sale_return: 3,
  post_payment: 3,
  post_expense: 3,
  post_cash_session: 3,
  resolve_cost: 3,
  post_summary: 4,
}

/**
 * Section 11 — Outbox writer. Every durable business action is queued with its
 * dependency tier, device, sequence, payload, retry state and idempotency key.
 */
export async function enqueueOutbox(
  input: {
    actionType: string
    idempotencyKey: string
    payload: Record<string, unknown>
  },
  targetDb: SraCarpetsDatabase = db
): Promise<SyncOutboxItem> {
  const device = await getDeviceCode(targetDb)
  const seq = await nextSequence('outbox:global', targetDb)
  const item: SyncOutboxItem = {
    id: uuid(),
    device_code: device,
    sequence_num: seq,
    dependency_tier: TIER_FOR_ACTION[input.actionType] ?? 3,
    action_type: input.actionType,
    idempotency_key: input.idempotencyKey,
    payload: input.payload,
    status: 'pending',
    retry_count: 0,
    local_created_at: nowISO(),
  }
  await targetDb.sync_outbox.put(item)
  return item
}

export async function markOutboxSynced(outboxId: string, targetDb: SraCarpetsDatabase = db): Promise<void> {
  const row = await targetDb.sync_outbox.get(outboxId)
  if (!row) return
  await targetDb.sync_outbox.put({
    ...row,
    status: 'synced',
    server_accepted_at: nowISO(),
    error_message: undefined,
  })
}

export async function markOutboxFailed(
  outboxId: string,
  errorMessage: string,
  conflict = false,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  const row = await targetDb.sync_outbox.get(outboxId)
  if (!row) return
  await targetDb.sync_outbox.put({
    ...row,
    status: conflict ? 'conflict' : 'failed',
    retry_count: row.retry_count + 1,
    error_message: errorMessage,
  })
}
