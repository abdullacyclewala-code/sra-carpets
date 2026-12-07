import type {
  ApprovalRequest,
  Customer,
  Payment,
  PaymentAllocation,
  ProductVariant,
  Roll,
  Sale,
  SaleItem,
  SalePayment,
  SalesReturn,
  SalesReturnItem,
  StaffMember,
  StockUnit,
} from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings, getDeviceCode, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money, computeBaseQuantityAndRollCut } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { checkEmployeeLimits, suggestPrice } from '../lib/pricing'
import { isBrowserOnline } from '../lib/network'
import { writeAudit, enqueueOutbox } from './audit'
import { nextInvoiceNumber, nextLocalReceiptRef, nextDocumentNumber } from './sequences'
import {
  appendMovement,
  applyBalanceDelta,
  consumeFifo,
  getBalanceRow,
  holderKeyFor,
  persistCostAllocations,
  toQty,
} from './inventory'
import { postJournal } from './journal'
import { getOpenSession, recordCashMovement, resolvePaymentAccount } from './cash'

export interface SaleItemInput {
  variant_id: string
  roll_id?: string | null
  qty: number
  sale_unit: StockUnit
  actual_unit_price: number | null
  line_discount?: number
  price_source?: SaleItem['price_source']
  override_reason?: string
}

export interface SalePaymentInput {
  method: 'cash' | 'upi' | 'bank_transfer'
  amount: number
  upi_app?: string
  transaction_ref?: string
}

export interface SaleInput {
  customer_id: string
  location_id: string
  sale_type: 'retail' | 'wholesale'
  invoice_format: 'detailed_invoice' | 'cash_memo'
  sale_date?: string
  items: SaleItemInput[]
  payment_lines: SalePaymentInput[]
  notes?: string
  allow_negative_override?: boolean
  from_approval?: boolean
}

export interface PreparedLine {
  input: SaleItemInput
  variant: ProductVariant
  roll: Roll | null
  baseQty: number
  rollLengthFt: number | null
  areaSqft: number | null
  grossAmount: number
  lineDiscount: number
  lineTotal: number
  taxRate: number
  taxAmount: number
  suggestedPrice: number | null
  holderKey: string
  holderType: 'location' | 'pool'
  locationId: string | null
  stockPoolId: string | null
}

interface PreparedSale {
  customer: Customer
  lines: PreparedLine[]
  subtotal: number
  discountTotal: number
  taxTotal: number
  grandTotal: number
  taxEnabled: boolean
  payments: Array<SalePaymentInput & { accountId: string }>
  paidAtSale: number
  advanceAmount: number
  balanceDue: number
  locationHolder: { holderKey: string; holderType: 'location' | 'pool'; locationId: string | null; stockPoolId: string | null }
  locationName: string
}

interface PostingContext {
  settings: Awaited<ReturnType<typeof getBusinessSettings>>
  actor: StaffMember
  limits: { max_discount_percent: number; max_price_floor_percent: number; allow_credit_sale: boolean } | null
}

async function loadContext(actor: StaffMember, targetDb: SraCarpetsDatabase): Promise<PostingContext> {
  const settings = await getBusinessSettings(targetDb)
  let limits: PostingContext['limits'] = null
  if (actor.role === 'employee') {
    const limitRow = await targetDb.staff_limits.where('staff_id').equals(actor.id).first()
    limits = {
      max_discount_percent: limitRow?.max_discount_percent ?? 0,
      max_price_floor_percent: limitRow?.max_price_floor_percent ?? 0,
      allow_credit_sale: limitRow?.allow_credit_sale ?? false,
    }
  }
  return { settings, actor, limits }
}

async function resolveSellingHolder(
  locationId: string,
  targetDb: SraCarpetsDatabase
): Promise<PreparedSale['locationHolder'] & { locationName: string }> {
  const location = await targetDb.locations.get(locationId)
  if (!location) throw new BusinessRuleError('Choose a valid counter or shop location.', 'NOT_FOUND')
  if (!location.is_active) throw new BusinessRuleError('This location is inactive.', 'VALIDATION')
  if (location.stock_mode === 'shared_pool' && location.stock_pool_id) {
    return {
      holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: location.stock_pool_id }),
      holderType: 'pool',
      locationId: null,
      stockPoolId: location.stock_pool_id,
      locationName: location.name,
    }
  }
  return {
    holderKey: holderKeyFor({ holderType: 'location', locationId: location.id }),
    holderType: 'location',
    locationId: location.id,
    stockPoolId: null,
    locationName: location.name,
  }
}

