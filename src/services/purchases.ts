import type {
  Payment,
  ProductVariant,
  Purchase,
  PurchaseItem,
  PurchaseReturn,
  Roll,
  StaffMember,
  StockUnit,
} from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings, getDeviceCode, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit, enqueueOutbox } from './audit'
import { nextDocumentNumber } from './sequences'
import {
  appendMovement,
  applyBalanceDelta,
  createStockLot,
  holderKeyFor,
  toQty,
} from './inventory'
import { postJournal } from './journal'
import { recordCashMovement, resolvePaymentAccount } from './cash'

export interface PurchaseItemInput {
  variant_id: string
  ordered_qty: number
  received_qty: number
  unit: StockUnit
  unit_cost: number | null // null = provisional cost
  discount_amount?: number
  roll_width_ft?: number | null
  roll_original_length_ft?: number | null
  roll_quantity?: number | null
}

export interface PurchaseInput {
  supplier_id: string
  destination_location_id: string
  purchase_date?: string
  supplier_invoice_ref?: string
  items: PurchaseItemInput[]
  freight_charges?: number
  other_charges?: number
  freight_allocation_method?: 'by_value' | 'by_quantity'
  discount_total?: number
  amount_paid_now?: number
  payment_method?: 'cash' | 'upi' | 'bank_transfer'
  transaction_ref?: string
  notes?: string
}

interface PreparedPurchaseItem {
  input: PurchaseItemInput
  variant: ProductVariant
  baseQty: number
  lineValue: number
  isProvisional: boolean
  allocatedFreight: number
  landedUnitCost: number | null
}

/**
 * Section 8 — Purchase posting with partial receipts, freight allocation into the
 * landed FIFO lot cost, supplier credit, and provisional-cost support (never shows
 * zero as the true cost). Atomic: all or nothing.
 */
