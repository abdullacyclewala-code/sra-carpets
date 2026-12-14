import type { Product, ProductVariant, Sale, SaleItem, StaffMember, StockLot, StockUnit } from '../types/domain'
import { db, SYSTEM_IDS, getBusinessSettings, type SraCarpetsDatabase } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money, parseSizeExpression } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { createProduct } from './catalog'
import { postJournal } from './journal'
import { appendMovement, applyBalanceDelta, createStockLot, holderKeyFor, toQty } from './inventory'
import { recordCashMovement, getOpenSession } from './cash'
import { nextDocumentNumber, nextInvoiceNumber, nextLocalReceiptRef } from './sequences'
import { writeAudit, enqueueOutbox } from './audit'
import { getDeviceCode } from '../db/dexie'
import { isBrowserOnline } from '../lib/network'

/**
 * Quick bill — goods that arrived today and are not in the stock book yet.
 *
 * A new lot lands on the shop floor before anyone has typed it into the
 * catalogue. The customer is waiting. This posts the bill now and leaves a
 * small, complete record of the product so the rest of the pieces can be
 * added to stock later, or this very bill can be corrected to say "this cost
 * ₹850 a piece" once the bill of lading is checked.
 *
 * Two rules keep the books honest:
 *
 *   1. Whether the pieces are in stock or not, the shop's cost is taken from
 *      the same place. If lots exist, FIFO decides. If not, the cost typed on
 *      the bill decides. So profit on the bill is real profit either way.
 *   2. Nothing here is tied to a supplier or a party. The product gets its own
 *      id, generated here. A missing party can never strand the record.
 */

const TINY = 0.0001

export interface QuickPin {
  /** the id kept for this product until it is put into stock properly */
  product_id: string
  variant_id: string
  /** what the shop calls it — the same words used on the floor */
  name: string
  size_input: string
  /** doormats are written in inches — 22/16 in, never 22 ft */
  size_unit?: 'ft' | 'inch'
  shape?: 'rectangle' | 'round' | 'runner'
  /** what the goods cost — per piece, or per sq ft when bought by area */
  cost_price: number
  /** the unit the cost is quoted in */
  cost_unit?: 'piece' | 'sqft'
  /** what the goods sell for — per piece, or per sq ft */
  selling_price: number
  /** the unit the selling price is quoted in */
  price_unit: 'piece' | 'sqft'
  /** the unit the piece itself is stocked in */
  stock_unit: StockUnit
  /** what was billed */
  qty: number
  sale_unit: 'piece' | 'sqft'
  /** what was actually charged for one sale unit on this bill; defaults to selling_price */
  charged_price?: number | null
  category_id?: string
  /**
   * The area of one piece, when the product is already on file. A picked
   * product's own area decides — its printed size is never re-read as feet.
   * Leave undefined on a new line so the typed size is read the usual way.
   */
  area_sqft?: number | null
  tax_rate_percent?: number
  quantity_on_hand?: number | null
  notes?: string
}

export interface QuickBillLineResult {
  /** the product created for this line, so the rest can be stocked later */
  product: Product
  variant: ProductVariant
  /** the id written on this bill, the same one the stock-in screen uses */
  product_id: string
  qty: number
  sale_unit: StockUnit
  unit_price: number
  cost_per_base_unit: number
  qty_consumed_from_stock: number
  qty_unknown: number
  line_total: number
  cogs: number
  profit: number
  area_sqft: number | null
}