async function prepareSale(
  input: SaleInput,
  ctx: PostingContext,
  targetDb: SraCarpetsDatabase
): Promise<PreparedSale> {
  const { settings, actor, limits } = ctx

  if (!input.items.length) throw new BusinessRuleError('Add at least one product to the bill.')
  if (!input.location_id) throw new BusinessRuleError('Choose the counter or shop making this sale.')

  // Employee counter restriction (Section 7)
  if (actor.role === 'employee') {
    if (!actor.is_active) throw new BusinessRuleError('This employee account is disabled.', 'PERMISSION')
    const assignment = await targetDb.staff_counter_assignments
      .where('[staff_id+location_id]')
      .equals([actor.id, input.location_id])
      .first()
    if (!assignment) {
      throw new BusinessRuleError('You are not assigned to this counter.', 'PERMISSION')
    }
  }

  const customer = await targetDb.customers.get(input.customer_id)
  if (!customer) throw new BusinessRuleError('Choose a customer or Walk-in Customer.', 'NOT_FOUND')

  const holder = await resolveSellingHolder(input.location_id, targetDb)

  const lines: PreparedLine[] = []
  let subtotal = 0
  let discountTotal = 0
  let taxTotal = 0

  for (const raw of input.items) {
    const variant = await targetDb.product_variants.get(raw.variant_id)
    if (!variant) throw new BusinessRuleError('A product on this bill no longer exists.', 'NOT_FOUND')
    const product = await targetDb.products.get(variant.product_id)
    const productName = product?.name ?? 'Product'
    const label = `${productName}${variant.size_display ? ` · ${variant.size_display}` : ''}`

    if (raw.qty === null || raw.qty === undefined || raw.qty <= 0) {
      throw new BusinessRuleError(`Enter a quantity greater than zero for ${label}.`)
    }
    if (raw.actual_unit_price === null || raw.actual_unit_price === undefined || raw.actual_unit_price <= 0) {
      throw new BusinessRuleError(
        `Enter the actual selling price for ${label}. A bill cannot be posted without a real price.`
      )
    }
    const allowedUnits =
      Array.isArray(variant.allowed_sale_units) && variant.allowed_sale_units.length
        ? variant.allowed_sale_units
        : [variant.base_unit]
    if (!allowedUnits.includes(raw.sale_unit)) {
      throw new BusinessRuleError(
        `${label} cannot be sold in ${raw.sale_unit}. Allowed: ${allowedUnits.join(', ')}.`
      )
    }

    let roll: Roll | null = null
    if (raw.roll_id) {
      roll = (await targetDb.rolls.get(raw.roll_id)) ?? null
      if (!roll) throw new BusinessRuleError('The selected roll no longer exists.', 'NOT_FOUND')
      if (roll.variant_id !== variant.id) throw new BusinessRuleError('The selected roll belongs to a different product.', 'VALIDATION')
      if (roll.status === 'exhausted') throw new BusinessRuleError(`Roll ${roll.roll_code} is exhausted.`, 'INSUFFICIENT_STOCK')
    }

    const conversion = computeBaseQuantityAndRollCut({
      qty: raw.qty,
      fromUnit: raw.sale_unit,
      baseUnit: variant.base_unit,
      areaSqft: variant.area_sqft,
      widthFt: variant.width_ft,
      rollWidthFt: roll?.width_ft ?? null,
    })
    if (!conversion.ok) {
      throw new BusinessRuleError(`${label}: ${conversion.error}`, 'CONVERSION')
    }

    const suggested = suggestPrice(variant, input.sale_type, customer)
    const grossAmount = money(raw.qty * raw.actual_unit_price)
    const lineDiscount = money(Math.min(raw.line_discount ?? 0, grossAmount))
    const lineTotal = money(grossAmount - lineDiscount)
    const taxRate = settings.gst_enabled ? product?.tax_rate_percent ?? settings.default_tax_percent : 0
    const taxAmount = money((lineTotal * taxRate) / 100)

    subtotal = money(subtotal + grossAmount)
    discountTotal = money(discountTotal + lineDiscount)
    taxTotal = money(taxTotal + taxAmount)

    lines.push({
      input: raw,
      variant,
      roll,
      baseQty: conversion.baseQty ?? raw.qty,
      rollLengthFt: conversion.rollLengthConsumedFt ?? null,
      areaSqft: conversion.areaSqft ?? variant.area_sqft ?? null,
      grossAmount,
      lineDiscount,
      lineTotal,
      taxRate,
      taxAmount,
      suggestedPrice: suggested.price,
      holderKey: roll ? roll.holder_key : holder.holderKey,
      holderType: roll ? roll.holder_type : holder.holderType,
      locationId: (roll ? roll.location_id : holder.locationId) ?? null,
      stockPoolId: (roll ? roll.stock_pool_id : holder.stockPoolId) ?? null,
    })

    void label
  }

  const grandTotal = money(subtotal - discountTotal + taxTotal)

  // Payments — never accept negative or non-finite amounts
  const payments: Array<SalePaymentInput & { accountId: string }> = []
  let paidTotal = 0
  for (const p of input.payment_lines ?? []) {
    if (!p.amount || p.amount <= 0) continue
    if (Number.isNaN(p.amount)) throw new BusinessRuleError('A payment amount is invalid.')
    const accountId = await resolvePaymentAccount(input.location_id, p.method, targetDb)
    payments.push({ ...p, amount: money(p.amount), accountId })
    paidTotal = money(paidTotal + p.amount)
  }

  const appliedToBill = Math.min(paidTotal, grandTotal)
  const advanceAmount = money(Math.max(0, paidTotal - grandTotal))
  const balanceDue = money(grandTotal - appliedToBill)

  // Section 7 — Walk-in cannot owe money. Credit/part-paid requires an identified customer.
  if (balanceDue > 0.004) {
    if (customer.is_walk_in) {
      throw new BusinessRuleError(
        'A credit or part-paid sale needs an identified customer. Walk-in Customer cannot owe money — collect the full amount or pick/create a customer with name and phone.',
        'CREDIT_NOT_ALLOWED'
      )
    }
    if (!customer.name?.trim() || !customer.phone?.trim()) {
      throw new BusinessRuleError(
        'Credit needs a customer with a name and phone number so the balance can be collected.',
        'CREDIT_NOT_ALLOWED'
      )
    }
    if (actor.role === 'employee' && !limits?.allow_credit_sale) {
      throw new BusinessRuleError(
        'Credit sales are not enabled for your account. Take full payment or ask the owner.',
        'PERMISSION'
      )
    }
  }

  // Employee price floor & discount limits → approval workflow
  if (actor.role === 'employee' && limits && !input.from_approval) {
    const check = checkEmployeeLimits(
      lines.map((l) => ({
        actual_unit_price: l.input.actual_unit_price ?? 0,
        suggested_price: l.suggestedPrice,
        qty: l.input.qty,
        line_discount: l.lineDiscount,
      })),
      limits
    )
    if (!check.withinLimits) {
      throw new PriceApprovalRequiredError(check.violations.join(' '), input)
    }
  }

  // Stock availability check up-front (transaction-safe response; re-checked at posting)
  for (const line of lines) {
    if (line.roll) {
      const available = line.roll.remaining_length_ft
      if ((line.rollLengthFt ?? 0) > available + 0.0005) {
        if (!(input.allow_negative_override && actor.role === 'owner' && settings.allow_owner_negative_override)) {
          throw new BusinessRuleError(
            `Roll ${line.roll.roll_code} has only ${available.toFixed(2)} ft remaining; this bill needs ${(line.rollLengthFt ?? 0).toFixed(2)} ft. Cut from another roll or get an owner override.`,
            'INSUFFICIENT_STOCK'
          )
        }
      }
    } else {
      const balance = await getBalanceRow(line.variant.id, line.holderKey, targetDb)
      const available = balance?.sellable_qty ?? 0
      if (available + 0.0005 < line.baseQty) {
        if (!(input.allow_negative_override && actor.role === 'owner' && settings.allow_owner_negative_override)) {
          const where = holder.locationName
          throw new BusinessRuleError(
            `Only ${available} available at ${where} for this size; the bill needs ${line.baseQty}. ` +
              `Blocked to protect stock. Receive stock or use an owner-approved negative override.`,
            'INSUFFICIENT_STOCK'
          )
        }
      }
    }
  }

  return {
    customer,
    lines,
    subtotal,
    discountTotal,
    taxTotal,
    grandTotal,
    taxEnabled: settings.gst_enabled,
    payments,
    paidAtSale: appliedToBill,
    advanceAmount,
    balanceDue,
    locationHolder: holder,
    locationName: holder.locationName,
  }
}

export class PriceApprovalRequiredError extends BusinessRuleError {
  constructor(message: string, public saleInput: SaleInput) {
    super(message, 'PRICE_LIMIT')
    this.name = 'PriceApprovalRequiredError'
  }
}

export interface PostedSaleResult {
  sale: Sale
  items: SaleItem[]
  pendingApproval?: ApprovalRequest
}

/**
 * Section 6 — Post a sale atomically: validates stock/price/credit/employee limits,
 * writes the immutable bill with snapshots, consumes FIFO lots, updates the stock
 * ledger + roll cuts, records payments & allocations, posts a balanced journal and
 * queues the sync outbox. Runs as one Dexie transaction — all or nothing.
 */
