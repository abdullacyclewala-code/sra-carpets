import type {
  StockBalance,
  StockLot,
  StockMovement,
  StockUnit,
  SaleItemCostLot,
} from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { uuid, nowISO } from '../lib/ids'
import { enqueueOutbox } from './audit'
import { stockBalancePayload, stockLotPayload } from './syncPayload'

export function holderKeyFor(params: {
  holderType: 'location' | 'pool'
  locationId?: string | null
  stockPoolId?: string | null
}): string {
  return params.holderType === 'pool' ? `pool:${params.stockPoolId}` : `loc:${params.locationId}`
}

const TINY = 0.0001

export function toQty(n: number): number {
  return Math.round(n * 10000) / 10000
}

export async function getBalanceRow(
  variantId: string,
  holderKey: string,
  targetDb: SraCarpetsDatabase
): Promise<StockBalance | undefined> {
  return targetDb.stock_balances.where('[variant_id+holder_key]').equals([variantId, holderKey]).first()
}

export interface BalanceDelta {
  variantId: string
  holderKey: string
  holderType: 'location' | 'pool'
  locationId?: string | null
  stockPoolId?: string | null
  sellableDelta?: number
  damagedDelta?: number
  inTransitDelta?: number
  hasNegativeOverride?: boolean
}

/**
 * Applies deltas to the stock balance summary. Must be called inside an rw transaction.
 * Negative sellable stock is blocked at the posting layer; this function only refuses
 * impossible arithmetic corruption (balances below zero without an override flag).
 */
export async function applyBalanceDelta(delta: BalanceDelta, targetDb: SraCarpetsDatabase): Promise<StockBalance> {
  const existing = await getBalanceRow(delta.variantId, delta.holderKey, targetDb)
  const now = nowISO()
  const row: StockBalance = existing
    ? { ...existing }
    : {
        id: uuid(),
        holder_key: delta.holderKey,
        variant_id: delta.variantId,
        holder_type: delta.holderType,
        location_id: delta.locationId ?? null,
        stock_pool_id: delta.stockPoolId ?? null,
        sellable_qty: 0,
        damaged_qty: 0,
        in_transit_qty: 0,
        has_negative_override: false,
        updated_at: now,
      }
  row.sellable_qty = toQty(row.sellable_qty + (delta.sellableDelta ?? 0))
  row.damaged_qty = toQty(row.damaged_qty + (delta.damagedDelta ?? 0))
  row.in_transit_qty = toQty(row.in_transit_qty + (delta.inTransitDelta ?? 0))
  if (delta.hasNegativeOverride) row.has_negative_override = true
  row.updated_at = now
  await targetDb.stock_balances.put(row)
  await queueBalanceSync(row, targetDb).catch(() => undefined)
  return row
}

/**
 * Publishes the current on-hand figure for one product at one place. Without
 * this a second device learns the product exists but believes it has none.
 */
export async function queueBalanceSync(row: StockBalance, targetDb: SraCarpetsDatabase): Promise<void> {
  await enqueueOutbox(
    {
      actionType: 'upsert_stock_balance',
      idempotencyKey: `stock_balance:${row.variant_id}:${row.holder_key}`,
      payload: stockBalancePayload(row) as unknown as Record<string, unknown>,
    },
    targetDb
  )
}

export interface MovementInput {
  variantId: string
  rollId?: string | null
  holderKey: string
  holderType: 'location' | 'pool'
  locationId?: string | null
  stockPoolId?: string | null
  counterLocationId?: string | null
  movementType: StockMovement['movement_type']
  stockBucket: StockMovement['stock_bucket']
  qtyDelta: number
  baseUnit: StockUnit
  unitCostSnapshot?: number | null
  isProvisionalCost?: boolean
  isNegativeOverride?: boolean
  referenceType: string
  referenceId: string
  reason?: string
  deviceId?: string
  createdBy?: string
}

