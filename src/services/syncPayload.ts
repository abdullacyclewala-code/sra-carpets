import type { SraCarpetsDatabase } from '../db/dexie'

/**
 * Outbox items historically carried only identifiers (`{ sale_id }`), which is
 * enough for a device to know *what* happened but not enough for a server to
 * write anything — the row itself never left the device.
 *
 * This module turns an identifier-only payload into the full records the RPCs
 * need, read from the local database at push time. It is deliberately
 * best-effort: a missing child row must not block the parent from syncing, so
 * absent collections are simply omitted.
 */

/** Plain record shape used for wire payloads. */
type Row = Record<string, unknown>

const asArray = <T,>(rows: T[] | undefined | null): T[] => (Array.isArray(rows) ? rows : [])

/** Strip undefined values before sending; domain types are accepted as-is. */
function clean<T>(row: T | undefined): Record<string, unknown> | undefined {
  if (!row) return undefined
  const out: Row = {}
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    if (v === undefined) continue
    out[k] = v
  }
  return out
}

function cleanMany<T>(rows: T[]): Array<Record<string, unknown>> {
  return rows.map((r) => clean(r)).filter((r): r is Record<string, unknown> => Boolean(r))
}

/**
 * Build the server payload for an outbox item.
 * Returns the original payload unchanged when no enrichment rule matches.
 */
export async function buildSyncPayload(
  actionType: string,
  payload: Record<string, unknown>,
  targetDb: SraCarpetsDatabase
): Promise<Record<string, unknown>> {
  switch (actionType) {
    case 'post_sale': {
      const saleId = payload.sale_id as string | undefined
      if (!saleId) return payload
      const sale = await targetDb.sales.get(saleId)
      if (!sale) return payload
      const [items, salePayments] = await Promise.all([
        targetDb.sale_items.where('sale_id').equals(saleId).toArray(),
        targetDb.sale_payments.where('sale_id').equals(saleId).toArray(),
      ])
      const paymentIds = [...new Set(asArray(salePayments).map((p) => p.payment_id).filter(Boolean))] as string[]
      const payments = paymentIds.length ? await targetDb.payments.bulkGet(paymentIds) : []
      return {
        sale: clean(sale),
        items: cleanMany(items),
        payments: cleanMany(payments.filter((p): p is NonNullable<typeof p> => Boolean(p))),
        sale_payments: cleanMany(salePayments),
      }
    }

    case 'post_sale_return': {
      // Some paths already send the row; only enrich the identifier-only shape.
      if (payload.sales_return) return payload
      const fromInput = (payload.return_input as Row | undefined)?.result as Row | undefined
      const returnId = (payload.return_id as string | undefined) ?? (fromInput?.id as string | undefined)
      if (!returnId) return payload
      const salesReturn = await targetDb.sales_returns.get(returnId)
      if (!salesReturn) return payload
      const items = await targetDb.sales_return_items.where('sales_return_id').equals(returnId).toArray()
      return { sales_return: clean(salesReturn), items: cleanMany(items) }
    }

    case 'post_purchase': {
      const purchaseId = payload.purchase_id as string | undefined
      if (!purchaseId) return payload
      const purchase = await targetDb.purchases.get(purchaseId)
      if (!purchase) return payload
      const items = await targetDb.purchase_items.where('purchase_id').equals(purchaseId).toArray()
      return { purchase: clean(purchase), items: cleanMany(items) }
    }

    case 'post_transfer': {
      const transferId = payload.transfer_id as string | undefined
      if (!transferId) return payload
      const transfer = await targetDb.stock_transfers.get(transferId)
      if (!transfer) return payload
      const items = await targetDb.stock_transfer_items.where('transfer_id').equals(transferId).toArray()
      return { transfer: clean(transfer), items: cleanMany(items) }
    }

    case 'post_expense': {
      const expenseId = payload.expense_id as string | undefined
      if (!expenseId) return payload
      const expense = await targetDb.expenses.get(expenseId)
      return expense ? { expense: clean(expense) } : payload
    }

    case 'post_cash_session': {
      // Cash-session and handover pushes both funnel through this action.
      if (payload.cash_session) {
        const id = (payload.cash_session as Row).id as string | undefined
        const fresh = id ? await targetDb.cash_sessions.get(id) : undefined
        return { cash_session: clean(fresh ?? (payload.cash_session as Row)) }
      }
      if (payload.handover) {
        const id = (payload.handover as Row).id as string | undefined
        const fresh = id ? await targetDb.cash_handovers.get(id) : undefined
        return { handover: clean(fresh ?? (payload.handover as Row)) }
      }
      return payload
    }

    case 'post_payment': {
      const payment = payload.payment as Row | undefined
      if (!payment?.id) return payload
      const fresh = await targetDb.payments.get(payment.id as string)
      return { payment: clean(fresh ?? payment), allocations: asArray(payload.allocations as Row[] | undefined) }
    }

    case 'post_stock_adjustment': {
      const adjustmentId = payload.adjustment_id as string | undefined
      if (!adjustmentId) return payload
      const adjustment = await targetDb.stock_adjustments.get(adjustmentId)
      return adjustment ? { adjustment: clean(adjustment) } : payload
    }

    case 'resolve_cost': {
      const lotId = (payload.lot_id as string | undefined) ?? ((payload.lot as Row | undefined)?.id as string | undefined)
      if (!lotId) return payload
      const lot = await targetDb.stock_lots.get(lotId)
      return lot ? { lot: clean(lot) } : payload
    }

    case 'post_summary': {
      const summary = payload.summary as Row | undefined
      return summary ? { summary: clean(summary) } : payload
    }

    case 'upsert_location': {
      // Older builds queued a flattened stub ({ location_id, name }) that the
      // server rejects as an unrecognised master record. Rebuild the real row
      // from this device's copy so those items heal on the next sync instead of
      // sitting in the outbox for ever.
      if (typeof payload.table === 'string') return payload
      const id = (payload.location_id ?? payload.id) as string | undefined
      const row = id ? await targetDb.locations.get(id) : undefined
      if (row) return { table: 'locations', row: clean(row) ?? {} }
      const staffId = payload.staff_id as string | undefined
      if (staffId) {
        const staff = await targetDb.staff_members.get(staffId)
        const patch: Row = { id: staffId }
        if (payload.is_active !== undefined) patch.is_active = payload.is_active
        if (payload.full_name !== undefined) patch.full_name = payload.full_name
        if (staff && payload.is_active === undefined) {
          patch.is_active = staff.is_active
          patch.full_name = staff.full_name
        }
        return { table: 'staff_members', row: patch }
      }
      return payload
    }

    case 'upsert_staff': {
      // Same healing rule as locations: send the row, never the stub.
      if (typeof payload.table === 'string') return payload
      const id = (payload.staff_id ?? payload.id) as string | undefined
      if (!id) return payload
      const staff = await targetDb.staff_members.get(id)
      const patch: Row = { id }
      if (staff) {
        patch.full_name = staff.full_name
        patch.role = staff.role
        patch.is_active = staff.is_active
        patch.phone = staff.phone ?? null
      }
      // an explicit flag in the original payload always wins
      if (payload.is_active !== undefined) patch.is_active = payload.is_active
      if (payload.full_name !== undefined) patch.full_name = payload.full_name
      return { table: 'staff_members', row: patch }
    }

    default:
      // Master records (products, customers, suppliers, categories) already
      // carry their rows from the catalog service.
      return payload
  }
}