export async function postSale(
  input: SaleInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<PostedSaleResult> {
  const ctx = await loadContext(actor, targetDb)

  let prepared: PreparedSale
  try {
    prepared = await prepareSale(input, ctx, targetDb)
  } catch (err) {
    if (err instanceof PriceApprovalRequiredError && !input.from_approval) {
      return holdSaleForApproval(input, err, ctx, targetDb)
    }
    throw err
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const { settings } = ctx
    const device = await getDeviceCode(targetDb)
    const now = nowISO()
    const saleDate = input.sale_date ?? todayISODate()
    const online = isBrowserOnline()

    const localRef = await nextLocalReceiptRef(device, targetDb)
    const invoiceNumber = online
      ? await nextInvoiceNumber(settings.invoice_prefix, settings.fiscal_year, targetDb)
      : null

    const saleId = uuid()
    const idempotency = `sale:${saleId}`

    const sale: Sale = {
      id: saleId,
      invoice_number: invoiceNumber,
      local_receipt_ref: localRef,
      status: 'posted',
      sale_type: input.sale_type,
      invoice_format: input.invoice_format,
      location_id: input.location_id,
      customer_id: prepared.customer.id,
      customer_name_snapshot: prepared.customer.name,
      customer_phone_snapshot: prepared.customer.phone,
      sale_date: saleDate,
      subtotal: prepared.subtotal,
      discount_total: prepared.discountTotal,
      tax_enabled_snapshot: prepared.taxEnabled,
      tax_total: prepared.taxTotal,
      grand_total: prepared.grandTotal,
      amount_paid_at_sale: prepared.paidAtSale,
      total_collected: prepared.paidAtSale,
      balance_due: prepared.balanceDue,
      total_cogs: 0,
      gross_profit: 0,
      has_provisional_cost: false,
      has_negative_stock_override: false,
      notes: input.notes,
      device_id: device,
      sync_status: 'waiting_sync',
      idempotency_key: idempotency,
      created_by: actor.id,
      created_by_name: actor.full_name,
      created_at: now,
    }

    const saleItems: SaleItem[] = []
    let totalCogs = 0
    let anyProvisional = false
    let anyNegativeOverride = false

    for (const line of prepared.lines) {
      const saleItemId = uuid()
      const saleItem: SaleItem = {
        id: saleItemId,
        sale_id: saleId,
        variant_id: line.variant.id,
        roll_id: line.roll?.id ?? null,
        product_name_snapshot: (await targetDb.products.get(line.variant.product_id))?.name ?? 'Product',
        sku_snapshot: line.variant.variant_sku,
        size_display_snapshot: line.variant.size_display ?? null,
        qty: line.input.qty,
        sale_unit: line.input.sale_unit,
        base_qty_deducted: line.baseQty,
        base_unit_snapshot: line.variant.base_unit,
        suggested_price_snapshot: line.suggestedPrice,
        price_source: line.input.price_source ?? 'manual_override',
        override_reason: line.input.override_reason,
        actual_unit_price: money(line.input.actual_unit_price ?? 0),
        line_discount: line.lineDiscount,
        tax_rate_snapshot: line.taxRate,
        tax_amount_snapshot: line.taxAmount,
        line_total: line.lineTotal,
        cogs_total: 0,
        is_provisional_cost: false,
      }

      const fifo = await consumeFifo(
        {
          variantId: line.variant.id,
          holderKey: line.holderKey,
          qty: line.baseQty,
          fallbackUnitCost: line.variant.net_rate_reference,
        },
        targetDb
      )
      const allocations = await persistCostAllocations(saleItemId, fifo.allocations, targetDb)
      saleItem.cogs_total = fifo.totalCost
      saleItem.is_provisional_cost = fifo.anyProvisional
      if (fifo.anyProvisional) anyProvisional = true
      void allocations
      totalCogs = money(totalCogs + fifo.totalCost)

      // Stock ledger + roll cut
      if (line.roll) {
        const roll = (await targetDb.rolls.get(line.roll.id))!
        const cutLen = toQty(line.rollLengthFt ?? 0)
        const before = roll.remaining_length_ft
        const after = toQty(before - cutLen)
        if (after < -0.0005 && !input.allow_negative_override) {
          throw new BusinessRuleError(
            `Roll ${roll.roll_code} does not have enough remaining length. Posting blocked.`,
            'INSUFFICIENT_STOCK'
          )
        }
        const updatedRoll: Roll = {
          ...roll,
          remaining_length_ft: Math.max(0, after),
          status: after <= 0.0005 ? 'exhausted' : 'partial',
        }
        await targetDb.rolls.put(updatedRoll)
        await targetDb.roll_cuts.put({
          id: uuid(),
          roll_id: roll.id,
          sale_id: saleId,
          sale_item_id: saleItemId,
          cut_length_ft: cutLen,
          cut_width_ft: roll.width_ft,
          area_sqft: toQty(cutLen * roll.width_ft),
          length_before_ft: before,
          length_after_ft: updatedRoll.remaining_length_ft,
          is_reversed: false,
          cut_by: actor.id,
          cut_at: now,
        })
        await appendMovement(
          {
            variantId: line.variant.id,
            rollId: roll.id,
            holderKey: roll.holder_key,
            holderType: roll.holder_type,
            locationId: roll.location_id,
            stockPoolId: roll.stock_pool_id,
            counterLocationId: input.location_id,
            movementType: 'sale',
            stockBucket: 'sellable',
            qtyDelta: -line.baseQty,
            baseUnit: line.variant.base_unit,
            unitCostSnapshot: fifo.allocations[0]?.unit_cost_at_sale ?? null,
            isProvisionalCost: fifo.anyProvisional,
            referenceType: 'sale',
            referenceId: saleId,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        // Roll stock is also reflected in the summary balance
        await applyBalanceDelta(
          {
            variantId: line.variant.id,
            holderKey: roll.holder_key,
            holderType: roll.holder_type,
            locationId: roll.location_id,
            stockPoolId: roll.stock_pool_id,
            sellableDelta: -line.baseQty,
          },
          targetDb
        )
      } else {
        const balance = await getBalanceRow(line.variant.id, line.holderKey, targetDb)
        const available = balance?.sellable_qty ?? 0
        if (available + 0.0005 < line.baseQty) {
          if (!(input.allow_negative_override && settings.allow_owner_negative_override && actor.role === 'owner')) {
            throw new BusinessRuleError(
              'Stock changed while completing this bill and is no longer sufficient. Nothing was posted.',
              'INSUFFICIENT_STOCK'
            )
          }
          anyNegativeOverride = true
        }
        await appendMovement(
          {
            variantId: line.variant.id,
            holderKey: line.holderKey,
            holderType: line.holderType,
            locationId: line.locationId,
            stockPoolId: line.stockPoolId,
            counterLocationId: input.location_id,
            movementType: 'sale',
            stockBucket: 'sellable',
            qtyDelta: -line.baseQty,
            baseUnit: line.variant.base_unit,
            unitCostSnapshot: fifo.allocations[0]?.unit_cost_at_sale ?? null,
            isProvisionalCost: fifo.anyProvisional,
            isNegativeOverride: anyNegativeOverride,
            referenceType: 'sale',
            referenceId: saleId,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        await applyBalanceDelta(
          {
            variantId: line.variant.id,
            holderKey: line.holderKey,
            holderType: line.holderType,
            locationId: line.locationId,
            stockPoolId: line.stockPoolId,
            sellableDelta: -line.baseQty,
            hasNegativeOverride: anyNegativeOverride,
          },
          targetDb
        )
      }

      await targetDb.sale_items.put(saleItem)
      saleItems.push(saleItem)
    }

    sale.total_cogs = totalCogs
    // Net sales excludes tax; gross profit = net sales − COGS (Section 9)
    sale.gross_profit = money(prepared.subtotal - prepared.discountTotal - totalCogs)
    sale.has_provisional_cost = anyProvisional
    sale.has_negative_stock_override = anyNegativeOverride
    await targetDb.sales.put(sale)

    // Payments, allocations & sale_payments
    const salePayments: SalePayment[] = []
    let remainingToAllocate = prepared.grandTotal
    const openSession = await getOpenSession(input.location_id, actor.id, targetDb)
    for (const p of prepared.payments) {
      const paymentId = uuid()
      const applicable = money(Math.min(p.amount, remainingToAllocate))
      remainingToAllocate = money(remainingToAllocate - applicable)
      const advance = money(p.amount - applicable)
      const paymentNumber = await nextDocumentNumber('PAY', settings.invoice_prefix, targetDb)
      const payment: Payment = {
        id: paymentId,
        payment_number: paymentNumber,
        direction: 'inbound',
        party_type: 'customer',
        customer_id: prepared.customer.id,
        location_id: input.location_id,
        account_id: p.accountId,
        payment_method: p.method,
        upi_app: p.upi_app,
        transaction_ref: p.transaction_ref,
        amount: money(p.amount),
        unallocated_amount: advance,
        payment_date: saleDate,
        cash_session_id: p.method === 'cash' ? (openSession?.id ?? null) : null,
        notes: advance > 0 ? 'Overpayment kept as customer advance.' : undefined,
        is_reversal: false,
        idempotency_key: `payment:${paymentId}`,
        created_by: actor.id,
        created_at: now,
      }
      await targetDb.payments.put(payment)
      if (applicable > 0) {
        const allocation: PaymentAllocation = {
          id: uuid(),
          payment_id: paymentId,
          sale_id: saleId,
          allocated_amount: applicable,
          allocated_at: now,
        }
        await targetDb.payment_allocations.put(allocation)
      }
      const sp: SalePayment = {
        id: uuid(),
        sale_id: saleId,
        payment_id: paymentId,
        method: p.method,
        upi_app: p.upi_app,
        transaction_ref: p.transaction_ref,
        amount: money(applicable),
      }
      await targetDb.sale_payments.put(sp)
      salePayments.push(sp)

      if (p.method === 'cash' && applicable > 0) {
        await targetDb.cash_movements.put(
          recordCashMovement(
            {
              cash_session_id: openSession?.id ?? null,
              location_id: input.location_id,
              account_id: p.accountId,
              direction: 'in',
              amount: applicable,
              movement_reason: 'sale',
              reference_id: saleId,
              created_by: actor.id,
            })
        )
      }
    }

    // Balanced double-entry journal
    const journalLines: Parameters<typeof postJournal>[0]['lines'] = []
    for (const p of prepared.payments) {
      journalLines.push({
        account_id: p.accountId,
        debit: p.amount,
        memo: `${p.method === 'upi' ? `UPI${p.upi_app ? ` (${p.upi_app})` : ''}` : p.method === 'bank_transfer' ? 'Bank transfer' : 'Cash'} received${p.transaction_ref ? ` ref ${p.transaction_ref}` : ''}`,
      })
    }
    if (sale.balance_due > 0.004) {
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_AR,
        debit: sale.balance_due,
        party_type: 'customer',
        party_id: prepared.customer.id,
        memo: `Credit balance on ${invoiceNumber ?? localRef}`,
      })
    }
    const netSales = money(prepared.subtotal - prepared.discountTotal)
    journalLines.push({ account_id: SYSTEM_IDS.ACC_REVENUE, credit: netSales, memo: 'Net sales (excludes tax)' })
    if (prepared.taxTotal > 0) {
      journalLines.push({ account_id: SYSTEM_IDS.ACC_GST_OUT, credit: prepared.taxTotal, memo: 'Output GST' })
    }
    if (totalCogs > 0) {
      journalLines.push({ account_id: SYSTEM_IDS.ACC_COGS, debit: totalCogs, memo: 'FIFO cost of goods sold' })
      journalLines.push({ account_id: SYSTEM_IDS.ACC_INVENTORY, credit: totalCogs, memo: 'Inventory released' })
    }
    if (prepared.advanceAmount > 0) {
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_CUST_ADV,
        credit: prepared.advanceAmount,
        party_type: 'customer',
        party_id: prepared.customer.id,
        memo: 'Overpayment held as customer advance',
      })
    }
    await postJournal(
      {
        entry_date: saleDate,
        reference_type: 'sale',
        reference_id: saleId,
        location_id: input.location_id,
        description: `${input.invoice_format === 'cash_memo' ? 'Cash memo' : 'Invoice'} ${invoiceNumber ?? localRef} — ${prepared.customer.name}`,
        created_by: actor.id,
        lines: journalLines,
      },
      targetDb
    )

    await writeAudit(
      {
        action: 'sale.posted',
        entityType: 'sale',
        entityId: saleId,
        locationId: input.location_id,
        actor,
        newValues: {
          invoice_number: invoiceNumber,
          local_receipt_ref: localRef,
          grand_total: sale.grand_total,
          balance_due: sale.balance_due,
          balance_due_sales: sale.balance_due,
          cogs: totalCogs,
          provisional: anyProvisional,
          items: saleItems.length,
          offline: !online,
        },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_sale',
        idempotencyKey: idempotency,
        payload: {
          sale_id: saleId,
          invoice_number: invoiceNumber,
          local_receipt_ref: localRef,
          location_id: input.location_id,
          device_id: device,
          grand_total: sale.grand_total,
          item_count: saleItems.length,
        },
      },
      targetDb
    )

    return { sale, items: saleItems }
  })
}