export async function postPurchase(
  input: PurchaseInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Purchase> {
  if (actor.role !== 'owner' && actor.role !== 'manager') {
    throw new BusinessRuleError('Only the owner can record purchases.', 'PERMISSION')
  }
  if (!input.items.length) throw new BusinessRuleError('Add at least one item to this purchase.')
  const supplier = await targetDb.suppliers.get(input.supplier_id)
  if (!supplier) throw new BusinessRuleError('Choose a supplier (or the unknown-supplier placeholder).', 'NOT_FOUND')
  const settings = await getBusinessSettings(targetDb)
  if (supplier.is_unknown_placeholder && !settings.allow_unknown_supplier) {
    throw new BusinessRuleError('Unknown suppliers are disabled in Settings. Choose a real supplier.', 'VALIDATION')
  }
  const destination = await targetDb.locations.get(input.destination_location_id)
  if (!destination) throw new BusinessRuleError('Choose the location receiving this stock.', 'NOT_FOUND')
  if (destination.stock_mode === 'shared_pool' && !destination.stock_pool_id) {
    throw new BusinessRuleError('This counter uses a shared pool but no pool is configured.', 'VALIDATION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const purchaseId = uuid()
    const purchaseNumber = await nextDocumentNumber('PUR', settings.invoice_prefix, targetDb)
    const purchaseDate = input.purchase_date ?? todayISODate()

    const prepared: PreparedPurchaseItem[] = []
    let netGoods = 0
    let provisional = false
    for (const raw of input.items) {
      const variant = await targetDb.product_variants.get(raw.variant_id)
      if (!variant) throw new BusinessRuleError('A purchase item no longer exists.', 'NOT_FOUND')
      if (!(raw.ordered_qty > 0)) throw new BusinessRuleError('Ordered quantity must be greater than zero.')
      if (raw.received_qty < 0) throw new BusinessRuleError('Received quantity cannot be negative.')
      if (raw.unit_cost !== null && raw.unit_cost !== undefined && raw.unit_cost < 0) {
        throw new BusinessRuleError('Unit cost cannot be negative.')
      }
      const baseQty =
        raw.unit === variant.base_unit
          ? toQty(raw.received_qty)
          : raw.unit === 'metre' && variant.base_unit === 'sqft'
            ? toQty(raw.received_qty * (variant.width_ft ?? raw.roll_width_ft ?? 0))
            : toQty(raw.received_qty)
      const lineValue = money(raw.received_qty * (raw.unit_cost ?? 0) - (raw.discount_amount ?? 0))
      const isProvisional = raw.unit_cost === null || raw.unit_cost === undefined
      if (isProvisional) provisional = true
      netGoods = money(netGoods + lineValue)
      prepared.push({
        input: raw,
        variant,
        baseQty,
        lineValue,
        isProvisional,
        allocatedFreight: 0,
        landedUnitCost: raw.unit_cost ?? null,
      })
    }

    const freight = money((input.freight_charges ?? 0) + (input.other_charges ?? 0))
    const method = input.freight_allocation_method ?? 'by_value'
    const distributable = prepared.filter((p) => p.input.received_qty > 0)

    // Allocate freight by documented method (value default, or quantity)
    if (freight > 0 && distributable.length > 0) {
      const valueBasisTotal = distributable.reduce((s, p) => s + p.lineValue, 0)
      const qtyBasisTotal = distributable.reduce((s, p) => s + p.input.received_qty, 0)
      let allocatedSoFar = 0
      for (let i = 0; i < distributable.length; i++) {
        const p = distributable[i]
        const isLast = i === distributable.length - 1
        let share: number
        if (isLast) {
          share = money(freight - allocatedSoFar) // absorb rounding on the last line
        } else if (method === 'by_value' && valueBasisTotal > 0) {
          share = money((p.lineValue / valueBasisTotal) * freight)
        } else if (qtyBasisTotal > 0) {
          share = money((p.input.received_qty / qtyBasisTotal) * freight)
        } else {
          share = money(freight / distributable.length)
        }
        allocatedSoFar = money(allocatedSoFar + share)
        p.allocatedFreight = share
        if (!p.isProvisional && p.input.received_qty > 0) {
          p.landedUnitCost = money((p.input.unit_cost ?? 0) + share / p.input.received_qty)
        }
      }
    } else {
      for (const p of prepared) {
        p.landedUnitCost = p.isProvisional ? null : money(p.input.unit_cost ?? 0)
      }
    }

    const supplierName = supplier.is_unknown_placeholder ? supplier.name : supplier.name
    const subtotal = money(prepared.reduce((s, p) => s + (p.input.received_qty * (p.input.unit_cost ?? 0)), 0))
    const itemDiscounts = money(prepared.reduce((s, p) => s + (p.input.discount_amount ?? 0), 0))
    const discountTotal = money((input.discount_total ?? 0) + itemDiscounts)
    const taxTotal = 0 // GST inactive by default; configuration preserved
    const grandTotal = money(subtotal - discountTotal + freight + taxTotal)

    const requestPaid = money(input.amount_paid_now ?? 0)
    if (requestPaid < 0) throw new BusinessRuleError('Paid amount cannot be negative.')
    if (requestPaid > grandTotal + 0.004) {
      throw new BusinessRuleError('Amount paid now cannot exceed the purchase total. Record an advance separately.')
    }
    const balancePayable = money(grandTotal - requestPaid)

    const hasReceivedAny = prepared.some((p) => p.input.received_qty > 0)
    const allReceived = prepared.every((p) => p.input.received_qty + 0.0005 >= p.input.ordered_qty)
    const purchase: Purchase = {
      id: purchaseId,
      purchase_number: purchaseNumber,
      supplier_id: supplier.id,
      supplier_name_snapshot: supplierName,
      destination_location_id: destination.id,
      supplier_invoice_ref: input.supplier_invoice_ref,
      purchase_date: purchaseDate,
      status: provisional ? 'provisional_cost' : !hasReceivedAny ? 'draft' : allReceived ? 'posted' : 'partial_received',
      subtotal,
      discount_total: discountTotal,
      freight_charges: freight,
      other_charges: money(input.other_charges ?? 0),
      freight_allocation_method: method,
      tax_total: taxTotal,
      grand_total: grandTotal,
      amount_paid: requestPaid,
      balance_payable: balancePayable,
      has_provisional_cost: provisional,
      notes: input.notes,
      idempotency_key: `purchase:${purchaseId}`,
      created_by: actor.id,
      created_at: now,
    }
    await targetDb.purchases.put(purchase)

    const holder =
      destination.stock_mode === 'shared_pool' && destination.stock_pool_id
        ? {
            holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: destination.stock_pool_id }),
            holderType: 'pool' as const,
            locationId: null,
            stockPoolId: destination.stock_pool_id,
          }
        : {
            holderKey: holderKeyFor({ holderType: 'location', locationId: destination.id }),
            holderType: 'location' as const,
            locationId: destination.id,
            stockPoolId: null,
          }

    let totalProvisionalLanded = 0
    let totalConfirmedLanded = 0

    for (const p of prepared) {
      const purchaseItemId = uuid()
      const baseUnitCost = p.input.received_qty > 0 ? money((p.input.unit_cost ?? 0)) : null
      let lotId: string | undefined
      let rollId: string | undefined

      if (p.input.received_qty > 0) {
        const lot = await createStockLot(
          {
            variantId: p.variant.id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            sourceType: 'purchase',
            sourceId: purchaseId,
            qty: p.baseQty,
            unitCost: p.isProvisional ? null : baseUnitCost,
            freightPerUnit:
              p.input.received_qty > 0 ? money(p.allocatedFreight / p.input.received_qty) : 0,
            isProvisional: p.isProvisional,
            receivedAt: now,
          },
          targetDb
        )
        lotId = lot.id
        if (p.isProvisional) totalProvisionalLanded = money(totalProvisionalLanded + 0)
        else totalConfirmedLanded = money(totalConfirmedLanded + (lot.landed_unit_cost ?? 0) * lot.initial_qty)

        await appendMovement(
          {
            variantId: p.variant.id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            movementType: 'purchase_receipt',
            stockBucket: 'sellable',
            qtyDelta: p.baseQty,
            baseUnit: p.variant.base_unit,
            unitCostSnapshot: lot.landed_unit_cost,
            isProvisionalCost: p.isProvisional,
            referenceType: 'purchase',
            referenceId: purchaseId,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        await applyBalanceDelta(
          {
            variantId: p.variant.id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            sellableDelta: p.baseQty,
          },
          targetDb
        )

        // Physical rolls for roll-tracked variants
        const product = await targetDb.products.get(p.variant.product_id)
        if (product?.track_rolls) {
          const widthFt = p.input.roll_width_ft ?? p.variant.width_ft ?? 0
          const lengthFt = p.input.roll_original_length_ft ?? 0
          const rollCount = Math.max(1, Math.floor(p.input.roll_quantity ?? 1))
          if (widthFt <= 0 || lengthFt <= 0) {
            throw new BusinessRuleError(
              `Roll-tracked item ${p.variant.variant_sku} needs a verified roll width and original length before receipt.`
            )
          }
          const rollSeqBase = (await targetDb.rolls.count()) + 1
          for (let r = 0; r < rollCount; r++) {
            const roll: Roll = {
              id: uuid(),
              roll_code: `ROLL-${p.variant.variant_sku.split('-').slice(-1)[0]}-${String(rollSeqBase + r).padStart(3, '0')}`,
              variant_id: p.variant.id,
              stock_lot_id: lot.id,
              holder_key: holder.holderKey,
              holder_type: holder.holderType,
              location_id: holder.locationId,
              stock_pool_id: holder.stockPoolId,
              width_ft: widthFt,
              original_length_ft: lengthFt,
              remaining_length_ft: lengthFt,
              length_unit_display: 'ft',
              cost_per_sqft:
                lot.landed_unit_cost !== null && lot.landed_unit_cost !== undefined && widthFt > 0
                  ? money(lot.landed_unit_cost / widthFt)
                  : null,
              is_provisional_cost: p.isProvisional,
              status: 'available',
              created_at: now,
            }
            await targetDb.rolls.put(roll)
            if (r === 0) rollId = roll.id
          }
        }
      }

      const item: PurchaseItem = {
        id: purchaseItemId,
        purchase_id: purchaseId,
        variant_id: p.variant.id,
        product_name_snapshot: (await targetDb.products.get(p.variant.product_id))?.name ?? 'Product',
        sku_snapshot: p.variant.variant_sku,
        ordered_qty: p.input.ordered_qty,
        received_qty: p.input.received_qty,
        unit: p.input.unit,
        base_qty_received: p.baseQty,
        unit_cost: p.input.unit_cost,
        is_provisional_cost: p.isProvisional,
        discount_amount: money(p.input.discount_amount ?? 0),
        allocated_freight: p.allocatedFreight,
        landed_unit_cost: p.isProvisional ? null : p.landedUnitCost,
        line_total: money(p.input.received_qty * (p.input.unit_cost ?? 0) - (p.input.discount_amount ?? 0)),
        stock_lot_id: lotId,
        roll_id: rollId,
      }
      await targetDb.purchase_items.put(item)

      // Supplier price history does not invent a price when cost is missing
      if (!p.isProvisional && p.input.unit_cost !== null) {
        await targetDb.supplier_price_history.put({
          id: uuid(),
          supplier_id: supplier.id,
          variant_id: p.variant.id,
          purchase_id: purchaseId,
          unit: p.input.unit,
          unit_cost: money(p.input.unit_cost),
          recorded_at: now,
        })
      }
    }

    // Supplier payment (partial or full)
    if (requestPaid > 0) {
      const accountId = await resolvePaymentAccount(
        input.destination_location_id,
        input.payment_method ?? 'cash',
        targetDb
      )
      const paymentId = uuid()
      const payment: Payment = {
        id: paymentId,
        payment_number: await nextDocumentNumber('PAY', settings.invoice_prefix, targetDb),
        direction: 'outbound',
        party_type: 'supplier',
        supplier_id: supplier.id,
        location_id: input.destination_location_id,
        account_id: accountId,
        payment_method: input.payment_method ?? 'cash',
        transaction_ref: input.transaction_ref,
        amount: requestPaid,
        unallocated_amount: 0,
        payment_date: purchaseDate,
        notes: `Paid on purchase ${purchaseNumber}`,
        is_reversal: false,
        idempotency_key: `payment:${paymentId}`,
        created_by: actor.id,
        created_at: now,
      }
      await targetDb.payments.put(payment)
      await targetDb.payment_allocations.put({
        id: uuid(),
        payment_id: paymentId,
        purchase_id: purchaseId,
        allocated_amount: requestPaid,
        allocated_at: now,
      })
      if ((input.payment_method ?? 'cash') === 'cash') {
        await targetDb.cash_movements.put(
          recordCashMovement(
            {
              location_id: input.destination_location_id,
              account_id: accountId,
              direction: 'out',
              amount: requestPaid,
              movement_reason: 'supplier_payment',
              reference_id: paymentId,
              created_by: actor.id,
            })
        )
      }
    }

    // Journals: inventory at landed cost (confirmed + provisional where known),
    // AP for the unpaid balance, cash/UPI/bank for the paid part.
    const inventoryValue = money(Math.max(0, subtotal - discountTotal + freight))
    const journalLines: Parameters<typeof postJournal>[0]['lines'] = [
      { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: inventoryValue, memo: `Inventory received ${purchaseNumber}` },
    ]
    if (requestPaid > 0) {
      const accountId = await resolvePaymentAccount(
        input.destination_location_id,
        input.payment_method ?? 'cash',
        targetDb
      )
      journalLines.push({ account_id: accountId, credit: requestPaid, memo: 'Supplier payment at receipt' })
    }
    if (balancePayable > 0.004) {
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_AP,
        credit: balancePayable,
        party_type: 'supplier',
        party_id: supplier.id,
        memo: 'Unpaid supplier balance',
      })
    }
    if (inventoryValue > 0) {
      await postJournal(
        {
          entry_date: purchaseDate,
          reference_type: 'purchase',
          reference_id: purchaseId,
          location_id: destination.id,
          description: `Purchase ${purchaseNumber} — ${supplierName}${provisional ? ' (provisional cost)' : ''}`,
          created_by: actor.id,
          lines: journalLines,
        },
        targetDb
      )
    }

    await writeAudit(
      {
        action: 'purchase.posted',
        entityType: 'purchase',
        entityId: purchaseId,
        locationId: destination.id,
        actor,
        newValues: {
          purchase_number: purchaseNumber,
          supplier: supplierName,
          grand_total: grandTotal,
          provisional,
          items: prepared.length,
          confirmed_landed_value: totalConfirmedLanded,
        },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_purchase',
        idempotencyKey: purchase.idempotency_key!,
        payload: { purchase_id: purchaseId, purchase_number: purchaseNumber, device_id: device },
      },
      targetDb
    )

    return purchase
  })
}