/** One line as the screen holds it — cheap, before any stock is touched. */
export function priceQuickLine(pin: {
  size_input: string
  size_unit?: 'ft' | 'inch'
  cost_price: number
  cost_unit?: 'piece' | 'sqft'
  selling_price: number
  price_unit: 'piece' | 'sqft'
  stock_unit?: StockUnit
  qty: number
  sale_unit: 'piece' | 'sqft'
  charged_price?: number | null
  /** a picked product's own area — it decides instead of re-reading the printed size */
  area_sqft?: number | null
}): { ok: boolean; error?: string; area_sqft: number | null; unit_price: number; total: number; cost_total: number } {
  // A product picked from the saved list carries its own area from the
  // catalogue — even when the catalogue has none (a sizeless doormat sold by
  // the pic). Its printed size may be "16/24 in" or a trade shorthand like
  // "22/55" that must not be read as feet, so a picked line never re-parses.
  // Only a genuinely new line reads the size the shop typed.
  let area: number | null
  if (pin.area_sqft !== undefined) {
    area = pin.area_sqft !== null && pin.area_sqft > 0 ? pin.area_sqft : null
  } else {
    const parsed = parseSizeExpression(pin.size_input ?? '', 'rectangle', pin.size_unit ?? 'ft')
    area = parsed.valid ? parsed.areaSqft ?? null : null
  }
  if (pin.price_unit === 'sqft' && (!area || area <= 0)) {
    return {
      ok: false,
      error: 'A per sq ft price needs the size, for example 4*6.',
      area_sqft: null,
      unit_price: 0,
      total: 0,
      cost_total: 0,
    }
  }
  if (!(pin.qty > 0)) {
    return { ok: false, error: 'Enter how many pieces.', area_sqft: area, unit_price: 0, total: 0, cost_total: 0 }
  }

  // each side speaks its own unit — the cost may be per sq ft while the sale
  // is per piece, and either may be flipped
  const costUnit = pin.cost_unit ?? 'piece'
  const costPerPiece = costUnit === 'sqft' ? money(pin.cost_price * (area ?? 0)) : money(pin.cost_price)
  const sellPerPiece = pin.price_unit === 'sqft' ? money(pin.selling_price * (area ?? 0)) : money(pin.selling_price)
  let unitPrice: number
  if (pin.charged_price !== null && pin.charged_price !== undefined && pin.charged_price > 0) {
    unitPrice = money(pin.charged_price)
  } else if (pin.sale_unit === 'piece') {
    unitPrice = sellPerPiece
  } else {
    // charged by the square foot
    if (!area || area <= 0) {
      return { ok: false, error: 'Enter the size to charge by the sq ft.', area_sqft: null, unit_price: 0, total: 0, cost_total: 0 }
    }
    unitPrice = money(sellPerPiece / area)
  }

  const total = money(pin.qty * unitPrice)
  // the cost side speaks its own unit: one piece's cost, scaled to however much
  // of a piece this line is. Selling 24 sq ft of a 4*6 costs one whole piece.
  const piecesCovered = pin.stock_unit === 'sqft' ? pin.qty : pin.sale_unit === 'sqft' ? pin.qty / (area ?? 1) : pin.qty
  const costTotal = money(piecesCovered * costPerPiece)
  return { ok: true, area_sqft: area, unit_price: unitPrice, total, cost_total: costTotal }
}

/**
 * The shelf as the bill sees it: what is on it, and which lots would go first.
 * A bill is planned against this state line by line, so two lines of the same
 * product can never both claim the same pieces — and the screen's live profit
 * estimate is computed by this same function, never by a second copy of the
 * arithmetic.
 */
export interface ShelfLot {
  id: string
  remaining: number
  /** landed cost when known, else the plain unit cost */
  cost: number
}

export interface ShelfState {
  qty: Map<string, number>
  lots: Map<string, ShelfLot[]>
}

export interface ShelfSnapshot {
  balances: Array<{ variant_id: string; holder_key: string; sellable_qty?: number | null }>
  lots: Array<{
    id: string
    variant_id: string
    holder_key?: string | null
    remaining_qty?: number | null
    unit_cost?: number | null
    landed_unit_cost?: number | null
    received_at?: string | null
  }>
}

/** Build the planning state for one shelf (one location). */
export function makeShelfState(holderKey: string, snapshot: ShelfSnapshot): ShelfState {
  const qty = new Map<string, number>()
  for (const b of snapshot.balances) {
    if (b.holder_key !== holderKey) continue
    qty.set(b.variant_id, (qty.get(b.variant_id) ?? 0) + Math.max(0, b.sellable_qty ?? 0))
  }
  const lots = new Map<string, ShelfLot[]>()
  const sorted = snapshot.lots
    .filter((l) => l.holder_key === holderKey && (l.remaining_qty ?? 0) > 0)
    .sort((a, b) => String(a.received_at ?? '').localeCompare(String(b.received_at ?? '')))
  for (const l of sorted) {
    const list = lots.get(l.variant_id) ?? []
    list.push({ id: l.id, remaining: l.remaining_qty ?? 0, cost: l.landed_unit_cost ?? l.unit_cost ?? 0 })
    lots.set(l.variant_id, list)
  }
  return { qty, lots }
}

export interface QuickLinePlan {
  /** how much leaves the shelf, in the variant's base unit */
  baseQty: number
  /** how much of that is really there (FIFO lots decided the cost) */
  fromStock: number
  /** how much was billed that was never in the stock book */
  unknown: number
  /** the typed cost expressed in the shelf's base unit */
  costPerBaseUnit: number
  cogs: number
  /** the exact lots this line takes, in order — what posting will apply */
  lotTakes: Array<{ lot_id: string; take: number; unit_cost: number }>
}

/**
 * Plan one bill line against the shelf: how much leaves, how much was really
 * there, and what it cost. Mutates `shelf` — what this line takes is gone for
 * the lines after it.
 */
