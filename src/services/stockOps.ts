import type {
  ProductVariant,
  Roll,
  StaffMember,
  StockAdjustment,
  StockCount,
  StockTransfer,
  StockTransferItem,
  StockUnit,
} from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings, getDeviceCode, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit, enqueueOutbox } from './audit'
import { nextDocumentNumber } from './sequences'
import {
  appendMovement,
  applyBalanceDelta,
  averageLandedCost,
  consumeFifo,
  createStockLot,
  holderKeyFor,
  toQty,
} from './inventory'
import { postJournal } from './journal'

async function resolveHolder(locationId: string, targetDb: SraCarpetsDatabase) {
  const location = await targetDb.locations.get(locationId)
  if (!location) throw new BusinessRuleError('Location not found.', 'NOT_FOUND')
  if (location.stock_mode === 'shared_pool' && location.stock_pool_id) {
    return {
      holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: location.stock_pool_id }),
      holderType: 'pool' as const,
      locationId: null as string | null,
      stockPoolId: location.stock_pool_id as string | null,
      location,
    }
  }
  return {
    holderKey: holderKeyFor({ holderType: 'location', locationId: location.id }),
    holderType: 'location' as const,
    locationId: location.id as string | null,
    stockPoolId: null as string | null,
    location,
  }
}


/**
 * A shared pile is one physical shelf. If two counters were charged different
 * prices for the same goods, whichever sells first consumes the other's
 * cheaper layer and the shop quietly loses the difference. One pile, one price
 * — a counter that needs its own price keeps its own stock instead.
 *
 * Only an explicitly typed counter price is policed. Goods sent "at cost" are
 * priced by whatever the shop paid, and the shop legitimately buys at two
 * prices over time; that is ordinary FIFO, not a mistake.
 */
async function assertOnePricePerPile(
  params: { variantId: string; holderKey: string; incomingCost: number | null; excludeTransferId?: string },
  targetDb: SraCarpetsDatabase
): Promise<void> {
  if (params.incomingCost === null) return
  const arriving = new Set<string>()
  if (params.excludeTransferId) {
    const siblings = await targetDb.stock_transfer_items
      .where('transfer_id')
      .equals(params.excludeTransferId)
      .toArray()
    for (const s of siblings) if (s.variant_id === params.variantId) arriving.add(s.id)
  }
  const lots = await targetDb.stock_lots
    .where({ variant_id: params.variantId, holder_key: params.holderKey })
    .toArray()
  for (const lot of lots) {
    if (lot.remaining_qty <= 0.0005) continue
    if (lot.source_id && arriving.has(lot.source_id)) continue
    if (lot.source_type !== 'transfer' || !lot.source_id) continue
    const sourceItems = await targetDb.stock_transfer_items
      .where('transfer_id')
      .equals(lot.source_id)
      .toArray()
    const source = sourceItems.find((i) => i.variant_id === lot.variant_id)
    // sent at cost — the price is the shop's own cost, which may differ per
    // purchase; that is normal FIFO and must not be blocked
    if (!source || source.counter_unit_cost === null || source.counter_unit_cost === undefined) continue
    if (Math.abs(params.incomingCost - source.counter_unit_cost) > 0.005) {
      throw new BusinessRuleError(
        `These goods are already in this shared pile at ₹${source.counter_unit_cost.toFixed(2)} each, ` +
          `and you are sending at ₹${params.incomingCost.toFixed(2)}. ` +
          'A shared pile can only hold one price per item. Send at the same price, ' +
          'or give this counter its own stock if it needs a different price.'
      )
    }
  }
}

export interface OpeningStockInput {
  variant_id: string
  location_id: string
  qty: number
  unit: StockUnit
  unit_cost?: number | null
  roll_width_ft?: number | null
  roll_original_length_ft?: number | null
  roll_quantity?: number | null
  notes?: string
}

/**
 * Section 5 — Opening stock: verified starting quantity, date, cost basis if known,
 * and location. Creates a real FIFO lot so costing stays traceable.
 */