export interface ResolveProvisionalCostResult {
  resolvedLots: number
  affectedSales: number
  cogsDelta: number
  auditLogId: string
}

/**
 * Section 3.3 / 8 / 11 — Provisional cost correction "RPC".
 * When the real cost is entered later, every affected sale item's COGS is
 * recalculated from its consumption record, profit updated, and an audit entry
 * written. Confirmed profit then becomes final for those bills.
 */
export async function resolveProvisionalLotCost(
  input: { purchase_id?: string; purchase_item_id?: string; real_unit_cost: number; reason?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<ResolveProvisionalCostResult> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner can confirm provisional purchase costs.', 'PERMISSION')
  }
  if (!(input.real_unit_cost > 0)) {
    throw new BusinessRuleError('Enter the real unit cost (greater than zero).')
  }
  if (!input.purchase_id && !input.purchase_item_id) {
    throw new BusinessRuleError('Choose the purchase whose cost is now verified.')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const items = await targetDb.purchase_items.toArray()
    const targetItems = items.filter((i) =>
      input.purchase_item_id ? i.id === input.purchase_item_id : i.purchase_id === input.purchase_id
    )
    const provisionalItems = targetItems.filter((i) => i.is_provisional_cost && i.stock_lot_id)
    if (!provisionalItems.length) {
      throw new BusinessRuleError('No provisional-cost items found on this purchase.', 'NOT_FOUND')
    }

    const purchaseId = targetItems[0].purchase_id
    const purchase = await targetDb.purchases.get(purchaseId)
    const now = nowISO()
    let affectedSales = 0
    let cogsDelta = 0
    const touchedSaleIds = new Set<string>()
    let resolvedLots = 0

    for (const item of provisionalItems) {
      const lot = (await targetDb.stock_lots.get(item.stock_lot_id!)) ?? null
      if (!lot) continue

      const freightPerUnit =
        lot.freight_allocated_per_unit ??
        (item.base_qty_received > 0 ? money(item.allocated_freight / item.base_qty_received) : 0)
      const correctedLanded = money(input.real_unit_cost + freightPerUnit)
      const newLandedUnitCost = correctedLanded

      await targetDb.stock_lots.put({
        ...lot,
        unit_cost: money(input.real_unit_cost),
        landed_unit_cost: correctedLanded,
        is_provisional_cost: false,
      })
      resolvedLots++

      await targetDb.purchase_items.put({
        ...item,
        unit_cost: money(input.real_unit_cost),
        landed_unit_cost: newLandedUnitCost,
        is_provisional_cost: false,
      })

      // Recalculate every sale line that consumed this lot
      const consumptions = await targetDb.sale_item_cost_lots.where('stock_lot_id').equals(lot.id).toArray()
      for (const consumption of consumptions) {
        const oldCost = consumption.total_cost
        const newCost = money(consumption.qty_consumed * correctedLanded)
        const delta = money(newCost - oldCost)
        if (Math.abs(delta) < 0.005) {
          await targetDb.sale_item_cost_lots.put({ ...consumption, is_provisional: false, unit_cost_at_sale: correctedLanded })
          continue
        }
        await targetDb.sale_item_cost_lots.put({
          ...consumption,
          unit_cost_at_sale: correctedLanded,
          total_cost: newCost,
          is_provisional: false,
          updated_at: now,
        })
        const saleItem = await targetDb.sale_items.get(consumption.sale_item_id)
        if (!saleItem) continue
        cogsDelta = money(cogsDelta + delta)

        const allCosts = await targetDb.sale_item_cost_lots.where('sale_item_id').equals(saleItem.id).toArray()
        const newItemCogs = money(allCosts.reduce((s, c) => s + c.total_cost, 0))
        const stillProvisional = allCosts.some((c) => c.is_provisional)
        await targetDb.sale_items.put({
          ...saleItem,
          cogs_total: newItemCogs,
          is_provisional_cost: stillProvisional,
        })

        const sale = await targetDb.sales.get(saleItem.sale_id)
        if (!sale) continue
        touchedSaleIds.add(sale.id)
        if (!sale.has_negative_stock_override) {
          // (negative-override bills still recalc; flag is preserved)
        }
        const allItems = await targetDb.sale_items.where('sale_id').equals(sale.id).toArray()
        const totalCogs = money(allItems.reduce((s, i) => s + i.cogs_total, 0))
        const anyProv = allItems.some((i) => i.is_provisional_cost)
        await targetDb.sales.put({
          ...sale,
          total_cogs: totalCogs,
          gross_profit: money(sale.subtotal - sale.discount_total - totalCogs),
          has_provisional_cost: anyProv,
        })
      }
    }

    affectedSales = touchedSaleIds.size
    const remainingProvisional = (await targetDb.purchase_items.where('purchase_id').equals(purchaseId).toArray()).filter(
      (i) => i.is_provisional_cost
    )
    if (purchase && remainingProvisional.length === 0) {
      await targetDb.purchases.put({
        ...purchase,
        has_provisional_cost: false,
        status: purchase.status === 'provisional_cost' ? 'posted' : purchase.status,
      })
    }

    // Inventory value lift for remaining unsold stock in the corrected lots
    const audit = await writeAudit(
      {
        action: 'purchase_cost.verified',
        entityType: 'purchase',
        entityId: purchaseId,
        locationId: purchase?.destination_location_id ?? null,
        actor,
        oldValues: { provisional: true },
        newValues: {
          real_unit_cost: money(input.real_unit_cost),
          lots_resolved: resolvedLots,
          affected_sales: affectedSales,
          cogs_delta: cogsDelta,
        },
        reason: input.reason ?? 'Verified supplier cost entered.',
      },
      targetDb
    )

    // Revalue remaining inventory and adjust the valuation difference against COGS correction
    const revalueJournal: Parameters<typeof postJournal>[0]['lines'] = []
    let remainingQty = 0
    for (const item of provisionalItems) {
      const lot = await targetDb.stock_lots.get(item.stock_lot_id!)
      if (lot) remainingQty = toQty(remainingQty + lot.remaining_qty)
    }
    const remainingValueDelta = money(remainingQty * money(input.real_unit_cost))
    if (remainingValueDelta > 0 && purchase) {
      revalueJournal.push({
        account_id: SYSTEM_IDS.ACC_INVENTORY,
        debit: remainingValueDelta,
        memo: 'Provisional cost verification — remaining stock revalued',
      })
      revalueJournal.push({
        account_id: SYSTEM_IDS.ACC_AP,
        credit: remainingValueDelta,
        party_type: 'supplier',
        party_id: purchase.supplier_id,
        memo: 'Supplier payable for verified cost',
      })
    }
    if (revalueJournal.length === 2 && purchase) {
      await postJournal(
        {
          reference_type: 'purchase_cost_verified',
          reference_id: purchaseId,
          location_id: purchase.destination_location_id,
          description: `Cost verified for ${purchase.purchase_number} — inventory revaluation`,
          created_by: actor.id,
          lines: revalueJournal,
        },
        targetDb
      )
    }

    await enqueueOutbox(
      {
        actionType: 'resolve_cost',
        idempotencyKey: `resolve-cost:${purchaseId}:${now}`,
        payload: { purchase_id: purchaseId, real_unit_cost: input.real_unit_cost },
      },
      targetDb
    )

    return { resolvedLots, affectedSales, cogsDelta, auditLogId: audit.id }
  })
}