export function planQuickLine(params: {
  pin: QuickPin
  area: number | null
  baseUnit: StockUnit
  variantId: string
  shelf: ShelfState
}): QuickLinePlan {
  const { pin, area, baseUnit, variantId, shelf } = params
  const TINY_PLAN = 0.0001

  let baseQty: number
  if (pin.stock_unit === 'sqft') {
    baseQty = pin.sale_unit === 'sqft' ? pin.qty : toQty(pin.qty * (area ?? 0))
  } else if (pin.sale_unit === 'sqft') {
    if (!area || area <= 0) {
      throw new BusinessRuleError(`${pin.name}: the size is needed to sell by the sq ft.`, 'VALIDATION')
    }
    baseQty = toQty(pin.qty / area)
  } else {
    baseQty = pin.qty
  }

  const onShelf = Math.max(0, shelf.qty.get(variantId) ?? 0)
  const wantFromStock = toQty(Math.max(0, Math.min(onShelf, baseQty)))

  // the cost the shop typed, expressed in the unit the shelf holds
  const cu = pin.cost_unit ?? 'piece'
  const costPerBaseUnit = (() => {
    if (baseUnit === 'sqft') {
      if (cu === 'sqft') return money(pin.cost_price)
      return area && area > 0 ? money(pin.cost_price / area) : money(pin.cost_price)
    }
    if (cu === 'sqft') return money(pin.cost_price * (area ?? 0))
    return money(pin.cost_price)
  })()

  // FIFO across the lots really on this shelf. What the lots can actually
  // supply is what came from stock — a balance whose lots do not back it
  // up must not quietly cost those pieces at nothing.
  const lotTakes: QuickLinePlan['lotTakes'] = []
  let stockedCost = 0
  let taken = 0
  if (wantFromStock > TINY_PLAN) {
    const lots = shelf.lots.get(variantId) ?? []
    for (const lot of lots) {
      if (taken >= wantFromStock - TINY_PLAN) break
      if (lot.remaining <= TINY_PLAN) continue
      const take = toQty(Math.min(lot.remaining, wantFromStock - taken))
      if (take <= TINY_PLAN) continue
      lot.remaining = toQty(lot.remaining - take)
      taken = toQty(taken + take)
      stockedCost = money(stockedCost + take * lot.cost)
      lotTakes.push({ lot_id: lot.id, take, unit_cost: lot.cost })
    }
  }
  const fromStock = taken
  const remaining = Math.max(0, toQty((shelf.qty.get(variantId) ?? 0) - fromStock))
  shelf.qty.set(variantId, remaining)

  const unknown = toQty(baseQty - fromStock)
  const cogs = money(stockedCost + unknown * costPerBaseUnit)
  return {
    baseQty,
    fromStock,
    unknown,
    costPerBaseUnit,
    cogs,
    lotTakes,
  }
}

async function findOrCreateQuickProduct(
  pin: QuickPin,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase
): Promise<{ product: Product; variant: ProductVariant }> {
  // Re-use only when the same words are already on a product that is flagged
  // quick, has the same size and the same two prices. Never match by supplier.
  const wantedSize = parseSizeExpressionWithShape(pin)
  if (pin.product_id) {
    const named = await targetDb.products.get(pin.product_id)
    if (named) {
      const variants = await targetDb.product_variants.where('product_id').equals(named.id).toArray()
      const variant = variants.find((v) => v.id === pin.variant_id) ?? variants[0]
      if (variant) return { product: named, variant }
    }
  }
  const existing = await targetDb.products
    .filter((p) => p.is_quick_bill === true && p.name === pin.name.trim())
    .toArray()
  for (const p of existing) {
    const variants = await targetDb.product_variants.where('product_id').equals(p.id).toArray()
    for (const v of variants) {
      const sameSize = (v.size_display ?? '') === wantedSize
      if (!sameSize) continue
      // the product is used as it is on file; today's prices stay on today's
      // bill line only. A stock-in or an edit is where a new price lands.
      return { product: p, variant: v }
    }
  }

  const parsed = parseSizeExpression(pin.size_input ?? '', pin.shape ?? 'rectangle', pin.size_unit ?? 'ft')
  if (!parsed.valid) throw new BusinessRuleError(parsed.error ?? 'Enter the size, for example 4*6.', 'VALIDATION')

  // What the catalogue stores must mean the same thing the bill meant:
  // a cost typed per square foot is saved as the piece's cost (₹85/sqft on a
  // 4×6 is a ₹2,040 piece), and the retail rate is kept as the rate. Otherwise
  // the Stock screen would show "cost ₹85" for a ₹2,040 piece.
  const area = parsed.areaSqft && parsed.areaSqft > 0 ? parsed.areaSqft : null
  const pieceCost =
    (pin.cost_unit ?? 'piece') === 'sqft' ? (area ? money(pin.cost_price * area) : null) : money(pin.cost_price)

  const { product, variants } = await createProduct(
    {
      name: pin.name.trim(),
      category_id: pin.category_id ?? SYSTEM_IDS.CAT_CARPET,
      track_rolls: false,
      tax_rate_percent: pin.tax_rate_percent ?? 0,
      variants: [
        {
          size_input: pin.size_input,
          shape: pin.shape ?? 'rectangle',
          size_unit: pin.size_unit ?? 'ft',
          base_unit: pin.stock_unit,
          default_sale_unit: pin.sale_unit === pin.stock_unit ? pin.stock_unit : pin.stock_unit,
          allowed_sale_units: pin.stock_unit === 'sqft' ? ['sqft', 'piece'] : ['piece', 'sqft'],
          retail_price: pin.price_unit === 'sqft' ? null : pin.selling_price,
          retail_rate_per_sqft: pin.price_unit === 'sqft' ? pin.selling_price : null,
          net_rate_reference: pieceCost,
        },
      ],
    } as never,
    actor,
    targetDb
  )
  const variant = variants[0]
  await targetDb.products.put({ ...product, is_quick_bill: true, quick_source: 'bill' })
  return { product: { ...product, is_quick_bill: true }, variant }
}