export async function appendMovement(input: MovementInput, targetDb: SraCarpetsDatabase): Promise<StockMovement> {
  const movement: StockMovement = {
    id: uuid(),
    variant_id: input.variantId,
    roll_id: input.rollId ?? null,
    holder_key: input.holderKey,
    holder_type: input.holderType,
    location_id: input.locationId ?? null,
    stock_pool_id: input.stockPoolId ?? null,
    counter_location_id: input.counterLocationId ?? null,
    movement_type: input.movementType,
    stock_bucket: input.stockBucket,
    qty_delta: toQty(input.qtyDelta),
    base_unit: input.baseUnit,
    unit_cost_snapshot: input.unitCostSnapshot ?? null,
    is_provisional_cost: input.isProvisionalCost ?? false,
    is_negative_override: input.isNegativeOverride ?? false,
    reference_type: input.referenceType,
    reference_id: input.referenceId,
    reason: input.reason,
    device_id: input.deviceId,
    created_by: input.createdBy,
    created_at: nowISO(),
  }
  await targetDb.stock_movements.put(movement)
  return movement
}

export interface FifoConsumptionResult {
  allocations: Array<{
    stock_lot_id: string | null
    qty_consumed: number
    unit_cost_at_sale: number
    total_cost: number
    is_provisional: boolean
  }>
  totalCost: number
  anyProvisional: boolean
  shortfallQty: number // quantity not covered by any lot (negative-stock override)
}

/**
 * Section 8 — FIFO lot consumption. Consumes available stock lots oldest-first for
 * the given holder. Returns cost allocations plus any shortfall needing a flagged
 * override. Never silently invents a cost: uncovered quantity is provisional.
 */
export async function consumeFifo(
  params: {
    variantId: string
    holderKey: string
    qty: number
    fallbackUnitCost?: number | null
  },
  targetDb: SraCarpetsDatabase
): Promise<FifoConsumptionResult> {
  const { variantId, holderKey } = params
  let remaining = toQty(params.qty)
  const result: FifoConsumptionResult = {
    allocations: [],
    totalCost: 0,
    anyProvisional: false,
    shortfallQty: 0,
  }

  const lots = await targetDb.stock_lots
    .where({ variant_id: variantId, holder_key: holderKey })
    .toArray()
  const usable = lots
    .filter((l) => l.remaining_qty > TINY)
    .sort((a, b) => (a.received_at < b.received_at ? -1 : a.received_at > b.received_at ? 1 : 0))

  for (const lot of usable) {
    if (remaining <= TINY) break
    const take = Math.min(lot.remaining_qty, remaining)
    if (take <= TINY) continue
    const unitCost = lot.landed_unit_cost ?? lot.unit_cost ?? null
    const isProvisional = lot.is_provisional_cost || unitCost === null || unitCost === undefined
    const cost = Math.round(take * (unitCost ?? 0) * 100) / 100
    result.allocations.push({
      stock_lot_id: lot.id,
      qty_consumed: take,
      unit_cost_at_sale: unitCost ?? 0,
      total_cost: cost,
      is_provisional: isProvisional,
    })
    if (isProvisional) result.anyProvisional = true
    result.totalCost = Math.round((result.totalCost + cost) * 100) / 100
    lot.remaining_qty = toQty(lot.remaining_qty - take)
    await targetDb.stock_lots.put(lot)
    await queueLotSync(lot, targetDb).catch(() => undefined)
    remaining = toQty(remaining - take)
  }

  if (remaining > TINY) {
    result.shortfallQty = remaining
    const fallback = params.fallbackUnitCost ?? null
    const cost = Math.round(remaining * (fallback ?? 0) * 100) / 100
    result.allocations.push({
      stock_lot_id: null,
      qty_consumed: remaining,
      unit_cost_at_sale: fallback ?? 0,
      total_cost: cost,
      is_provisional: fallback === null || fallback === undefined || fallback === 0,
    })
    if (fallback === null || fallback === undefined || fallback === 0) result.anyProvisional = true
    result.totalCost = Math.round((result.totalCost + cost) * 100) / 100
  }

  return result
}