export interface PurchasePaymentInput {
  purchase_id: string
  amount: number
  payment_method: 'cash' | 'upi' | 'bank_transfer'
  transaction_ref?: string
  payment_date?: string
  notes?: string
}

export async function paySupplier(
  input: PurchasePaymentInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Payment> {
  if (actor.role !== 'owner' && actor.role !== 'manager') {
    throw new BusinessRuleError('Only the owner can pay suppliers.', 'PERMISSION')
  }
  if (!(input.amount > 0)) throw new BusinessRuleError('Payment amount must be greater than zero.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const purchase = await targetDb.purchases.get(input.purchase_id)
    if (!purchase) throw new BusinessRuleError('Purchase not found.', 'NOT_FOUND')
    if (input.amount > purchase.balance_payable + 0.004) {
      throw new BusinessRuleError(
        `Payment exceeds the payable balance of ₹${purchase.balance_payable.toFixed(2)}.`
      )
    }
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const accountId = await resolvePaymentAccount(purchase.destination_location_id, input.payment_method, targetDb)
    const paymentId = uuid()
    const payment: Payment = {
      id: paymentId,
      payment_number: await nextDocumentNumber('PAY', settings.invoice_prefix, targetDb),
      direction: 'outbound',
      party_type: 'supplier',
      supplier_id: purchase.supplier_id,
      location_id: purchase.destination_location_id,
      account_id: accountId,
      payment_method: input.payment_method,
      transaction_ref: input.transaction_ref,
      amount: money(input.amount),
      unallocated_amount: 0,
      payment_date: input.payment_date ?? todayISODate(),
      notes: input.notes,
      is_reversal: false,
      idempotency_key: `payment:${paymentId}`,
      created_by: actor.id,
      created_at: now,
    }
    await targetDb.payments.put(payment)
    await targetDb.payment_allocations.put({
      id: uuid(),
      payment_id: paymentId,
      purchase_id: purchase.id,
      allocated_amount: money(input.amount),
      allocated_at: now,
    })
    await targetDb.purchases.put({
      ...purchase,
      amount_paid: money(purchase.amount_paid + input.amount),
      balance_payable: money(purchase.balance_payable - input.amount),
    })
    await postJournal(
      {
        reference_type: 'supplier_payment',
        reference_id: paymentId,
        location_id: purchase.destination_location_id,
        description: `Supplier payment ${payment.payment_number} for ${purchase.purchase_number}`,
        created_by: actor.id,
        lines: [
          {
            account_id: SYSTEM_IDS.ACC_AP,
            debit: payment.amount,
            party_type: 'supplier',
            party_id: purchase.supplier_id,
            memo: 'Payable reduced',
          },
          { account_id: accountId, credit: payment.amount, memo: 'Payment made' },
        ],
      },
      targetDb
    )
    if (input.payment_method === 'cash') {
      await targetDb.cash_movements.put(
        recordCashMovement(
          {
            location_id: purchase.destination_location_id,
            account_id: accountId,
            direction: 'out',
            amount: payment.amount,
            movement_reason: 'supplier_payment',
            reference_id: paymentId,
            created_by: actor.id,
          })
      )
    }
    await writeAudit(
      {
        action: 'supplier_paid',
        entityType: 'payment',
        entityId: paymentId,
        locationId: purchase.destination_location_id,
        actor,
        newValues: { purchase: purchase.purchase_number, amount: payment.amount },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_payment',
        idempotencyKey: payment.idempotency_key,
        payload: { payment_id: paymentId, purchase_id: purchase.id },
      },
      targetDb
    )
    return payment
  })
}