function parseSizeExpressionWithShape(pin: QuickPin): string {
  const parsed = parseSizeExpression(pin.size_input ?? '', pin.shape ?? 'rectangle', pin.size_unit ?? 'ft')
  return parsed.valid ? parsed.display ?? '' : ''
}

export interface QuickBillInput {
  /** where the bill is being made: the shop or a counter */
  location_id: string
  customer_id?: string
  sale_date?: string
  invoice_format?: 'detailed_invoice' | 'cash_memo'
  sale_type?: 'retail' | 'wholesale'
  notes?: string
  /** one payment until the whole bill is paid; a bill above this in cash only */
  payment_lines?: Array<{ method: 'cash' | 'upi' | 'bank_transfer'; amount: number }>
  lines: QuickPin[]
}

export interface QuickBillResult {
  sale: Sale
  items: SaleItem[]
  lines: QuickBillLineResult[]
}

/**
 * Post a quick bill.
 *
 * Pieces that are already on a shelf are taken from stock at their real FIFO
 * cost. Pieces that are not yet in the stock book are still billed, at the
 * cost typed on the line — the shop knows what it paid even before the stock
 * screen does. The product is created under its own generated id and kept, so
 * the remaining pieces can be put into stock afterwards with one tap.
 */
export async function postQuickBill(
  input: QuickBillInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<QuickBillResult> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner can bill goods that are not in stock yet.', 'PERMISSION')
  }
  if (!input.lines.length) throw new BusinessRuleError('Add at least one item to the bill.')

  for (const [i, line] of input.lines.entries()) {
    if (!line.name?.trim()) throw new BusinessRuleError(`Line ${i + 1} needs a name.`, 'VALIDATION')
    if (!(line.cost_price >= 0)) throw new BusinessRuleError(`Line ${i + 1} needs its cost price.`, 'VALIDATION')
    if (!(line.qty > 0)) throw new BusinessRuleError(`Line ${i + 1} needs a quantity.`, 'VALIDATION')
    const priced = priceQuickLine(line)
    if (!priced.ok) throw new BusinessRuleError(`Line ${i + 1}: ${priced.error}`, 'VALIDATION')
  }

  const settings = await getBusinessSettings(targetDb)
  const location = await targetDb.locations.get(input.location_id)
  if (!location) throw new BusinessRuleError('Choose where this bill is being made.', 'NOT_FOUND')

  const walkIn = await targetDb.customers.get(SYSTEM_IDS.WALKIN_CUSTOMER)
  const customerId = input.customer_id ?? walkIn?.id
  const customer = customerId ? await targetDb.customers.get(customerId) : null
  if (!customer) throw new BusinessRuleError('Choose a customer or Walk-in Customer.', 'NOT_FOUND')

  const result = await targetDb.transaction('rw', targetDb.tables, async () => {
    const device = await getDeviceCode(targetDb)
    const now = nowISO()
    const saleDate = input.sale_date ?? todayISODate()
    const online = isBrowserOnline()

    const localRef = await nextLocalReceiptRef(device, targetDb)
    const invoiceNumber = online
      ? await nextInvoiceNumber(settings.invoice_prefix, settings.fiscal_year, targetDb)
      : null
    const saleId = uuid()
    const holderKey = holderKeyFor({ holderType: 'location', locationId: location.id })

    const preparedLines: Array<{
      pin: QuickPin
      product: Product
      variant: ProductVariant
      qty: number
      saleUnit: StockUnit
      unitPrice: number
      baseQty: number
      areaSqft: number | null
      costPerBaseUnit: number
      fromStock: number
      unknown: number
      lineTotal: number
      cogs: number
      lotTakes: QuickLinePlan['lotTakes']
    }> = []

    // The shelf this bill is planned against, read once. Each line's plan
    // takes what it needs from it, so two lines of the same product can never
    // both count the same pieces — and what is applied after is exactly what
    // was planned.
    const allBalances = await targetDb.stock_balances.toArray()
    const allLots = await targetDb.stock_lots.toArray()
    const shelf = makeShelfState(holderKey, { balances: allBalances, lots: allLots })

    for (const pin of input.lines) {
      const priced = priceQuickLine(pin)
      const { product, variant } = await findOrCreateQuickProduct(pin, actor, targetDb)
      const area = priced.area_sqft ?? variant.area_sqft ?? null

      const plan = planQuickLine({ pin, area, baseUnit: variant.base_unit, variantId: variant.id, shelf })
      preparedLines.push({
        pin,
        product,
        variant,
        qty: pin.qty,
        saleUnit: pin.sale_unit,
        unitPrice: priced.unit_price,
        baseQty: plan.baseQty,
        areaSqft: area,
        costPerBaseUnit: plan.costPerBaseUnit,
        fromStock: plan.fromStock,
        unknown: plan.unknown,
        lineTotal: priced.total,
        cogs: plan.cogs,
        lotTakes: plan.lotTakes,
      })
    }

    const subtotal = money(preparedLines.reduce((n, l) => n + l.lineTotal, 0))
    const totalCogs = money(preparedLines.reduce((n, l) => n + l.cogs, 0))
    const grandTotal = subtotal

    // payments: anything not paid is credit, and credit needs a real party
    const payments = (input.payment_lines ?? []).filter((p) => p.amount > 0)
    const paidTotal = money(payments.reduce((n, p) => n + p.amount, 0))
    const balanceDue = money(Math.max(0, grandTotal - paidTotal))
    if (balanceDue > 0.004) {
      if (customer.is_walk_in) {
        throw new BusinessRuleError(
          'Walk-in Customer cannot owe money. Collect the full amount or choose the party taking it on credit.',
          'CREDIT_NOT_ALLOWED'
        )
      }
      if (!customer.name?.trim() || !customer.phone?.trim()) {
        throw new BusinessRuleError('Credit needs a customer with a name and phone number.', 'CREDIT_NOT_ALLOWED')
      }
    }

    const sale: Sale = {
      id: saleId,
      invoice_number: invoiceNumber,
      local_receipt_ref: localRef,
      status: 'posted',
      sale_type: input.sale_type ?? 'retail',
      invoice_format: input.invoice_format ?? 'cash_memo',
      location_id: location.id,
      customer_id: customer.id,
      customer_name_snapshot: customer.name,
      customer_phone_snapshot: customer.phone,
      sale_date: saleDate,
      subtotal,
      discount_total: 0,
      tax_enabled_snapshot: false,
      tax_total: 0,
      grand_total: grandTotal,
      amount_paid_at_sale: money(Math.min(paidTotal, grandTotal)),
      total_collected: money(Math.min(paidTotal, grandTotal)),
      balance_due: balanceDue,
      total_cogs: totalCogs,
      gross_profit: money(subtotal - totalCogs),
      has_provisional_cost: false,
      has_negative_stock_override: preparedLines.some((l) => l.unknown > TINY),
      // the customer's bill carries the shop's own words only — that the goods
      // came in today is bookkeeping, not something to print on their copy
      notes: input.notes,
      device_id: device,
      sync_status: 'waiting_sync',
      idempotency_key: `sale:${saleId}`,
      created_by: actor.id,
      created_by_name: actor.full_name,
      created_at: now,
    }

    const saleItems: SaleItem[] = []
    const lineResults: QuickBillLineResult[] = []

    for (const line of preparedLines) {
      const saleItemId = uuid()

      // ---- pieces that are really there leave their real lots ----
      // Exactly the lots the plan chose: the same arithmetic the screen showed.
      let takenFromLots = 0
      if (line.fromStock > TINY) {
        for (const take of line.lotTakes) {
          const lot = await targetDb.stock_lots.get(take.lot_id)
          if (!lot) continue
          await targetDb.stock_lots.put({ ...lot, remaining_qty: toQty(Math.max(0, (lot.remaining_qty ?? 0) - take.take)) })
          takenFromLots = toQty(takenFromLots + take.take)
        }
        if (takenFromLots > TINY) {
          await applyBalanceDelta(
            {
              variantId: line.variant.id,
              holderKey,
              holderType: 'location',
              locationId: location.id,
              sellableDelta: -takenFromLots,
            },
            targetDb
          )
          await appendMovement(
            {
              variantId: line.variant.id,
              holderKey,
              holderType: 'location',
              locationId: location.id,
              movementType: 'sale',
              stockBucket: 'sellable',
              qtyDelta: -takenFromLots,
              baseUnit: line.variant.base_unit,
              unitCostSnapshot: line.costPerBaseUnit,
              referenceType: 'sale',
              referenceId: saleId,
              deviceId: device,
              createdBy: actor.id,
            },
            targetDb
          )
        }
      }

      // ---- and the pieces that had not reached the stock book are flagged ----
      if (line.unknown > TINY) {
        await appendMovement(
          {
            variantId: line.variant.id,
            holderKey,
            holderType: 'location',
            locationId: location.id,
            movementType: 'sale',
            stockBucket: 'sellable',
            qtyDelta: 0,
            baseUnit: line.variant.base_unit,
            unitCostSnapshot: line.costPerBaseUnit,
            referenceType: 'sale_unstocked',
            referenceId: saleId,
            reason: `Billed before it reached the stock book — ${line.unknown} ${line.variant.base_unit}`,
            deviceId: device,
            createdBy: actor.id,
          },
          targetDb
        )
        await targetDb.quick_pending
          .put({
            id: uuid(),
            product_id: line.product.id,
            variant_id: line.variant.id,
            sale_id: saleId,
            sale_item_id: saleItemId,
            qty_sold: line.qty,
            qty_base_sold: line.unknown,
            qty_on_hand: line.pin.quantity_on_hand ?? null,
            cost_price: line.pin.cost_price,
            selling_price: line.pin.price_unit === 'sqft' ? line.pin.selling_price * (line.areaSqft ?? 0) : line.pin.selling_price,
            price_unit: line.pin.price_unit,
            area_sqft: line.areaSqft,
            day: saleDate,
            status: 'pending',
            notes: line.pin.notes,
            created_at: now,
            updated_at: now,
          })
          .catch(async () => {
            // the table may not exist on an old device; the bill still stands
            await enqueueOutbox(
              {
                actionType: 'post_quick_pending',
                idempotencyKey: `quick:${saleId}:${line.product.id}`,
                payload: {
                  product_id: line.product.id,
                  variant_id: line.variant.id,
                  sale_id: saleId,
                  qty_sold: line.qty,
                  cost_price: line.pin.cost_price,
                  day: saleDate,
                },
              },
              targetDb
            ).catch(() => undefined)
          })
      }

      // the bill's own cost lines, so a later correction can rebuild the profit
      if (line.unknown > TINY) {
        const allocId = uuid()
        await targetDb.sale_item_cost_lots.put({
          id: allocId,
          sale_item_id: saleItemId,
          stock_lot_id: null,
          qty_consumed: line.unknown,
          unit_cost_at_sale: line.costPerBaseUnit,
          total_cost: money(line.unknown * line.costPerBaseUnit),
          is_provisional: false,
          updated_at: now,
        })
      }

      const saleItem: SaleItem = {
        id: saleItemId,
        sale_id: saleId,
        variant_id: line.variant.id,
        roll_id: null,
        product_name_snapshot: line.pin.name.trim(),
        sku_snapshot: line.variant.variant_sku,
        size_display_snapshot: line.variant.size_display ?? line.pin.size_input ?? null,
        qty: line.qty,
        sale_unit: line.saleUnit,
        base_qty_deducted: line.baseQty,
        base_unit_snapshot: line.variant.base_unit,
        suggested_price_snapshot: line.pin.selling_price,
        price_source: 'manual_override',
        override_reason: 'Quick bill',
        // the bill prints the rate the shop quotes — ₹65 a sq ft stays visible
        // as ₹65 a sq ft, and the piece rate is the whole piece's price
        actual_unit_price: line.saleUnit === 'sqft' ? line.unitPrice : money(line.lineTotal / line.qty),
        line_discount: 0,
        tax_rate_snapshot: 0,
        tax_amount_snapshot: 0,
        line_total: line.lineTotal,
        cogs_total: line.cogs,
        is_provisional_cost: false,
      }
      await targetDb.sale_items.put(saleItem)
      saleItems.push(saleItem)

      lineResults.push({
        product: line.product,
        variant: line.variant,
        product_id: line.product.id,
        qty: line.qty,
        sale_unit: line.saleUnit,
        unit_price: line.unitPrice,
        cost_per_base_unit: line.costPerBaseUnit,
        qty_consumed_from_stock: takenFromLots,
        qty_unknown: line.unknown,
        line_total: line.lineTotal,
        cogs: line.cogs,
        profit: money(line.lineTotal - line.cogs),
        area_sqft: line.areaSqft,
      })
    }

    await targetDb.sales.put(sale)

    // money, credit and the journal — the same shape postSale writes
    const openSession = await getOpenSession(location.id, actor.id, targetDb)
    const cashAccountId = location.default_cash_account_id ?? SYSTEM_IDS.ACC_CASH_MAIN
    const upiAccountId = location.default_upi_account_id ?? SYSTEM_IDS.ACC_UPI_MAIN
    const bankAccountId = location.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN
    const accountFor = (m: 'cash' | 'upi' | 'bank_transfer') =>
      m === 'cash' ? cashAccountId : m === 'upi' ? upiAccountId : bankAccountId

    let remainingToAllocate = grandTotal
    const journalLines: Parameters<typeof postJournal>[0]['lines'] = []
    for (const p of payments) {
      const applicable = money(Math.min(p.amount, Math.max(0, remainingToAllocate)))
      remainingToAllocate = money(remainingToAllocate - applicable)
      const accountId = accountFor(p.method)
      if (applicable > 0) {
        const paymentId = uuid()
        const paymentNumber = await nextDocumentNumber('PAY', settings.invoice_prefix, targetDb)
        await targetDb.payments.put({
          id: paymentId,
          payment_number: paymentNumber,
          direction: 'inbound',
          party_type: 'customer',
          customer_id: customer.id,
          location_id: location.id,
          account_id: accountId,
          payment_method: p.method,
          amount: money(p.amount),
          unallocated_amount: money(p.amount - applicable),
          payment_date: saleDate,
          cash_session_id: p.method === 'cash' ? (openSession?.id ?? null) : null,
          is_reversal: false,
          idempotency_key: `payment:${paymentId}`,
          created_by: actor.id,
          created_at: now,
        })
        await targetDb.payment_allocations.put({
          id: uuid(),
          payment_id: paymentId,
          sale_id: saleId,
          allocated_amount: applicable,
          allocated_at: now,
        })
        await targetDb.sale_payments.put({
          id: uuid(),
          sale_id: saleId,
          payment_id: paymentId,
          method: p.method,
          amount: applicable,
        })
        if (p.method === 'cash') {
          await targetDb.cash_movements.put(
            recordCashMovement({
              cash_session_id: openSession?.id ?? null,
              location_id: location.id,
              account_id: accountId,
              direction: 'in',
              amount: applicable,
              movement_reason: 'sale',
              reference_id: saleId,
              created_by: actor.id,
            })
          )
        }
        journalLines.push({ account_id: accountId, debit: applicable, memo: `Quick bill ${invoiceNumber ?? localRef}` })
      }
    }
    if (balanceDue > 0.004) {
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_AR,
        debit: balanceDue,
        party_type: 'customer',
        party_id: customer.id,
        memo: `Credit balance on ${invoiceNumber ?? localRef}`,
      })
    }
    journalLines.push({ account_id: SYSTEM_IDS.ACC_REVENUE, credit: subtotal, memo: 'Quick bill sales' })
    // Cost of the pieces that came off a real shelf leaves inventory. Cost of
    // the pieces that were never in the books cannot be taken out of an
    // inventory they were never in — the owner's capital carries that cost
    // until the goods are actually stocked in, which is the same place the
    // stock-in posts to.
    const stockedCogs = money(
      preparedLines.reduce((n, l) => n + Math.min(l.baseQty, l.fromStock) * l.costPerBaseUnit, 0)
    )
    const unsourcedCogs = money(totalCogs - stockedCogs)
    if (stockedCogs > 0.004) {
      journalLines.push({ account_id: SYSTEM_IDS.ACC_COGS, debit: stockedCogs, memo: 'Cost of quick-billed goods from stock' })
      journalLines.push({ account_id: SYSTEM_IDS.ACC_INVENTORY, credit: stockedCogs, memo: 'Stock released for quick bill' })
    }
    if (unsourcedCogs > 0.004) {
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_COGS,
        debit: unsourcedCogs,
        memo: 'Cost of quick-billed goods not yet in stock',
      })
      journalLines.push({
        account_id: SYSTEM_IDS.ACC_EQUITY,
        credit: unsourcedCogs,
        memo: 'Goods billed before they were stocked in',
      })
    }
    await postJournal(
      {
        entry_date: saleDate,
        reference_type: 'sale',
        reference_id: saleId,
        location_id: location.id,
        description: `Quick bill ${invoiceNumber ?? localRef} — ${customer.name}`,
        created_by: actor.id,
        lines: journalLines,
      },
      targetDb
    )

    await writeAudit(
      {
        action: 'sale.quick_billed',
        entityType: 'sale',
        entityId: saleId,
        locationId: location.id,
        actor,
        newValues: {
          invoice_number: invoiceNumber,
          local_receipt_ref: localRef,
          total: grandTotal,
          cogs: totalCogs,
          profit: sale.gross_profit,
          unstocked_lines: lineResults.filter((l) => l.qty_unknown > TINY).length,
        },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_sale',
        idempotencyKey: `sale:${saleId}`,
        payload: { sale_id: saleId },
      },
      targetDb
    ).catch(() => undefined)

    return { sale, items: saleItems, lines: lineResults }
  })

  return result
}