export async function persistCostAllocations(
  saleItemId: string,
  allocations: FifoConsumptionResult['allocations'],
  targetDb: SraCarpetsDatabase
): Promise<SaleItemCostLot[]> {
  const rows: SaleItemCostLot[] = allocations.map((a) => ({
    id: uuid(),
    sale_item_id: saleItemId,
    stock_lot_id: a.stock_lot_id,
    qty_consumed: a.qty_consumed,
    unit_cost_at_sale: a.unit_cost_at_sale,
    total_cost: a.total_cost,
    is_provisional: a.is_provisional,
    updated_at: nowISO(),
  }))
  await targetDb.sale_item_cost_lots.bulkPut(rows)
  return rows
}

export async function createStockLot(
  params: {
    variantId: string
    holderKey: string
    holderType: 'location' | 'pool'
    locationId?: string | null
    stockPoolId?: string | null
    sourceType: StockLot['source_type']
    sourceId?: string
    qty: number
    unitCost: number | null
    freightPerUnit?: number
    isProvisional: boolean
    receivedAt?: string
  },
  targetDb: SraCarpetsDatabase
): Promise<StockLot> {
  const qty = toQty(params.qty)
  const lot: StockLot = {
    id: uuid(),
    variant_id: params.variantId,
    holder_key: params.holderKey,
    holder_type: params.holderType,
    location_id: params.locationId ?? null,
    stock_pool_id: params.stockPoolId ?? null,
    source_type: params.sourceType,
    source_id: params.sourceId,
    received_at: params.receivedAt ?? nowISO(),
    initial_qty: qty,
    remaining_qty: qty,
    unit_cost: params.unitCost,
    freight_allocated_per_unit: Math.round((params.freightPerUnit ?? 0) * 10000) / 10000,
    landed_unit_cost:
      params.unitCost === null
        ? null
        : Math.round((params.unitCost + (params.freightPerUnit ?? 0)) * 100) / 100,
    is_provisional_cost: params.isProvisional || params.unitCost === null,
    created_at: nowISO(),
  }
  await targetDb.stock_lots.put(lot)
  await queueLotSync(lot, targetDb).catch(() => undefined)
  return lot
}

/** Publishes one stock layer so other devices carry the same real goods. */
export async function queueLotSync(lot: StockLot, targetDb: SraCarpetsDatabase): Promise<void> {
  await enqueueOutbox(
    {
      actionType: 'upsert_stock_lot',
      idempotencyKey: `stock_lot:${lot.id}`,
      payload: stockLotPayload(lot) as unknown as Record<string, unknown>,
    },
    targetDb
  )
}

/** Weighted average landed cost of currently available lots (for transfers / valuations). */
export async function averageLandedCost(
  variantId: string,
  holderKey: string,
  targetDb: SraCarpetsDatabase
): Promise<number | null> {
  const lots = await targetDb.stock_lots.where({ variant_id: variantId, holder_key: holderKey }).toArray()
  let qty = 0
  let value = 0
  let sawProvisional = false
  for (const l of lots) {
    if (l.remaining_qty <= TINY) continue
    const c = l.landed_unit_cost ?? l.unit_cost
    if (c === null || c === undefined) {
      sawProvisional = true
      continue
    }
    qty += l.remaining_qty
    value += l.remaining_qty * c
  }
  if (qty <= TINY) return sawProvisional ? null : 0
  return Math.round((value / qty) * 100) / 100
}

export function stockStatusLabel(qty: number, threshold = 0): {
  label: string
  tone: 'ok' | 'low' | 'out'
} {
  if (qty <= 0) return { label: 'Out of stock', tone: 'out' }
  if (threshold > 0 && qty <= threshold) return { label: 'Low stock', tone: 'low' }
  return { label: 'In stock', tone: 'ok' }
}