export async function postOpeningStock(
  input: OpeningStockInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can enter opening stock.', 'PERMISSION')
  if (!(input.qty > 0)) throw new BusinessRuleError('Opening quantity must be greater than zero.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const variant = await targetDb.product_variants.get(input.variant_id)
    if (!variant) throw new BusinessRuleError('Product not found.', 'NOT_FOUND')
    const validUnits =
      Array.isArray(variant.allowed_sale_units) && variant.allowed_sale_units.length
        ? variant.allowed_sale_units
        : [variant.base_unit]
    if (!validUnits.includes(input.unit) && input.unit !== variant.base_unit) {
      throw new BusinessRuleError(`Use one of the product's valid units: ${validUnits.join(', ')}.`)
    }
    if (input.unit !== variant.base_unit && variant.base_unit === 'sqft' && !variant.area_sqft && !variant.width_ft) {
      throw new BusinessRuleError('Verified dimensions are required to convert this opening quantity to square feet.')
    }
    const baseQty =
      input.unit === variant.base_unit
        ? toQty(input.qty)
        : input.unit === 'metre' && variant.base_unit === 'sqft' && variant.width_ft
          ? toQty(input.qty * variant.width_ft)
          : toQty(input.qty)

    const holder = await resolveHolder(input.location_id, targetDb)
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const openingId = uuid()
    const provisional = input.unit_cost === null || input.unit_cost === undefined
    if (provisional && !settings.gst_enabled) {
      // Provisional opening cost is allowed — never invent zero as the true cost.
    }

    const lot = await createStockLot(
      {
        variantId: variant.id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        sourceType: 'opening',
        sourceId: openingId,
        qty: baseQty,
        unitCost: provisional ? null : money(input.unit_cost ?? 0),
        isProvisional: provisional,
      },
      targetDb
    )

    await appendMovement(
      {
        variantId: variant.id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        movementType: 'opening_stock',
        stockBucket: 'sellable',
        qtyDelta: baseQty,
        baseUnit: variant.base_unit,
        unitCostSnapshot: lot.landed_unit_cost,
        isProvisionalCost: provisional,
        referenceType: 'opening_stock',
        referenceId: openingId,
        reason: input.notes,
        deviceId: device,
        createdBy: actor.id,
      },
      targetDb
    )
    await applyBalanceDelta(
      {
        variantId: variant.id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        sellableDelta: baseQty,
      },
      targetDb
    )

    const product = await targetDb.products.get(variant.product_id)
    if (product?.track_rolls) {
      const width = input.roll_width_ft ?? variant.width_ft ?? 0
      const length = input.roll_original_length_ft ?? 0
      const count = Math.max(1, Math.floor(input.roll_quantity ?? 1))
      if (width <= 0 || length <= 0) {
        throw new BusinessRuleError('Roll-tracked opening stock needs a verified roll width and original length.')
      }
      const base = (await targetDb.rolls.count()) + 1
      for (let i = 0; i < count; i++) {
        const roll: Roll = {
          id: uuid(),
          roll_code: `ROLL-${String(base + i).padStart(4, '0')}`,
          variant_id: variant.id,
          stock_lot_id: lot.id,
          holder_key: holder.holderKey,
          holder_type: holder.holderType,
          location_id: holder.locationId,
          stock_pool_id: holder.stockPoolId,
          width_ft: width,
          original_length_ft: length,
          remaining_length_ft: length,
          length_unit_display: 'ft',
          cost_per_sqft: lot.landed_unit_cost !== null && lot.landed_unit_cost !== undefined ? money(lot.landed_unit_cost / width) : null,
          is_provisional_cost: provisional,
          status: 'available',
          created_at: now,
        }
        await targetDb.rolls.put(roll)
      }
    }

    if (lot.landed_unit_cost !== null && lot.landed_unit_cost !== undefined && baseQty > 0) {
      const value = money(baseQty * lot.landed_unit_cost)
      await postJournal(
        {
          reference_type: 'opening_stock',
          reference_id: openingId,
          location_id: input.location_id,
          description: `Opening stock — ${variant.variant_sku} (${baseQty} ${variant.base_unit})`,
          created_by: actor.id,
          lines: [
            { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: value, memo: 'Opening inventory' },
            { account_id: SYSTEM_IDS.ACC_EQUITY, credit: value, memo: 'Owner opening equity' },
          ],
        },
        targetDb
      )
    }

    await writeAudit(
      {
        action: 'stock.opening_posted',
        entityType: 'stock_movement',
        entityId: openingId,
        locationId: input.location_id,
        actor,
        newValues: { variant: variant.variant_sku, qty: baseQty, unit: variant.base_unit, provisional },
        reason: input.notes,
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_stock_adjustment',
        idempotencyKey: `opening:${openingId}`,
        payload: { opening_id: openingId, variant_id: variant.id, qty: baseQty },
      },
      targetDb
    )
  })
}

export interface TransferInput {
  from_location_id: string
  to_location_id: string
  items: Array<{
    variant_id: string
    qty: number
    unit: StockUnit
    roll_id?: string | null
    /**
     * What the counter pays for this line. The owner sets it above the shop's
     * cost; it becomes the counter's cost of goods so its profit is real.
     */
    counter_unit_cost?: number | null
  }>
  reason?: string
}