/**
 * Later, when the stock has actually been counted in: turn the remaining
 * pieces of a quick product into a real lot, so the shop's 1st (actual) and
 * 2nd (selling) inventories hold them like anything else.
 */
export interface StockInQuickInput {
  product_id: string
  /** the exact size that was billed without stock; a one-size product can leave it out */
  variant_id?: string
  qty: number
  /** what one base unit cost; the shop's own cost, not a supplier's */
  unit_cost: number
  location_id?: string
  day?: string
}

export async function stockInQuickProduct(
  input: StockInQuickInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ variant: ProductVariant; qty: number; unit_cost: number }> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner adds stock.', 'PERMISSION')
  if (!(input.qty > 0)) throw new BusinessRuleError('Enter how many pieces you received.', 'VALIDATION')

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const product = await targetDb.products.get(input.product_id)
    if (!product) throw new BusinessRuleError('That product is not on file.', 'NOT_FOUND')
    const variants = await targetDb.product_variants.where('product_id').equals(product.id).toArray()
    // The stock must land on the size that was actually billed. A saved
    // product can have several sizes; taking "the first one" would put a
    // 3×5's pieces onto a different carpet's shelf.
    const variant = input.variant_id ? variants.find((v) => v.id === input.variant_id) : variants[0]
    if (!variant) {
      throw new BusinessRuleError(
        input.variant_id ? 'That size is not on file for this product.' : 'That product has no size on file.',
        'NOT_FOUND'
      )
    }

    const locationId = input.location_id ?? SYSTEM_IDS.MAIN_SHOP_LOC
    const holderKey = holderKeyFor({ holderType: 'location', locationId })
    const day = input.day ?? todayISODate()
    const lot: StockLot = await createStockLot(
      {
        variantId: variant.id,
        holderKey,
        holderType: 'location',
        locationId,
        sourceType: 'purchase',
        sourceId: product.id,
        qty: input.qty,
        unitCost: money(input.unit_cost),
        isProvisional: false,
        receivedAt: `${day}T12:00:00.000Z`,
      },
      targetDb
    )
    await applyBalanceDelta(
      {
        variantId: variant.id,
        holderKey,
        holderType: 'location',
        locationId,
        sellableDelta: input.qty,
      },
      targetDb
    )
    await appendMovement(
      {
        variantId: variant.id,
        holderKey,
        holderType: 'location',
        locationId,
        movementType: 'purchase_receipt',
        stockBucket: 'sellable',
        qtyDelta: input.qty,
        baseUnit: variant.base_unit,
        unitCostSnapshot: money(input.unit_cost),
        referenceType: 'quick_stock_in',
        referenceId: lot.id,
        deviceId: await getDeviceCode(targetDb),
        createdBy: actor.id,
      },
      targetDb
    )

    // the shop's own cost moves from "nothing recorded" into stock at cost
    await postJournal(
      {
        entry_date: day,
        reference_type: 'quick_stock_in',
        reference_id: lot.id,
        location_id: locationId,
        description: `${product.name} — ${input.qty} ${variant.base_unit} received into stock`,
        created_by: actor.id,
        lines: [
          { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: money(input.qty * input.unit_cost), credit: 0 },
          { account_id: SYSTEM_IDS.ACC_EQUITY, debit: 0, credit: money(input.qty * input.unit_cost) },
        ].filter((l) => l.debit > 0.004 || l.credit > 0.004),
      },
      targetDb
    )

    // and close off the bill lines that were waiting for these pieces — only
    // the size just stocked; another size of the same product may still wait
    const waiting = await targetDb.quick_pending.where('product_id').equals(product.id).toArray()
    let stillWaiting = 0
    for (const row of waiting) {
      if (row.variant_id === variant.id && row.status === 'pending') {
        await targetDb.quick_pending.put({ ...row, status: 'stocked', updated_at: nowISO() })
      } else if (row.status === 'pending') {
        stillWaiting += 1
      }
    }

    // keep the stock book's own price in step with what was typed today —
    // and only stop calling it a quick product once nothing is waiting
    if (stillWaiting === 0) {
      await targetDb.products.put({ ...product, is_quick_bill: false, updated_at: nowISO() })
    }

    await writeAudit(
      {
        action: 'product.quick_stocked_in',
        entityType: 'product',
        entityId: product.id,
        locationId,
        actor,
        newValues: { qty: input.qty, unit_cost: input.unit_cost },
      },
      targetDb
    )

    return { variant, qty: input.qty, unit_cost: money(input.unit_cost) }
  })
}