/** Employee exceeded price/discount limits: bill is saved but held, no stock or money moves. */
async function holdSaleForApproval(
  input: SaleInput,
  err: PriceApprovalRequiredError,
  ctx: PostingContext,
  targetDb: SraCarpetsDatabase
): Promise<PostedSaleResult> {
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const actor = ctx.actor
    const device = await getDeviceCode(targetDb)
    const now = nowISO()
    const localRef = await nextLocalReceiptRef(device, targetDb)
    const customer = await targetDb.customers.get(input.customer_id)
    if (!customer) throw new BusinessRuleError('Choose a customer.', 'NOT_FOUND')

    let subtotal = 0
    let discountTotal = 0
    let taxTotal = 0
    const items: SaleItem[] = []
    const saleId = uuid()

    for (const raw of input.items) {
      const variant = await targetDb.product_variants.get(raw.variant_id)
      if (!variant) throw new BusinessRuleError('A product on this bill no longer exists.', 'NOT_FOUND')
      const product = await targetDb.products.get(variant.product_id)
      const gross = money(raw.qty * (raw.actual_unit_price ?? 0))
      const disc = money(Math.min(raw.line_discount ?? 0, gross))
      const total = money(gross - disc)
      const settings = ctx.settings
      const taxRate = settings.gst_enabled ? product?.tax_rate_percent ?? settings.default_tax_percent : 0
      const tax = money((total * taxRate) / 100)
      subtotal = money(subtotal + gross)
      discountTotal = money(discountTotal + disc)
      taxTotal = money(taxTotal + tax)
      const item: SaleItem = {
        id: uuid(),
        sale_id: saleId,
        variant_id: variant.id,
        roll_id: raw.roll_id ?? null,
        product_name_snapshot: product?.name ?? 'Product',
        sku_snapshot: variant.variant_sku,
        size_display_snapshot: variant.size_display ?? null,
        qty: raw.qty,
        sale_unit: raw.sale_unit,
        base_qty_deducted: raw.qty,
        base_unit_snapshot: variant.base_unit,
        suggested_price_snapshot: suggestPrice(variant, input.sale_type, customer).price,
        price_source: raw.price_source ?? 'manual_override',
        override_reason: raw.override_reason,
        actual_unit_price: money(raw.actual_unit_price ?? 0),
        line_discount: disc,
        tax_rate_snapshot: taxRate,
        tax_amount_snapshot: tax,
        line_total: total,
        cogs_total: 0,
        is_provisional_cost: true,
      }
      items.push(item)
    }

    const grand = money(subtotal - discountTotal + taxTotal)
    const paid = money((input.payment_lines ?? []).reduce((s, p) => s + (p.amount > 0 ? p.amount : 0), 0))
    const applied = Math.min(paid, grand)

    const sale: Sale = {
      id: saleId,
      invoice_number: null,
      local_receipt_ref: localRef,
      status: 'pending_approval',
      sale_type: input.sale_type,
      invoice_format: input.invoice_format,
      location_id: input.location_id,
      customer_id: customer.id,
      customer_name_snapshot: customer.name,
      customer_phone_snapshot: customer.phone,
      sale_date: input.sale_date ?? todayISODate(),
      subtotal,
      discount_total: discountTotal,
      tax_enabled_snapshot: ctx.settings.gst_enabled,
      tax_total: taxTotal,
      grand_total: grand,
      amount_paid_at_sale: money(applied),
      total_collected: 0,
      balance_due: grand,
      total_cogs: 0,
      gross_profit: 0,
      has_provisional_cost: false,
      has_negative_stock_override: false,
      requires_approval_reason: err.message,
      notes: input.notes,
      device_id: device,
      sync_status: 'local_draft',
      idempotency_key: `sale:${saleId}`,
      created_by: actor.id,
      created_by_name: actor.full_name,
      created_at: now,
    }
    await targetDb.sales.put(sale)
    await targetDb.sale_items.bulkPut(items)

    const approval: ApprovalRequest = {
      id: uuid(),
      request_type: 'price_override',
      reference_type: 'sale',
      reference_id: saleId,
      location_id: input.location_id,
      requested_by: actor.id,
      requested_by_name: actor.full_name,
      reason: err.message,
      payload: {
        sale_input: input,
        local_receipt_ref: localRef,
        grand_total: grand,
        requested_at: now,
      },
      status: 'pending',
      created_at: now,
    }
    await targetDb.approval_requests.put(approval)
    await writeAudit(
      {
        action: 'sale.held_for_approval',
        entityType: 'sale',
        entityId: saleId,
        locationId: input.location_id,
        actor,
        newValues: { reason: err.message, local_receipt_ref: localRef, grand_total: grand },
      },
      targetDb
    )
    return { sale, items, pendingApproval: approval }
  })
}