/** Section 5 — Dispatch: stock leaves the source and is explicitly in transit. Never duplicated. */
export async function dispatchTransfer(
  input: TransferInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<StockTransfer> {
  if (input.from_location_id === input.to_location_id) {
    throw new BusinessRuleError('Choose two different locations for a transfer.')
  }
  if (!input.items.length) throw new BusinessRuleError('Add at least one item to transfer.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const from = await resolveHolder(input.from_location_id, targetDb)
    const to = await targetDb.locations.get(input.to_location_id)
    if (!to) throw new BusinessRuleError('Destination location not found.', 'NOT_FOUND')

    const transferId = uuid()
    const transferNumber = await nextDocumentNumber('TRF', settings.invoice_prefix, targetDb)
    const transfer: StockTransfer = {
      id: transferId,
      transfer_number: transferNumber,
      from_location_id: input.from_location_id,
      to_location_id: input.to_location_id,
      status: 'in_transit',
      dispatched_by: actor.id,
      dispatched_at: now,
      reason: input.reason,
      idempotency_key: `transfer:${transferId}`,
      created_at: now,
    }
    await targetDb.stock_transfers.put(transfer)

    for (const item of input.items) {
      const variant = await targetDb.product_variants.get(item.variant_id)
      if (!variant) throw new BusinessRuleError('A transfer item no longer exists.', 'NOT_FOUND')
      if (!(item.qty > 0)) throw new BusinessRuleError('Transfer quantity must be greater than zero.')
      const baseQty =
        item.unit === variant.base_unit
          ? toQty(item.qty)
          : item.unit === 'metre' && variant.base_unit === 'sqft' && variant.width_ft
            ? toQty(item.qty * variant.width_ft)
            : toQty(item.qty)

      // Source roll / balance handling
      if (item.roll_id) {
        const roll = await targetDb.rolls.get(item.roll_id)
        if (!roll) throw new BusinessRuleError('Selected roll not found.', 'NOT_FOUND')
        if ((roll.remaining_length_ft * roll.width_ft) + 0.0005 < baseQty) {
          throw new BusinessRuleError(
            `Roll ${roll.roll_code} does not hold enough area for this transfer.`
          )
        }
        const newLength = toQty(roll.remaining_length_ft - baseQty / roll.width_ft)
        await targetDb.rolls.put({
          ...roll,
          remaining_length_ft: Math.max(0, newLength),
          status: newLength <= 0.0005 ? 'exhausted' : 'partial',
          holder_key: to.stock_mode === 'shared_pool' && to.stock_pool_id
            ? holderKeyFor({ holderType: 'pool', stockPoolId: to.stock_pool_id })
            : holderKeyFor({ holderType: 'location', locationId: to.id }),
        })
      }

      const avgCost = await averageLandedCost(variant.id, from.holderKey, targetDb)
      const isProv = avgCost === null

      await appendMovement(
        {
          variantId: variant.id,
          rollId: item.roll_id ?? null,
          holderKey: from.holderKey,
          holderType: from.holderType,
          locationId: from.locationId,
          stockPoolId: from.stockPoolId,
          movementType: 'transfer_dispatch',
          stockBucket: 'sellable',
          qtyDelta: -baseQty,
          baseUnit: variant.base_unit,
          unitCostSnapshot: avgCost,
          isProvisionalCost: isProv,
          referenceType: 'stock_transfer',
          referenceId: transferId,
          reason: input.reason,
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      // remove the goods from the layers they were sitting in. The balance is
      // only a counter; the layers are where the goods actually live.
      const drawn = await consumeFifo(
        { variantId: variant.id, holderKey: from.holderKey, qty: baseQty },
        targetDb
      )
      await applyBalanceDelta(
        {
          variantId: variant.id,
          holderKey: from.holderKey,
          holderType: from.holderType,
          locationId: from.locationId,
          stockPoolId: from.stockPoolId,
          sellableDelta: -baseQty,
        },
        targetDb
      )
      await appendMovement(
        {
          variantId: variant.id,
          holderKey: to.stock_mode === 'shared_pool' && to.stock_pool_id
            ? holderKeyFor({ holderType: 'pool', stockPoolId: to.stock_pool_id })
            : holderKeyFor({ holderType: 'location', locationId: to.id }),
          holderType: to.stock_mode === 'shared_pool' && to.stock_pool_id ? 'pool' : 'location',
          locationId: to.stock_mode === 'shared_pool' ? null : to.id,
          stockPoolId: to.stock_mode === 'shared_pool' ? to.stock_pool_id : null,
          movementType: 'transfer_dispatch',
          stockBucket: 'in_transit',
          qtyDelta: baseQty,
          baseUnit: variant.base_unit,
          unitCostSnapshot: avgCost,
          isProvisionalCost: isProv,
          referenceType: 'stock_transfer',
          referenceId: transferId,
          reason: input.reason,
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      await applyBalanceDelta(
        {
          variantId: variant.id,
          holderKey: to.stock_mode === 'shared_pool' && to.stock_pool_id
            ? holderKeyFor({ holderType: 'pool', stockPoolId: to.stock_pool_id })
            : holderKeyFor({ holderType: 'location', locationId: to.id }),
          holderType: to.stock_mode === 'shared_pool' && to.stock_pool_id ? 'pool' : 'location',
          locationId: to.stock_mode === 'shared_pool' ? null : to.id,
          stockPoolId: to.stock_mode === 'shared_pool' ? to.stock_pool_id : null,
          inTransitDelta: baseQty,
        },
        targetDb
      )

      // A return is goods going back to the shop: the counter is not being
      // charged afresh, it is being let off what it owed. Pricing it again
      // would book the shop's margin a second time, so returns never carry a
      // counter price.
      const goingBackToShop = from.location.location_type === 'counter' && to.location_type !== 'counter'
      if (goingBackToShop && item.counter_unit_cost !== null && item.counter_unit_cost !== undefined) {
        throw new BusinessRuleError(
          'Goods going back to the shop are not priced again — the counter is simply no longer charged for them.'
        )
      }
      const counterCost = goingBackToShop ? null : (item.counter_unit_cost ?? null)
      if (counterCost !== null && counterCost < 0) {
        throw new BusinessRuleError('The counter price cannot be negative.')
      }
      if (counterCost !== null && avgCost !== null && counterCost + 0.004 < avgCost) {
        throw new BusinessRuleError(
          `The counter price (₹${counterCost.toFixed(2)}) is below what this item cost the shop (₹${avgCost.toFixed(2)}). ` +
            'Raise it, or leave it blank to send at cost.'
        )
      }
      if (to.stock_mode === 'shared_pool' && to.stock_pool_id) {
        await assertOnePricePerPile(
          {
            variantId: variant.id,
            holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: to.stock_pool_id }),
            incomingCost: counterCost ?? avgCost ?? null,
          },
          targetDb
        )
      }

      const ti: StockTransferItem = {
        id: uuid(),
        transfer_id: transferId,
        variant_id: variant.id,
        roll_id: item.roll_id ?? null,
        sent_qty: baseQty,
        received_qty: null,
        discrepancy_qty: 0,
        unit: variant.base_unit,
        unit_cost_snapshot: avgCost ?? null,
        counter_unit_cost: counterCost,
        // the real FIFO draw, so the margin is arithmetic on recorded figures
        shop_cost_total: drawn.totalCost,
        counter_total: counterCost !== null ? money(counterCost * baseQty) : null,
      }
      await targetDb.stock_transfer_items.put(ti)
    }

    // ---- the money side of a counter transfer ----
    // Sending goods to a counter at a price above cost is a sale inside the
    // business: the goods are now worth what the counter was charged, and the
    // difference between that and what they cost the shop is the shop's own
    // profit. Booking it here means the dashboard shows the shop's ₹200 the day
    // the goods leave, instead of never.
    //
    // Inventory stays on the books at the charged value, because the goods are
    // still the firm's stock — they have simply been revalued once, upward.
    const counterLines = (
      await targetDb.stock_transfer_items.where('transfer_id').equals(transferId).toArray()
    ).filter((l) => l.counter_unit_cost !== null && l.counter_unit_cost !== undefined)

    if (counterLines.length) {
      const shopCost = money(counterLines.reduce((n, l) => n + (l.shop_cost_total ?? 0), 0))
      const charged = money(
        counterLines.reduce(
          (n, l) => n + (l.counter_total ?? money((l.counter_unit_cost ?? 0) * l.sent_qty)),
          0
        )
      )
      const margin = money(charged - shopCost)
      const journalLines: Parameters<typeof postJournal>[0]['lines'] = []
      if (margin > 0.004) {
        journalLines.push({
          account_id: SYSTEM_IDS.ACC_INVENTORY,
          debit: margin,
          memo: `Goods revalued at the price ${to.name} was charged`,
        })
        journalLines.push({
          account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN,
          credit: margin,
          memo: `Shop margin on goods sent to ${to.name}`,
        })
      } else if (margin < -0.004) {
        // owner chose to send below cost — a real loss, shown, never hidden
        journalLines.push({
          account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN,
          debit: money(-margin),
          memo: `Goods sent to ${to.name} below shop cost`,
        })
        journalLines.push({
          account_id: SYSTEM_IDS.ACC_INVENTORY,
          credit: money(-margin),
          memo: `Goods written down to the price ${to.name} was charged`,
        })
      }
      if (journalLines.length >= 2) {
        await postJournal(
          {
            reference_type: 'counter_transfer',
            reference_id: transferId,
            location_id: input.from_location_id,
            description: `Goods to ${to.name} on ${transferNumber}`,
            created_by: actor.id,
            lines: journalLines,
          },
          targetDb
        )
      }
    }

    await writeAudit(
      {
        action: 'transfer.dispatched',
        entityType: 'stock_transfer',
        entityId: transferId,
        locationId: input.from_location_id,
        actor,
        newValues: { transfer_number: transferNumber, to: to.name, items: input.items.length },
        reason: input.reason,
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_transfer',
        idempotencyKey: transfer.idempotency_key!,
        payload: { transfer_id: transferId, transfer_number: transferNumber },
      },
      targetDb
    )
    return transfer
  })
}

export interface ReceiptInput {
  transfer_id: string
  lines: Array<{ transfer_item_id: string; received_qty: number }>
  discrepancy_notes?: string
}

/** Section 5 — Receipt: in-transit becomes sellable at destination; discrepancies go to review. */
export async function receiveTransfer(
  input: ReceiptInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<StockTransfer> {
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const transfer = await targetDb.stock_transfers.get(input.transfer_id)
    if (!transfer) throw new BusinessRuleError('Transfer not found.', 'NOT_FOUND')
    if (transfer.status === 'received') throw new BusinessRuleError('This transfer was already received.', 'IMMUTABLE')
    if (transfer.status !== 'in_transit') throw new BusinessRuleError('Only in-transit transfers can be received.', 'VALIDATION')
    const to = await targetDb.locations.get(transfer.to_location_id)
    if (!to) throw new BusinessRuleError('Destination location no longer exists.', 'NOT_FOUND')
    if (actor.role === 'employee') {
      const assignment = await targetDb.staff_counter_assignments
        .where('[staff_id+location_id]')
        .equals([actor.id, to.id])
        .first()
      if (!assignment) throw new BusinessRuleError('You can only receive transfers at your own counter.', 'PERMISSION')
    }
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const items = await targetDb.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
    const from = await targetDb.locations.get(transfer.from_location_id)
    let discrepancy = false

    for (const item of items) {
      const line = input.lines.find((l) => l.transfer_item_id === item.id)
      const received = toQty(line?.received_qty ?? 0)
      if (received < 0) throw new BusinessRuleError('Received quantity cannot be negative.')
      if (received > item.sent_qty + 0.0005) {
        throw new BusinessRuleError('Received quantity cannot exceed the dispatched quantity.')
      }
      const variant = await targetDb.product_variants.get(item.variant_id)
      if (!variant) continue
      const destHolderKey = to.stock_mode === 'shared_pool' && to.stock_pool_id
        ? holderKeyFor({ holderType: 'pool', stockPoolId: to.stock_pool_id })
        : holderKeyFor({ holderType: 'location', locationId: to.id })
      const destHolderType = to.stock_mode === 'shared_pool' && to.stock_pool_id ? ('pool' as const) : ('location' as const)

      // Clear in-transit at destination
      await appendMovement(
        {
          variantId: item.variant_id,
          holderKey: destHolderKey,
          holderType: destHolderType,
          locationId: destHolderType === 'location' ? to.id : null,
          stockPoolId: destHolderType === 'pool' ? to.stock_pool_id : null,
          movementType: 'transfer_receipt',
          stockBucket: 'in_transit',
          qtyDelta: -item.sent_qty,
          baseUnit: variant.base_unit,
          unitCostSnapshot: item.unit_cost_snapshot,
          isProvisionalCost: item.unit_cost_snapshot === null,
          referenceType: 'stock_transfer',
          referenceId: transfer.id,
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      await applyBalanceDelta(
        {
          variantId: item.variant_id,
          holderKey: destHolderKey,
          holderType: destHolderType,
          locationId: destHolderType === 'location' ? to.id : null,
          stockPoolId: destHolderType === 'pool' ? to.stock_pool_id : null,
          inTransitDelta: -item.sent_qty,
          sellableDelta: received,
        },
        targetDb
      )
      if (received > 0) {
        await appendMovement(
          {
            variantId: item.variant_id,
            holderKey: destHolderKey,
            holderType: destHolderType,
            locationId: destHolderType === 'location' ? to.id : null,
            stockPoolId: destHolderType === 'pool' ? to.stock_pool_id : null,
            movementType: 'transfer_receipt',
            stockBucket: 'sellable',
            qtyDelta: received,
            baseUnit: variant.base_unit,
            unitCostSnapshot: item.unit_cost_snapshot,
            isProvisionalCost: item.unit_cost_snapshot === null,
            referenceType: 'stock_transfer',
            referenceId: transfer.id,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        if (destHolderType === 'pool') {
          await assertOnePricePerPile(
            {
              variantId: item.variant_id,
              holderKey: destHolderKey,
              incomingCost: item.counter_unit_cost ?? item.unit_cost_snapshot ?? null,
              excludeTransferId: transfer.id,
            },
            targetDb
          )
        }
        await createStockLot(
          {
            variantId: item.variant_id,
            holderKey: destHolderKey,
            holderType: destHolderType,
            locationId: destHolderType === 'location' ? to.id : null,
            stockPoolId: destHolderType === 'pool' ? to.stock_pool_id : null,
            sourceType: 'transfer',
            sourceId: transfer.id,
            qty: received,
            // the counter's cost is what the owner charged it, which already
            // contains the shop's margin; fall back to shop cost when unset
            unitCost: item.counter_unit_cost ?? item.unit_cost_snapshot ?? null,
            isProvisional:
              (item.counter_unit_cost ?? item.unit_cost_snapshot) === null ||
              (item.counter_unit_cost ?? item.unit_cost_snapshot) === undefined,
          },
          targetDb
        )
      }
      const discrepancyQty = toQty(item.sent_qty - received)
      if (Math.abs(discrepancyQty) > 0.0005) discrepancy = true
      await targetDb.stock_transfer_items.put({
        ...item,
        received_qty: received,
        discrepancy_qty: discrepancyQty,
      })
    }

    const updated: StockTransfer = {
      ...transfer,
      status: discrepancy ? 'discrepancy_review' : 'received',
      received_by: actor.id,
      received_at: now,
      discrepancy_notes: input.discrepancy_notes,
    }
    await targetDb.stock_transfers.put(updated)

    // Goods coming back from a counter: the shop's margin on them was booked
    // when they left, so it must be withdrawn now, or the shop would keep a
    // profit on stock it has back on its own shelf.
    if (from && from.location_type === 'counter' && to.location_type !== 'counter') {
      // what these goods were charged at when they left this counter
      const sentOut = await targetDb.stock_transfers
        .where('to_location_id')
        .equals(from.id)
        .toArray()
      const pricedLines = new Map<string, { unit: number; unitMargin: number }>()
      for (const t of sentOut) {
        if (t.status === 'cancelled' || t.status === 'draft') continue
        const lines = await targetDb.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
        for (const l of lines) {
          if (l.counter_unit_cost === null || l.counter_unit_cost === undefined) continue
          if (!(l.sent_qty > 0.0005)) continue
          if (pricedLines.has(l.variant_id)) continue
          pricedLines.set(l.variant_id, {
            unit: l.counter_unit_cost,
            unitMargin: money(l.counter_unit_cost - (l.shop_cost_total ?? 0) / l.sent_qty),
          })
        }
      }
      for (const item of items) {
        const price = pricedLines.get(item.variant_id)
        if (!price) continue
        const received = Math.min(item.received_qty ?? item.sent_qty, item.sent_qty)
        if (!(received > 0.0005)) continue
        const back = money(price.unitMargin * received)
        if (Math.abs(back) <= 0.004) continue
        const invLine =
          back > 0
            ? { account_id: SYSTEM_IDS.ACC_INVENTORY, credit: back, memo: 'Goods back at the shop cost price' }
            : { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: money(-back), memo: 'Goods back at the shop cost price' }
        const marginLine =
          back > 0
            ? { account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN, debit: back, memo: 'Margin withdrawn — goods returned by the counter' }
            : { account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN, credit: money(-back), memo: 'Loss withdrawn — goods returned by the counter' }
        await postJournal(
          {
            reference_type: 'counter_return',
            reference_id: transfer.id,
            location_id: to.id,
            description: `Goods came back from ${from.name}`,
            created_by: actor.id,
            lines: [invLine, marginLine],
          },
          targetDb
        )
      }
    }

    await writeAudit(
      {
        action: discrepancy ? 'transfer.received_with_discrepancy' : 'transfer.received',
        entityType: 'stock_transfer',
        entityId: transfer.id,
        locationId: to.id,
        actor,
        newValues: { transfer_number: transfer.transfer_number, discrepancy_notes: input.discrepancy_notes },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_transfer',
        idempotencyKey: `transfer-receive:${transfer.id}`,
        payload: { transfer_id: transfer.id, received: true },
      },
      targetDb
    )
    return updated
  })
}

export interface CountLineInput {
  variant_id: string
  physical_qty: number
  unit: StockUnit
  reason?: string
}

/** Section 5 — Physical count: difference becomes an adjustment record; ledger is never overwritten. */
export async function postStockCount(
  input: { location_id: string; lines: CountLineInput[]; notes?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ count: StockCount; adjustments: StockAdjustment[] }> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can post stock counts.', 'PERMISSION')
  if (!input.lines.length) throw new BusinessRuleError('Enter at least one counted line.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const holder = await resolveHolder(input.location_id, targetDb)
    const countId = uuid()
    const countNumber = await nextDocumentNumber('CNT', settings.invoice_prefix, targetDb)
    const count: StockCount = {
      id: countId,
      count_number: countNumber,
      location_id: input.location_id,
      status: 'posted',
      counted_by: actor.id,
      counted_at: now,
      notes: input.notes,
    }
    await targetDb.stock_counts.put(count)

    const adjustments: StockAdjustment[] = []
    for (const line of input.lines) {
      const variant = await targetDb.product_variants.get(line.variant_id)
      if (!variant) throw new BusinessRuleError('A counted product no longer exists.', 'NOT_FOUND')
      if (line.physical_qty < 0) throw new BusinessRuleError('Physical quantity cannot be negative.')
      const balance = await targetDb.stock_balances
        .where('[variant_id+holder_key]')
        .equals([line.variant_id, holder.holderKey])
        .first()
      const bookQty = balance?.sellable_qty ?? 0
      const variance = toQty(line.physical_qty - bookQty)
      if (Math.abs(variance) < 0.0005) continue

      if (variance > 0) {
        await createStockLot(
          {
            variantId: line.variant_id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            sourceType: 'adjustment',
            sourceId: countId,
            qty: variance,
            unitCost: variant.net_rate_reference ?? null,
            isProvisional: variant.net_rate_reference === null || variant.net_rate_reference === undefined,
          },
          targetDb
        )
      }
      await appendMovement(
        {
          variantId: line.variant_id,
          holderKey: holder.holderKey,
          holderType: holder.holderType,
          locationId: holder.locationId,
          stockPoolId: holder.stockPoolId,
          movementType: 'stock_count_adjustment',
          stockBucket: 'sellable',
          qtyDelta: variance,
          baseUnit: variant.base_unit,
          isProvisionalCost: variant.net_rate_reference === null,
          referenceType: 'stock_count',
          referenceId: countId,
          reason: line.reason ?? input.notes ?? 'Physical stock count variance',
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      await applyBalanceDelta(
        {
          variantId: line.variant_id,
          holderKey: holder.holderKey,
          holderType: holder.holderType,
          locationId: holder.locationId,
          stockPoolId: holder.stockPoolId,
          sellableDelta: variance,
        },
        targetDb
      )

      const adjustment: StockAdjustment = {
        id: uuid(),
        stock_count_id: countId,
        location_id: input.location_id,
        variant_id: line.variant_id,
        adjustment_type: 'count_variance',
        book_qty: bookQty,
        physical_qty: line.physical_qty,
        variance_qty: variance,
        reason: line.reason ?? input.notes ?? 'Physical stock count variance',
        created_by: actor.id,
        created_at: now,
      }
      await targetDb.stock_adjustments.put(adjustment)
      adjustments.push(adjustment)
    }

    await writeAudit(
      {
        action: 'stock.count_posted',
        entityType: 'stock_count',
        entityId: countId,
        locationId: input.location_id,
        actor,
        newValues: { count_number: countNumber, differences: adjustments.length },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_stock_adjustment',
        idempotencyKey: `stock-count:${countId}`,
        payload: { stock_count_id: countId },
      },
      targetDb
    )
    return { count, adjustments }
  })
}

/** Section 5 — Damage / loss: moves quantity out of sellable into a damaged or lost state with a reason. */
export async function recordDamageOrLoss(
  input: { location_id: string; variant_id: string; qty: number; unit: StockUnit; reason: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<StockAdjustment> {
  if (!input.reason.trim()) throw new BusinessRuleError('A reason is required for damage or loss.')
  if (!(input.qty > 0)) throw new BusinessRuleError('Quantity must be greater than zero.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const variant = await targetDb.product_variants.get(input.variant_id)
    if (!variant) throw new BusinessRuleError('Product not found.', 'NOT_FOUND')
    const holder = await resolveHolder(input.location_id, targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const qty = toQty(input.qty)

    await appendMovement(
      {
        variantId: input.variant_id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        movementType: 'damage_loss',
        stockBucket: 'damaged',
        qtyDelta: -qty,
        baseUnit: variant.base_unit,
        referenceType: 'stock_adjustment',
        referenceId: uuid(),
        reason: input.reason,
        deviceId: device,
        createdBy: actor.id,
      },
      targetDb
    )
    await applyBalanceDelta(
      {
        variantId: input.variant_id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        sellableDelta: -qty,
        damagedDelta: qty,
      },
      targetDb
    )
    const adjustment: StockAdjustment = {
      id: uuid(),
      location_id: input.location_id,
      variant_id: input.variant_id,
      adjustment_type: 'damage',
      book_qty: qty,
      physical_qty: 0,
      variance_qty: -qty,
      reason: input.reason,
      created_by: actor.id,
      created_at: now,
    }
    await targetDb.stock_adjustments.put(adjustment)
    await writeAudit(
      {
        action: 'stock.damage_recorded',
        entityType: 'stock_adjustment',
        entityId: adjustment.id,
        locationId: input.location_id,
        actor,
        newValues: { variant: variant.variant_sku, qty, reason: input.reason },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_stock_adjustment',
        idempotencyKey: `damage:${adjustment.id}`,
        payload: { adjustment_id: adjustment.id },
      },
      targetDb
    )
    return adjustment
  })
}

export async function variantStockAt(
  variantId: string,
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<{ sellable: number; in_transit: number; damaged: number; holderKey: string }> {
  const holder = await resolveHolder(locationId, targetDb)
  const balance = await targetDb.stock_balances
    .where('[variant_id+holder_key]')
    .equals([variantId, holder.holderKey])
    .first()
  return {
    sellable: balance?.sellable_qty ?? 0,
    in_transit: balance?.in_transit_qty ?? 0,
    damaged: balance?.damaged_qty ?? 0,
    holderKey: holder.holderKey,
  }
}

export async function listRollsForVariant(
  variantId: string,
  locationId?: string,
  targetDb: SraCarpetsDatabase = db
): Promise<Roll[]> {
  let rolls = await targetDb.rolls.where('variant_id').equals(variantId).toArray()
  rolls = rolls.filter((r) => r.status !== 'exhausted' && r.remaining_length_ft > 0.0005)
  if (locationId) {
    const holder = await resolveHolder(locationId, targetDb)
    rolls = rolls.filter((r) => r.holder_key === holder.holderKey)
  }
  return rolls.sort((a, b) => (a.roll_code < b.roll_code ? -1 : 1))
}

/** Roll balance reconciliation: roll ledger vs summary. */
export async function reconcileRolls(
  targetDb: SraCarpetsDatabase = db
): Promise<Array<{ roll_id: string; roll_code: string; ledger_length: number; roll_length: number; ok: boolean }>> {
  const rolls = await targetDb.rolls.toArray()
  const result: Array<{ roll_id: string; roll_code: string; ledger_length: number; roll_length: number; ok: boolean }> = []
  for (const roll of rolls) {
    const cuts = await targetDb.roll_cuts.where('roll_id').equals(roll.id).toArray()
    const ledger = toQty(
      roll.original_length_ft - cuts.filter((c) => !c.is_reversed).reduce((s, c) => s + c.cut_length_ft, 0)
    )
    result.push({
      roll_id: roll.id,
      roll_code: roll.roll_code,
      ledger_length: ledger,
      roll_length: roll.remaining_length_ft,
      ok: Math.abs(ledger - roll.remaining_length_ft) < 0.01,
    })
  }
  return result
}

export function variantDisplayUnit(variant: ProductVariant): string {
  return variant.base_unit === 'sqft' ? 'sq ft' : variant.base_unit
}

/**
 * Correct a counting mistake: add pieces you forgot, or take away pieces you
 * entered twice.
 *
 * This is not a sale and not a purchase. It adjusts the shelf and leaves a
 * written reason, so the stock history explains itself later. The goods keep
 * their cost, so profit on a future sale is unaffected.
 */
export async function adjustStockByHand(
  input: {
    location_id: string
    variant_id: string
    delta_qty: number
    unit_cost?: number | null
    reason: string
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ newQty: number }> {
  if (actor.role !== 'owner' && actor.role !== 'manager') {
    throw new BusinessRuleError('Only the owner can correct stock by hand.', 'PERMISSION')
  }
  if (!input.delta_qty || !Number.isFinite(input.delta_qty)) {
    throw new BusinessRuleError('Enter how many to add or remove.')
  }
  if (!input.reason.trim()) throw new BusinessRuleError('Say why the stock is being corrected.')

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const variant = await targetDb.product_variants.get(input.variant_id)
    if (!variant) throw new BusinessRuleError('Product not found.', 'NOT_FOUND')

    const holder = await resolveHolder(input.location_id, targetDb)
    const balance = await targetDb.stock_balances
      .where('[variant_id+holder_key]')
      .equals([input.variant_id, holder.holderKey])
      .first()
    const current = balance?.sellable_qty ?? 0

    const delta = toQty(Math.abs(input.delta_qty))
    const adding = input.delta_qty > 0

    if (!adding && current - delta < 0) {
      throw new BusinessRuleError(
        `Only ${current} ${variant.default_sale_unit} on this shelf — cannot remove ${delta}.`
      )
    }

    const device = await getDeviceCode(targetDb)
    const referenceId = uuid()
    const unitCost = input.unit_cost ?? variant.net_rate_reference ?? null

    if (adding) {
      // a real lot, so a later sale knows what these pieces cost
      await createStockLot(
        {
          variantId: input.variant_id,
          holderKey: holder.holderKey,
          holderType: holder.holderType,
          locationId: holder.locationId,
          stockPoolId: holder.stockPoolId,
          sourceType: 'adjustment',
          sourceId: referenceId,
          qty: delta,
          unitCost,
          isProvisional: unitCost === null,
        },
        targetDb
      )
    } else {
      // take the pieces back off the oldest lots first, the same order a sale uses
      let toRemove = delta
      const lots = await targetDb.stock_lots
        .where('holder_key')
        .equals(holder.holderKey)
        .filter((l) => l.variant_id === input.variant_id && (l.remaining_qty ?? 0) > 0)
        .toArray()
      lots.sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)))
      for (const lot of lots) {
        if (toRemove <= 0) break
        const take = Math.min(lot.remaining_qty, toRemove)
        await targetDb.stock_lots.put({ ...lot, remaining_qty: toQty(lot.remaining_qty - take) })
        toRemove = toQty(toRemove - take)
      }
    }

    await appendMovement(
      {
        variantId: input.variant_id,
        holderKey: holder.holderKey,
        holderType: holder.holderType,
        locationId: holder.locationId,
        stockPoolId: holder.stockPoolId,
        movementType: 'manual_correction' as const,
        stockBucket: 'sellable',
        qtyDelta: adding ? delta : -delta,
        baseUnit: variant.base_unit,
        referenceType: 'manual_correction',
        referenceId,
        reason: input.reason.trim(),
        deviceId: device,
        createdBy: actor.id,
      },
      targetDb
    )

    await applyBalanceDelta(
      { ...holder, variantId: input.variant_id, sellableDelta: adding ? delta : -delta },
      targetDb
    )

    await writeAudit(
      {
        action: 'stock.corrected_by_hand',
        entityType: 'product_variant',
        entityId: input.variant_id,
        locationId: input.location_id,
        actor,
        newValues: { delta: adding ? delta : -delta, reason: input.reason.trim() },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_stock_adjustment',
        idempotencyKey: `manual:${referenceId}`,
        payload: { variant_id: input.variant_id, qty: adding ? delta : -delta, location_id: input.location_id },
      },
      targetDb
    )

    return { newQty: toQty(current + (adding ? delta : -delta)) }
  })
}