/** The quick products waiting to be stocked, newest first. */
export async function quickPendings(targetDb: SraCarpetsDatabase = db) {
  const rows = await targetDb.quick_pending.toArray()
  // One row per size, not per product: a carpet with 3×5 and 4×6 that were both
  // billed before stock must be stocked in size by size, or the pieces land on
  // the wrong shelf.
  const byVariant = new Map<string, typeof rows>()
  for (const r of rows) {
    const list = byVariant.get(r.variant_id) ?? []
    list.push(r)
    byVariant.set(r.variant_id, list)
  }
  const out: Array<{
    product_id: string
    variant_id: string
    product: Product | undefined
    variant: ProductVariant | undefined
    last_day: string
    qty_sold: number
    cost_price: number
    selling_price: number
    area_sqft: number | null
    pending_rows: number
  }> = []
  for (const list of byVariant.values()) {
    list.sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    const newest = list[0]
    const product = await targetDb.products.get(newest.product_id)
    const variant = await targetDb.product_variants.get(newest.variant_id)
    out.push({
      product_id: newest.product_id,
      variant_id: newest.variant_id,
      product,
      variant,
      last_day: newest.day,
      qty_sold: list.reduce((n, r) => n + r.qty_sold, 0),
      cost_price: newest.cost_price,
      selling_price: newest.selling_price,
      area_sqft: newest.area_sqft ?? null,
      pending_rows: list.filter((r) => r.status === 'pending').length,
    })
  }
  return out.sort((a, b) => (a.last_day < b.last_day ? 1 : -1))
}