export interface PurchaseReturnInput {
  purchase_id: string
  items: Array<{ purchase_item_id: string; qty: number }>
  reason: string
  settlement: 'supplier_credit' | 'cash_refund' | 'bank_refund'
}

export async function createPurchaseReturn(
  input: PurchaseReturnInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<PurchaseReturn[]> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can post purchase returns.', 'PERMISSION')
  if (!input.reason.trim()) throw new BusinessRuleError('A return reason is required.')
  if (!input.items.length) throw new BusinessRuleError('Choose at least one item to return.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const purchase = await targetDb.purchases.get(input.purchase_id)
    if (!purchase) throw new BusinessRuleError('Purchase not found.', 'NOT_FOUND')
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const created: PurchaseReturn[] = []
    let totalCredit = 0

    for (const ret of input.items) {
      const item = await targetDb.purchase_items.get(ret.purchase_item_id)
      if (!item || item.purchase_id !== purchase.id) throw new BusinessRuleError('Return line not found on this purchase.', 'NOT_FOUND')
      if (!(ret.qty > 0)) throw new BusinessRuleError('Return quantity must be greater than zero.')
      if (ret.qty > item.received_qty + 0.0005) {
        throw new BusinessRuleError(`Cannot return ${ret.qty}; only ${item.received_qty} were received.`)
      }
      const unitLanded =
        item.landed_unit_cost ??
        (item.unit_cost !== null && item.unit_cost !== undefined
          ? money(item.unit_cost + item.allocated_freight / Math.max(1, item.received_qty))
          : 0)
      const credit = money(ret.qty * unitLanded)

      const location = await targetDb.locations.get(purchase.destination_location_id)
      const holder =
        location?.stock_mode === 'shared_pool' && location.stock_pool_id
          ? { holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: location.stock_pool_id }), holderType: 'pool' as const, locationId: null, stockPoolId: location.stock_pool_id }
          : { holderKey: holderKeyFor({ holderType: 'location', locationId: purchase.destination_location_id }), holderType: 'location' as const, locationId: purchase.destination_location_id, stockPoolId: null }

      // Consume the returned quantity from this purchase's lot (FIFO guaranteed newest-first here)
      if (item.stock_lot_id) {
        const lot = await targetDb.stock_lots.get(item.stock_lot_id)
        if (lot) {
          if (ret.qty > lot.remaining_qty + 0.0005) {
            throw new BusinessRuleError(
              `Only ${lot.remaining_qty} from lot remain in stock; the rest was already sold. Return blocked to keep stock honest.`
            )
          }
          await targetDb.stock_lots.put({ ...lot, remaining_qty: toQty(lot.remaining_qty - ret.qty) })
        }
      }
      await appendMovement(
        {
          variantId: item.variant_id,
          holderKey: holder.holderKey,
          holderType: holder.holderType,
          locationId: holder.locationId,
          stockPoolId: holder.stockPoolId,
          movementType: 'purchase_return',
          stockBucket: 'sellable',
          qtyDelta: -toQty(ret.qty),
          baseUnit: item.unit,
          unitCostSnapshot: unitLanded,
          isProvisionalCost: item.is_provisional_cost,
          referenceType: 'purchase_return',
          referenceId: `${purchase.id}:${item.id}`,
          reason: input.reason,
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      await applyBalanceDelta(
        {
          variantId: item.variant_id,
          holderKey: holder.holderKey,
          holderType: holder.holderType,
          locationId: holder.locationId,
          stockPoolId: holder.stockPoolId,
          sellableDelta: -toQty(ret.qty),
        },
        targetDb
      )

      const pr: PurchaseReturn = {
        id: uuid(),
        return_number: await nextDocumentNumber('RET', settings.invoice_prefix, targetDb),
        purchase_id: purchase.id,
        supplier_id: purchase.supplier_id,
        location_id: purchase.destination_location_id,
        variant_id: item.variant_id,
        qty_returned: ret.qty,
        unit: item.unit,
        credit_amount: credit,
        reason: input.reason.trim(),
        created_by: actor.id,
        created_at: now,
      }
      await targetDb.purchase_returns.put(pr)
      created.push(pr)
      totalCredit = money(totalCredit + credit)
    }

    const settlementAccount =
      input.settlement === 'supplier_credit'
        ? SYSTEM_IDS.ACC_AP
        : await resolvePaymentAccount(
            purchase.destination_location_id,
            input.settlement === 'cash_refund' ? 'cash' : 'bank_transfer',
            targetDb
          )
    await postJournal(
      {
        reference_type: 'purchase_return',
        reference_id: purchase.id,
        location_id: purchase.destination_location_id,
        description: `Purchase return against ${purchase.purchase_number} — ${input.reason}`,
        created_by: actor.id,
        lines: [
          { account_id: settlementAccount, debit: totalCredit, party_type: 'supplier', party_id: purchase.supplier_id, memo: input.settlement === 'supplier_credit' ? 'Payable reduced' : 'Refund received' },
          { account_id: SYSTEM_IDS.ACC_INVENTORY, credit: totalCredit, memo: 'Inventory returned to supplier' },
        ],
      },
      targetDb
    )
    if (input.settlement === 'supplier_credit') {
      await targetDb.purchases.put({
        ...purchase,
        balance_payable: money(Math.max(0, purchase.balance_payable - totalCredit)),
      })
    }
    await writeAudit(
      {
        action: 'purchase_return.posted',
        entityType: 'purchase',
        entityId: purchase.id,
        locationId: purchase.destination_location_id,
        actor,
        newValues: { returns: created.map((c) => ({ number: c.return_number, qty: c.qty_returned, credit: c.credit_amount })), totalCredit },
        reason: input.reason,
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_purchase_return',
        idempotencyKey: `purchase-return:${purchase.id}:${now}`,
        payload: { purchase_id: purchase.id, totalCredit },
      },
      targetDb
    )
    return created
  })
}

/** Open ordered-but-not-received quantities for later partial receipt. */
export async function openQuantities(purchaseId: string, targetDb: SraCarpetsDatabase = db) {
  const items = await targetDb.purchase_items.where('purchase_id').equals(purchaseId).toArray()
  return items
    .map((i) => ({ item: i, open_qty: toQty(Math.max(0, i.ordered_qty - i.received_qty)) }))
    .filter((r) => r.open_qty > 0)
}

export async function supplierPayable(supplierId: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const purchases = await targetDb.purchases.where('supplier_id').equals(supplierId).toArray()
  let payable = 0
  for (const p of purchases) {
    if (p.status !== 'draft') payable = money(payable + p.balance_payable)
  }
  return payable
}

export function purchaseStatusLabel(status: Purchase['status']): string {
  switch (status) {
    case 'draft':
      return 'Draft (nothing received)'
    case 'partial_received':
      return 'Partially received'
    case 'posted':
      return 'Received'
    case 'provisional_cost':
      return 'Received — provisional cost'
    case 'reversed':
      return 'Reversed'
    default:
      return status
  }
}