/**
 * A stock balance is a small counter row, not a document. Publishing it lets a
 * second device know what is on hand and sell it without re-entering stock.
 */
export function stockBalancePayload(balance: {
  id: string
  variant_id: string
  holder_key: string
  location_id?: string | null
  stock_pool_id?: string | null
  sellable_qty: number
  damaged_qty: number
  in_transit_qty: number
  holder_type: string
  has_negative_override: boolean
  updated_at: string
}) {
  return {
    table: 'stock_balances',
    row: {
      id: balance.id,
      variant_id: balance.variant_id,
      holder_key: balance.holder_key,
      holder_type: balance.holder_type,
      location_id: balance.location_id ?? null,
      stock_pool_id: balance.stock_pool_id ?? null,
      sellable_qty: balance.sellable_qty,
      damaged_qty: balance.damaged_qty,
      in_transit_qty: balance.in_transit_qty,
      has_negative_override: balance.has_negative_override,
      updated_at: balance.updated_at,
    },
  }
}

/**
 * A stock layer (lot) is the actual goods: which product, where it is sitting
 * and how much of it is left. Publishing both the lot and its running total is
 * what lets a second device sell real stock instead of a phantom count.
 */
export function stockLotPayload(lot: {
  id: string
  variant_id: string
  holder_key: string
  holder_type: string
  location_id?: string | null
  stock_pool_id?: string | null
  source_type: string
  source_id?: string
  received_at: string
  initial_qty: number
  remaining_qty: number
  unit_cost?: number | null
  freight_allocated_per_unit: number
  landed_unit_cost?: number | null
  is_provisional_cost: boolean
  created_at: string
}) {
  return {
    table: 'stock_lots',
    row: {
      id: lot.id,
      variant_id: lot.variant_id,
      holder_key: lot.holder_key,
      holder_type: lot.holder_type,
      location_id: lot.location_id ?? null,
      stock_pool_id: lot.stock_pool_id ?? null,
      source_type: lot.source_type,
      source_id: lot.source_id ?? null,
      received_at: lot.received_at,
      initial_qty: lot.initial_qty,
      remaining_qty: lot.remaining_qty,
      unit_cost: lot.unit_cost ?? null,
      freight_allocated_per_unit: lot.freight_allocated_per_unit,
      landed_unit_cost: lot.landed_unit_cost ?? null,
      is_provisional_cost: lot.is_provisional_cost,
      created_at: lot.created_at,
    },
  }
}