export async function approveHeldSale(
  approvalId: string,
  owner: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<PostedSaleResult> {
  if (owner.role !== 'owner') throw new BusinessRuleError('Only the owner can approve held bills.', 'PERMISSION')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const approval = await targetDb.approval_requests.get(approvalId)
    if (!approval) throw new BusinessRuleError('Approval request not found.', 'NOT_FOUND')
    if (approval.status !== 'pending') throw new BusinessRuleError('This request was already reviewed.', 'CONFLICT')
    const saleInput = approval.payload.sale_input as SaleInput
    const heldSaleId = approval.reference_id

    const result = await postSale({ ...saleInput, from_approval: true }, owner, targetDb)

    // Replace the held placeholder so there is exactly one bill with one number
    await targetDb.sale_items.where('sale_id').equals(heldSaleId).delete()
    await targetDb.sales.delete(heldSaleId)

    await targetDb.approval_requests.put({
      ...approval,
      status: 'approved',
      reviewed_by: owner.id,
      review_notes: `Approved by ${owner.full_name}. Posted as ${result.sale.invoice_number ?? result.sale.local_receipt_ref}.`,
      reviewed_at: nowISO(),
    })
    await writeAudit(
      {
        action: 'sale.approved',
        entityType: 'sale',
        entityId: result.sale.id,
        locationId: approval.location_id,
        actor: owner,
        oldValues: { held_sale_id: heldSaleId },
        newValues: { posted_sale_id: result.sale.id, invoice: result.sale.invoice_number ?? result.sale.local_receipt_ref },
        reason: approval.reason,
      },
      targetDb
    )
    return result
  })
}

export async function rejectHeldSale(
  approvalId: string,
  owner: StaffMember,
  notes: string,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (owner.role !== 'owner') throw new BusinessRuleError('Only the owner can reject held bills.', 'PERMISSION')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const approval = await targetDb.approval_requests.get(approvalId)
    if (!approval) throw new BusinessRuleError('Approval request not found.', 'NOT_FOUND')
    if (approval.status !== 'pending') throw new BusinessRuleError('This request was already reviewed.', 'CONFLICT')
    const sale = await targetDb.sales.get(approval.reference_id)
    if (sale && sale.status === 'pending_approval') {
      await targetDb.sales.put({
        ...sale,
        status: 'rejected',
        requires_approval_reason: `${sale.requires_approval_reason ?? ''} — Rejected: ${notes}`,
      })
    }
    await targetDb.approval_requests.put({
      ...approval,
      status: 'rejected',
      reviewed_by: owner.id,
      review_notes: notes,
      reviewed_at: nowISO(),
    })
    await writeAudit(
      {
        action: 'sale.rejected',
        entityType: 'sale',
        entityId: approval.reference_id,
        locationId: approval.location_id,
        actor: owner,
        newValues: { notes },
      },
      targetDb
    )
  })
}

/**
 * Section 6 — Later collection. A new payment + allocation; the original bill's
 * total never changes. Any excess becomes customer advance.
 */
export async function recordCustomerCollection(
  input: {
    customer_id: string
    location_id: string
    amount: number
    payment_method: 'cash' | 'upi' | 'bank_transfer'
    upi_app?: string
    transaction_ref?: string
    allocations: Array<{ sale_id: string; amount: number }>
    payment_date?: string
    notes?: string
    cash_session_id?: string | null
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Payment> {
  if (!(input.amount > 0)) throw new BusinessRuleError('Payment amount must be greater than zero.')
  const customer = await targetDb.customers.get(input.customer_id)
  if (!customer) throw new BusinessRuleError('Choose a customer.', 'NOT_FOUND')
  if (customer.is_walk_in) {
    throw new BusinessRuleError('Walk-in Customer cannot have a running balance or collection.', 'CREDIT_NOT_ALLOWED')
  }
  if (actor.role === 'employee') {
    const assignment = await targetDb.staff_counter_assignments
      .where('[staff_id+location_id]')
      .equals([actor.id, input.location_id])
      .first()
    if (!assignment) throw new BusinessRuleError('You are not assigned to this counter.', 'PERMISSION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const accountId = await resolvePaymentAccount(input.location_id, input.payment_method, targetDb)
    const paymentDate = input.payment_date ?? todayISODate()

    const allocSum = money(input.allocations.reduce((s, a) => s + a.amount, 0))
    if (allocSum > input.amount + 0.004) {
      throw new BusinessRuleError('Allocations cannot exceed the amount received.')
    }
    for (const a of input.allocations) {
      if (!(a.amount > 0)) throw new BusinessRuleError('Each allocation must be greater than zero.')
      const sale = await targetDb.sales.get(a.sale_id)
      if (!sale) throw new BusinessRuleError('A bill being settled no longer exists.', 'NOT_FOUND')
      if (sale.customer_id !== input.customer_id) {
        throw new BusinessRuleError('A bill belongs to a different customer.', 'VALIDATION')
      }
      if (sale.status !== 'posted') throw new BusinessRuleError('Only posted bills can be settled.', 'VALIDATION')
      if (a.amount > sale.balance_due + 0.004) {
        throw new BusinessRuleError(
          `Allocation for ${sale.invoice_number ?? sale.local_receipt_ref} exceeds its outstanding balance of ₹${sale.balance_due.toFixed(2)}.`
        )
      }
    }

    const paymentId = uuid()
    const advance = money(input.amount - allocSum)
    const openSession = await getOpenSession(input.location_id, actor.id, targetDb)
    const paymentNumber = await nextDocumentNumber('PAY', settings.invoice_prefix, targetDb)
    const payment: Payment = {
      id: paymentId,
      payment_number: paymentNumber,
      direction: 'inbound',
      party_type: 'customer',
      customer_id: input.customer_id,
      location_id: input.location_id,
      account_id: accountId,
      payment_method: input.payment_method,
      upi_app: input.upi_app,
      transaction_ref: input.transaction_ref,
      amount: money(input.amount),
      unallocated_amount: advance,
      payment_date: paymentDate,
      cash_session_id: input.payment_method === 'cash' ? (input.cash_session_id ?? openSession?.id ?? null) : null,
      notes: input.notes,
      is_reversal: false,
      idempotency_key: `payment:${paymentId}`,
      created_by: actor.id,
      created_at: now,
    }
    await targetDb.payments.put(payment)

    for (const a of input.allocations) {
      const sale = (await targetDb.sales.get(a.sale_id))!
      await targetDb.payment_allocations.put({
        id: uuid(),
        payment_id: paymentId,
        sale_id: sale.id,
        allocated_amount: money(a.amount),
        allocated_at: now,
      })
      await targetDb.sales.put({
        ...sale,
        total_collected: money(sale.total_collected + a.amount),
        balance_due: money(sale.balance_due - a.amount),
      })
    }

    const lines: Parameters<typeof postJournal>[0]['lines'] = [
      {
        account_id: accountId,
        debit: payment.amount,
        memo: `${input.payment_method === 'upi' ? 'UPI collection' : input.payment_method === 'bank_transfer' ? 'Bank collection' : 'Cash collection'}${input.transaction_ref ? ` ref ${input.transaction_ref}` : ''}`,
      },
      {
        account_id: SYSTEM_IDS.ACC_AR,
        credit: allocSum,
        party_type: 'customer',
        party_id: input.customer_id,
        memo: 'Against outstanding invoices',
      },
    ]
    if (advance > 0) {
      lines.push({
        account_id: SYSTEM_IDS.ACC_CUST_ADV,
        credit: advance,
        party_type: 'customer',
        party_id: input.customer_id,
        memo: 'Unallocated collection held as advance',
      })
    }
    await postJournal(
      {
        entry_date: paymentDate,
        reference_type: 'payment',
        reference_id: paymentId,
        location_id: input.location_id,
        description: `Customer collection ${payment.payment_number} — ${customer.name}`,
        created_by: actor.id,
        lines,
      },
      targetDb
    )

    if (input.payment_method === 'cash') {
      await targetDb.cash_movements.put(
        recordCashMovement(
          {
            cash_session_id: payment.cash_session_id ?? null,
            location_id: input.location_id,
            account_id: accountId,
            direction: 'in',
            amount: payment.amount,
            movement_reason: 'collection',
            reference_id: paymentId,
            created_by: actor.id,
          })
      )
    }

    await writeAudit(
      {
        action: 'payment.collected',
        entityType: 'payment',
        entityId: paymentId,
        locationId: input.location_id,
        actor,
        newValues: { amount: payment.amount, allocated: allocSum, advance, method: input.payment_method },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_payment',
        idempotencyKey: payment.idempotency_key,
        payload: { payment, allocations: input.allocations, device_id: device },
      },
      targetDb
    )
    return payment
  })
}

export interface ReturnInput {
  sale_id: string
  items: Array<{ sale_item_id: string; qty: number; inspection_result: 'sellable' | 'damaged' }>
  settlement_mode: 'cash_refund' | 'upi_refund' | 'bank_refund' | 'customer_credit'
  reason: string
  return_type?: 'return' | 'full_cancellation'
}

/**
 * Section 6 — Returns & cancellations. Original bill is never edited; a linked
 * return restores stock (sellable or damaged after inspection), reverses the paid
 * amount or issues customer credit, and posts balanced reversal journals.
 * Employees can only request; the owner posts.
 */
export async function createSalesReturn(
  input: ReturnInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<SalesReturn> {
  if (!input.items.length) throw new BusinessRuleError('Choose at least one item to return.')
  if (!input.reason.trim()) throw new BusinessRuleError('A return reason is required.')

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const sale = await targetDb.sales.get(input.sale_id)
    if (!sale) throw new BusinessRuleError('Original bill not found.', 'NOT_FOUND')
    if (sale.status !== 'posted') throw new BusinessRuleError('Only posted bills can be returned.', 'VALIDATION')
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const device = await getDeviceCode(targetDb)

    const existingReturnItems = await targetDb.sales_return_items.toArray()
    const priorReturns = await targetDb.sales_returns.where('sale_id').equals(sale.id).toArray()
    const postedReturnIds = new Set(priorReturns.filter((r) => r.status === 'posted').map((r) => r.id))
    const alreadyReturned = new Map<string, number>()
    for (const ri of existingReturnItems) {
      if (postedReturnIds.has(ri.sales_return_id)) {
        alreadyReturned.set(ri.sale_item_id, (alreadyReturned.get(ri.sale_item_id) ?? 0) + ri.qty_returned)
      }
    }

    const employeeRequestOnly = actor.role === 'employee'
    const returnNumber = await nextDocumentNumber('RET', settings.invoice_prefix, targetDb)
    const returnId = uuid()

    let totalReturn = 0
    const returnItems: SalesReturnItem[] = []

    for (const item of input.items) {
      const saleItem = await targetDb.sale_items.get(item.sale_item_id)
      if (!saleItem || saleItem.sale_id !== sale.id) {
        throw new BusinessRuleError('A return line does not belong to this bill.', 'VALIDATION')
      }
      const previous = alreadyReturned.get(saleItem.id) ?? 0
      if (item.qty <= 0) throw new BusinessRuleError('Return quantity must be greater than zero.')
      if (item.qty > saleItem.qty - previous + 0.0005) {
        throw new BusinessRuleError(
          `Cannot return ${item.qty} of ${saleItem.product_name_snapshot}: only ${(saleItem.qty - previous).toFixed(2)} remain returnable.`
        )
      }
      const perUnit = saleItem.qty > 0 ? saleItem.line_total / saleItem.qty : 0
      const refundAmount = money(perUnit * item.qty)
      totalReturn = money(totalReturn + refundAmount)
      returnItems.push({
        id: uuid(),
        sales_return_id: returnId,
        sale_item_id: saleItem.id,
        variant_id: saleItem.variant_id,
        qty_returned: item.qty,
        base_qty_returned: saleItem.qty > 0 ? toQty((saleItem.base_qty_deducted / saleItem.qty) * item.qty) : item.qty,
        inspection_result: item.inspection_result,
        refund_amount: refundAmount,
      })
    }

    const settlementAccountId =
      input.settlement_mode === 'customer_credit'
        ? SYSTEM_IDS.ACC_CUST_ADV
        : await resolvePaymentAccount(
            sale.location_id,
            input.settlement_mode === 'cash_refund'
              ? 'cash'
              : input.settlement_mode === 'upi_refund'
                ? 'upi'
                : 'bank_transfer',
            targetDb
          )

    const salesReturn: SalesReturn = {
      id: returnId,
      return_number: returnNumber,
      sale_id: sale.id,
      customer_id: sale.customer_id,
      location_id: sale.location_id,
      status: employeeRequestOnly ? 'requested' : 'posted',
      return_type: input.return_type ?? 'return',
      settlement_mode: input.settlement_mode,
      refund_account_id: settlementAccountId,
      total_return_amount: totalReturn,
      reason: input.reason.trim(),
      requested_by: actor.id,
      approved_by: employeeRequestOnly ? null : actor.id,
      created_at: now,
    }

    if (employeeRequestOnly) {
      await targetDb.sales_returns.put(salesReturn)
      await targetDb.sales_return_items.bulkPut(returnItems)
      const approval: ApprovalRequest = {
        id: uuid(),
        request_type: 'return_cancellation',
        reference_type: 'sales_return',
        reference_id: returnId,
        location_id: sale.location_id,
        requested_by: actor.id,
        requested_by_name: actor.full_name,
        reason: input.reason.trim(),
        payload: { return_input: input, return_number: returnNumber },
        status: 'pending',
        created_at: now,
      }
      await targetDb.approval_requests.put(approval)
      await writeAudit(
        {
          action: 'sale_return.requested',
          entityType: 'sales_return',
          entityId: returnId,
          locationId: sale.location_id,
          actor,
          newValues: { return_number: returnNumber, amount: totalReturn },
        },
        targetDb
      )
      return salesReturn
    }

    await targetDb.sales_returns.put(salesReturn)
    await targetDb.sales_return_items.bulkPut(returnItems)

    // Stock restoration + cost reversal
    let totalCostReversed = 0
    for (const ri of returnItems) {
      const saleItem = (await targetDb.sale_items.get(ri.sale_item_id))!
      const costLots = await targetDb.sale_item_cost_lots.where('sale_item_id').equals(saleItem.id).toArray()
      const itemCogs = money(costLots.reduce((s, l) => s + l.total_cost, 0))
      const unitCogs = saleItem.base_qty_deducted > 0 ? itemCogs / saleItem.base_qty_deducted : 0
      const costReversed = money(unitCogs * ri.base_qty_returned)
      totalCostReversed = money(totalCostReversed + costReversed)

      const location = await targetDb.locations.get(sale.location_id)
      const holder =
        location?.stock_mode === 'shared_pool' && location.stock_pool_id
          ? {
              holderKey: holderKeyFor({ holderType: 'pool', stockPoolId: location.stock_pool_id }),
              holderType: 'pool' as const,
              locationId: null,
              stockPoolId: location.stock_pool_id,
            }
          : {
              holderKey: holderKeyFor({ holderType: 'location', locationId: sale.location_id }),
              holderType: 'location' as const,
              locationId: sale.location_id,
              stockPoolId: null,
            }

      if (ri.inspection_result === 'sellable') {
        const unitCost = unitCogs > 0 ? money(unitCogs) : null
        await targetDb.stock_lots.put({
          id: uuid(),
          variant_id: ri.variant_id,
          holder_key: holder.holderKey,
          holder_type: holder.holderType,
          location_id: holder.locationId,
          stock_pool_id: holder.stockPoolId,
          source_type: 'return',
          source_id: returnId,
          received_at: now,
          initial_qty: ri.base_qty_returned,
          remaining_qty: ri.base_qty_returned,
          unit_cost: unitCost,
          freight_allocated_per_unit: 0,
          landed_unit_cost: unitCost,
          is_provisional_cost: saleItem.is_provisional_cost || unitCost === null,
          created_at: now,
        })
        await appendMovement(
          {
            variantId: ri.variant_id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            counterLocationId: sale.location_id,
            movementType: 'customer_return_sellable',
            stockBucket: 'sellable',
            qtyDelta: ri.base_qty_returned,
            baseUnit: saleItem.base_unit_snapshot,
            unitCostSnapshot: unitCost,
            isProvisionalCost: saleItem.is_provisional_cost,
            referenceType: 'sales_return',
            referenceId: returnId,
            reason: input.reason,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        await applyBalanceDelta(
          {
            variantId: ri.variant_id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            sellableDelta: ri.base_qty_returned,
          },
          targetDb
        )
      } else {
        await appendMovement(
          {
            variantId: ri.variant_id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            counterLocationId: sale.location_id,
            movementType: 'customer_return_damaged',
            stockBucket: 'damaged',
            qtyDelta: ri.base_qty_returned,
            baseUnit: saleItem.base_unit_snapshot,
            unitCostSnapshot: null,
            isProvisionalCost: saleItem.is_provisional_cost,
            referenceType: 'sales_return',
            referenceId: returnId,
            reason: `Damaged on return — ${input.reason}`,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        await applyBalanceDelta(
          {
            variantId: ri.variant_id,
            holderKey: holder.holderKey,
            holderType: holder.holderType,
            locationId: holder.locationId,
            stockPoolId: holder.stockPoolId,
            damagedDelta: ri.base_qty_returned,
          },
          targetDb
        )
      }
    }

    // Journal: reverse revenue (+ tax) and inventory for returned goods
    // refund_amount is pre-tax (line_total excludes tax); tax is apportioned exactly.
    const netRefund = money(returnItems.reduce((s, ri) => s + ri.refund_amount, 0))
    const returnTaxBase = money(sale.subtotal - sale.discount_total)
    const effectiveTaxPortion =
      sale.tax_enabled_snapshot && returnTaxBase > 0 && sale.tax_total > 0
        ? money((netRefund * sale.tax_total) / returnTaxBase)
        : 0
    const revenuePortion = money(netRefund - effectiveTaxPortion)
    const totalRefundWithTax = money(netRefund + effectiveTaxPortion)

    const lines: Parameters<typeof postJournal>[0]['lines'] = [
      { account_id: SYSTEM_IDS.ACC_RETURNS, debit: revenuePortion, memo: 'Sales return — revenue reversed' },
    ]
    if (effectiveTaxPortion > 0) {
      lines.push({ account_id: SYSTEM_IDS.ACC_GST_OUT, debit: effectiveTaxPortion, memo: 'Output GST reversed' })
    }
    lines.push({
      account_id: settlementAccountId,
      credit: totalRefundWithTax,
      party_type: 'customer',
      party_id: sale.customer_id,
      memo: input.settlement_mode === 'customer_credit' ? 'Customer credit issued' : 'Refund paid',
    })
    if (totalCostReversed > 0) {
      lines.push({ account_id: SYSTEM_IDS.ACC_INVENTORY, debit: totalCostReversed, memo: 'Returned goods back to stock' })
      lines.push({ account_id: SYSTEM_IDS.ACC_COGS, credit: totalCostReversed, memo: 'COGS reversed for return' })
    }
    await postJournal(
      {
        entry_date: todayISODate(),
        reference_type: 'sales_return',
        reference_id: returnId,
        location_id: sale.location_id,
        description: `Return ${returnNumber} against ${sale.invoice_number ?? sale.local_receipt_ref}`,
        created_by: actor.id,
        lines,
      },
      targetDb
    )

    if (input.settlement_mode === 'cash_refund' && totalRefundWithTax > 0) {
      const openSession = await getOpenSession(sale.location_id, actor.id, targetDb)
      await targetDb.cash_movements.put(
        recordCashMovement(
          {
            cash_session_id: openSession?.id ?? null,
            location_id: sale.location_id,
            account_id: settlementAccountId,
            direction: 'out',
            amount: totalRefundWithTax,
            movement_reason: 'refund',
            reference_id: returnId,
            created_by: actor.id,
          })
      )
    }

    if (input.return_type === 'full_cancellation') {
      await targetDb.sales.put({
        ...sale,
        status: 'reversed',
        reversed_by_id: returnId,
        reversal_reason: input.reason,
      })
    }

    await writeAudit(
      {
        action: input.return_type === 'full_cancellation' ? 'sale.cancelled' : 'sale_return.posted',
        entityType: 'sales_return',
        entityId: returnId,
        locationId: sale.location_id,
        actor,
        newValues: {
          return_number: returnNumber,
          sale_invoice: sale.invoice_number ?? sale.local_receipt_ref,
          amount: totalRefundWithTax,
          items: returnItems.map((r) => ({ variant: r.variant_id, qty: r.qty_returned, inspection: r.inspection_result })),
        },
        reason: input.reason,
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_sale_return',
        idempotencyKey: `sale-return:${returnId}`,
        payload: { sales_return: salesReturn, items: returnItems, device_id: device },
      },
      targetDb
    )

    return salesReturn
  })
}

export async function approveRequestedReturn(
  returnId: string,
  owner: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<SalesReturn> {
  if (owner.role !== 'owner') throw new BusinessRuleError('Only the owner can approve returns.', 'PERMISSION')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const salesReturn = await targetDb.sales_returns.get(returnId)
    if (!salesReturn) throw new BusinessRuleError('Return request not found.', 'NOT_FOUND')
    if (salesReturn.status !== 'requested') throw new BusinessRuleError('This return was already handled.', 'CONFLICT')
    const items = await targetDb.sales_return_items.where('sales_return_id').equals(returnId).toArray()
    const approval = await targetDb.approval_requests
      .filter((a) => a.reference_type === 'sales_return' && a.reference_id === returnId && a.status === 'pending')
      .first()

    // Remove the pending shell, then post cleanly as the owner.
    await targetDb.sales_return_items.where('sales_return_id').equals(returnId).delete()
    await targetDb.sales_returns.delete(returnId)
    const original = approval?.payload.return_input as ReturnInput | undefined
    const input: ReturnInput = original ?? {
      sale_id: salesReturn.sale_id,
      items: items.map((i) => ({ sale_item_id: i.sale_item_id, qty: i.qty_returned, inspection_result: i.inspection_result })),
      settlement_mode: salesReturn.settlement_mode,
      reason: salesReturn.reason,
      return_type: salesReturn.return_type,
    }
    if (approval) {
      await targetDb.approval_requests.put({
        ...approval,
        status: 'approved',
        reviewed_by: owner.id,
        review_notes: `Approved by ${owner.full_name}.`,
        reviewed_at: nowISO(),
      })
    }
    const posted = await createSalesReturn(input, owner, targetDb)
    await writeAudit(
      {
        action: 'sale_return.approved',
        entityType: 'sales_return',
        entityId: posted.id,
        locationId: posted.location_id,
        actor: owner,
        oldValues: { requested_id: returnId, requested_by: salesReturn.requested_by },
        newValues: { return_number: posted.return_number, amount: posted.total_return_amount },
      },
      targetDb
    )
    return posted
  })
}

export async function rejectRequestedReturn(
  returnId: string,
  owner: StaffMember,
  notes: string,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (owner.role !== 'owner') throw new BusinessRuleError('Only the owner can reject returns.', 'PERMISSION')
  const salesReturn = await targetDb.sales_returns.get(returnId)
  if (!salesReturn) throw new BusinessRuleError('Return request not found.', 'NOT_FOUND')
  await targetDb.sales_returns.put({ ...salesReturn, status: 'rejected' })
  const approvals = await targetDb.approval_requests
    .filter((a) => a.reference_type === 'sales_return' && a.reference_id === returnId && a.status === 'pending')
    .toArray()
  for (const a of approvals) {
    await targetDb.approval_requests.put({
      ...a,
      status: 'rejected',
      reviewed_by: owner.id,
      review_notes: notes,
      reviewed_at: nowISO(),
    })
  }
  await writeAudit(
    {
      action: 'sale_return.rejected',
      entityType: 'sales_return',
      entityId: returnId,
      locationId: salesReturn.location_id,
      actor: owner,
      newValues: { notes },
    },
    targetDb
  )
}

/** Customer outstanding derived from posted bills, receipts, and returns. */
export async function customerOutstanding(customerId: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const sales = await targetDb.sales.where('customer_id').equals(customerId).toArray()
  let outstanding = 0
  for (const s of sales) {
    if (s.status === 'posted') outstanding = money(outstanding + s.balance_due)
  }
  return outstanding
}

export async function customerAdvanceBalance(customerId: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const payments = await targetDb.payments.where('customer_id').equals(customerId).toArray()
  let advance = 0
  for (const p of payments) {
    if (p.party_type === 'customer' && !p.is_reversal) advance = money(advance + p.unallocated_amount)
  }
  return advance
}

export async function nextReturnNumber(settings: { invoice_prefix: string }, targetDb: SraCarpetsDatabase) {
  return nextDocumentNumber('RET', settings.invoice_prefix, targetDb)
}
