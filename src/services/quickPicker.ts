import type {
  Category,
  Product,
  ProductPriceHistory,
  ProductVariant,
  StockBalance,
  StockLot,
  StockUnit,
} from '../types/domain'
import { money, parseSizeExpression } from '../lib/sizeAndUnits'
import {
  makeShelfState,
  planQuickLine,
  priceQuickLine,
  type QuickPin,
  type ShelfSnapshot,
} from './quickBill'

/**
 * The price-list picker behind the quick bill.
 *
 * The shop keeps every pic in its catalogue with both prices — what it sells
 * for and what it cost — grouped by category. A bill is then made by picking
 * from that list, as many pieces as the customer wants, with or without stock
 * on the shelf. A product that is not on the list yet can be added on the bill
 * itself (name, category, selling and cost) and is saved for the next time.
 *
 * Everything here is plain functions over rows read from the local database,
 * so the screen stays a thin shell and every step can be tested. The profit
 * estimate on the screen and the posted bill use the SAME planning functions
 * from quickBill.ts — the number shown is the number that gets posted.
 */

export interface PriceRow {
  productId: string
  variantId: string
  categoryId: string
  categoryName: string
  categorySort: number
  name: string
  size: string
  sku: string
  baseUnit: StockUnit
  /** what one piece sells for (the catalogue's selling price) */
  sell: number
  /** the saved ₹/sqft rate, when this carpet is quoted by area */
  ratePerSqft: number | null
  /** what one piece cost — the shelf's own lots first, else the saved cost */
  cost: number
  areaSqft: number | null
  /** pieces on the shelf being billed — shown for information only, never a limit */
  stock: number
  /** created by an earlier quick bill — the engine recognises it by name + size */
  isQuickBill: boolean
}

export interface PriceRowInput {
  products: Product[]
  variants: ProductVariant[]
  prices: ProductPriceHistory[]
  lots: StockLot[]
  categories: Category[]
  balances?: StockBalance[]
  /** the shelf the bill will draw from — `loc:<location id>` */
  holderKey?: string | null
}

/** Latest dated value of one price type per variant. */
function latestPrice(prices: ProductPriceHistory[], type: 'retail' | 'net_rate'): Map<string, number> {
  const out = new Map<string, { price: number; from: string }>()
  for (const p of prices) {
    if (p.price_type !== type) continue
    if (p.new_price === null || p.new_price === undefined) continue
    const cur = out.get(p.variant_id)
    const from = String(p.effective_from ?? '')
    if (!cur || from > cur.from) out.set(p.variant_id, { price: p.new_price, from })
  }
  const plain = new Map<string, number>()
  for (const [id, v] of out) plain.set(id, v.price)
  return plain
}

/** The whole price list, in category order then name. */
export function buildPriceRows(input: PriceRowInput): PriceRow[] {
  const { products, variants, prices, lots, categories } = input
  const holderKey = input.holderKey ?? null

  const retail = latestPrice(prices, 'retail')
  const netRate = latestPrice(prices, 'net_rate')

  // what the pieces still on the shelf actually cost (the same rule as Stock)
  const lotCost = new Map<string, { value: number; qty: number }>()
  for (const lot of lots) {
    if (holderKey && lot.holder_key !== holderKey) continue
    const left = lot.remaining_qty ?? 0
    if (left <= 0) continue
    const unit = lot.landed_unit_cost ?? lot.unit_cost ?? 0
    const cur = lotCost.get(lot.variant_id) ?? { value: 0, qty: 0 }
    cur.value += left * unit
    cur.qty += left
    lotCost.set(lot.variant_id, cur)
  }

  const stockMap = new Map<string, number>()
  for (const b of input.balances ?? []) {
    if (holderKey && b.holder_key !== holderKey) continue
    stockMap.set(b.variant_id, (stockMap.get(b.variant_id) ?? 0) + (b.sellable_qty ?? 0))
  }

  const productMap = new Map(products.map((p) => [p.id, p]))
  const categoryMap = new Map(categories.map((c) => [c.id, c]))

  const rows: PriceRow[] = []
  for (const v of variants) {
    if (!v.is_active) continue
    const product = productMap.get(v.product_id)
    if (!product || !product.is_active) continue
    const category = categoryMap.get(product.category_id)

    const lotsHere = lotCost.get(v.id)
    const cost =
      lotsHere && lotsHere.qty > 0
        ? lotsHere.value / lotsHere.qty
        : v.net_rate_reference
          ? v.net_rate_reference
          : netRate.get(v.id) ?? 0

    rows.push({
      productId: product.id,
      variantId: v.id,
      categoryId: product.category_id,
      categoryName: category?.name ?? 'Other',
      categorySort: category?.sort_order ?? 999,
      name: product.name,
      size: v.size_display ?? '',
      sku: v.variant_sku,
      baseUnit: v.base_unit,
      sell: retail.get(v.id) ?? v.retail_price ?? 0,
      ratePerSqft: v.retail_rate_per_sqft ?? null,
      cost: money(cost),
      areaSqft: v.area_sqft ?? null,
      stock: stockMap.get(v.id) ?? 0,
      isQuickBill: product.is_quick_bill === true,
    })
  }

  rows.sort(
    (a, b) =>
      a.categorySort - b.categorySort ||
      a.categoryName.localeCompare(b.categoryName) ||
      a.name.localeCompare(b.name) ||
      a.size.localeCompare(b.size)
  )
  return rows
}

/** Narrow the list by category chip and search words (all words must match). */
export function filterPriceRows(rows: PriceRow[], filter: { categoryId?: string; search?: string }): PriceRow[] {
  const cat = filter.categoryId && filter.categoryId !== 'all' ? filter.categoryId : null
  const tokens = (filter.search ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  return rows.filter((r) => {
    if (cat && r.categoryId !== cat) return false
    if (!tokens.length) return true
    const hay = `${r.name} ${r.size} ${r.sku}`.toLowerCase()
    return tokens.every((t) => hay.includes(t))
  })
}

/** One line of the bill while it is being made. */
export interface BillDraftLine {
  key: string
  /** a product picked from the saved list, or a new one typed on this bill */
  kind: 'saved' | 'new'
  productId: string
  variantId: string
  name: string
  size: string
  sizeUnit: 'ft' | 'inch'
  qty: string
  cost: string
  costUnit: 'piece' | 'sqft'
  sell: string
  sellUnit: 'piece' | 'sqft'
  categoryId: string
  /** the catalogue's own facts — saved lines only */
  areaSqft?: number | null
  stockUnit?: StockUnit
  ratePerSqft?: number | null
}

let keyCounter = 0
function newKey(): string {
  keyCounter += 1
  return `${Date.now().toString(36)}${keyCounter.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** A number the way the fields show it: 1320, 1125.5 — never 1125.0000000001. */
export function plainNum(v: number): string {
  return String(Math.round(v * 100) / 100)
}

export function draftNum(s: string): number {
  return Number(String(s).replace(/[^\d.]/g, '')) || 0
}

/** A line made by tapping a saved product: both prices already filled in. */
export function draftFromRow(row: PriceRow, key?: string): BillDraftLine {
  return {
    key: key ?? newKey(),
    kind: 'saved',
    productId: row.productId,
    variantId: row.variantId,
    name: row.name,
    size: row.size,
    // a saved line's area comes from the catalogue; the printed size is never re-read
    sizeUnit: 'ft',
    qty: '1',
    cost: row.cost > 0 ? plainNum(row.cost) : '',
    costUnit: 'piece',
    sell: row.sell > 0 ? plainNum(row.sell) : '',
    sellUnit: 'piece',
    categoryId: row.categoryId,
    areaSqft: row.areaSqft,
    stockUnit: row.baseUnit,
    ratePerSqft: row.ratePerSqft,
  }
}

/** A blank line for a product that is not saved yet. */
export function blankNewLine(categoryId: string, sizeUnit: 'ft' | 'inch' = 'ft'): BillDraftLine {
  return {
    key: newKey(),
    kind: 'new',
    productId: '',
    variantId: '',
    name: '',
    size: '',
    sizeUnit,
    qty: '1',
    cost: '',
    costUnit: 'piece',
    sell: '',
    sellUnit: 'piece',
    categoryId,
  }
}

/**
 * Flip a line between ₹ per pic and ₹ per sq ft.
 *
 * A picked product knows its area, so the number follows the unit: ₹1,320 a
 * pic on a 3×5 is the same money as ₹88 a sq ft, and its ₹1,125 cost is ₹75 a
 * sq ft. A new line keeps the numbers as typed — the shop is writing them
 * fresh, and guessing would overwrite what is being entered.
 */
export function convertUnit(line: BillDraftLine, side: 'sell' | 'cost', unit: 'piece' | 'sqft'): BillDraftLine {
  const current = side === 'sell' ? line.sellUnit : line.costUnit
  if (current === unit) return line
  if (line.kind !== 'saved') {
    return side === 'sell' ? { ...line, sellUnit: unit } : { ...line, costUnit: unit }
  }
  const area = line.areaSqft && line.areaSqft > 0 ? line.areaSqft : null
  const value = draftNum(line[side])
  if (!area || !(value > 0)) {
    return side === 'sell' ? { ...line, sellUnit: unit } : { ...line, costUnit: unit }
  }
  const converted = unit === 'sqft' ? money(value / area) : money(value * area)
  const text = converted > 0 ? plainNum(converted) : line[side]
  return side === 'sell' ? { ...line, sellUnit: unit, sell: text } : { ...line, costUnit: unit, cost: text }
}

/** The line as the bill engine takes it. */
export function draftToPin(line: BillDraftLine): QuickPin {
  const saved = line.kind === 'saved'
  return {
    product_id: saved ? line.productId : '',
    variant_id: saved ? line.variantId : '',
    name: line.name.trim(),
    size_input: line.size.trim(),
    size_unit: line.sizeUnit,
    cost_price: draftNum(line.cost),
    cost_unit: line.costUnit,
    selling_price: draftNum(line.sell),
    price_unit: line.sellUnit,
    stock_unit: saved ? (line.stockUnit ?? 'piece') : 'piece',
    qty: draftNum(line.qty),
    sale_unit: 'piece',
    category_id: line.categoryId || undefined,
    // a saved product's area is the catalogue's own — it decides, not a re-read of the printed size
    area_sqft: saved ? (line.areaSqft ?? null) : undefined,
    quantity_on_hand: null,
  }
}

/** Why this line cannot be billed yet, or null when it is ready. */
export function draftProblem(line: BillDraftLine, priced: { ok: boolean; error?: string }): string | null {
  if (!line.name.trim()) return 'Give this product a name.'
  if (!(draftNum(line.qty) > 0)) return 'Enter how many pieces.'
  if (!priced.ok) return priced.error ?? 'Check the size and the prices.'
  if (!(draftNum(line.sell) > 0)) return 'Enter the selling price.'
  // A NEW product carries both prices into the catalogue — cost included.
  // A saved product already has its cost on file; if that was never recorded
  // the bill still goes through (at ₹0 cost, exactly as the old screen did).
  if (line.kind === 'new' && line.cost.trim() === '') {
    return 'Enter the cost price too — both prices are saved for next time.'
  }
  return null
}

/**
 * A SKU prefix for a category the shop invents on the spot.
 *
 * Categories need 2–4 letters and a prefix nobody else uses. The name gives
 * the letters; when those are taken the next free one is chosen, so the shop
 * never has to think about codes.
 */
export function deriveCategoryPrefix(name: string, taken: string[]): string | null {
  const letters = name.toUpperCase().replace(/[^A-Z]/g, '')
  if (letters.length < 2) return null
  const used = new Set(taken.map((t) => t.toUpperCase()))
  const candidates: string[] = [letters.slice(0, 3), letters.slice(0, 4), letters.slice(0, 2)]
  for (let i = 0; i < letters.length - 1 && candidates.length < 40; i++) {
    candidates.push(letters.slice(i, i + 3))
  }
  for (const c of candidates) {
    if (c.length >= 2 && c.length <= 4 && !used.has(c)) return c
  }
  // every obvious pick is taken — walk the alphabet on the first two letters
  for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const c = `${letters.slice(0, 1)}${a}${b}`
      if (!used.has(c)) return c
    }
  }
  return null
}

/** The size as the catalogue prints it, for matching a typed line to a saved product. */
export function sizeDisplayFor(text: string, unit: 'ft' | 'inch'): string {
  const t = text.trim()
  if (!t) return ''
  const parsed = parseSizeExpression(t, 'rectangle', unit)
  return parsed.valid ? parsed.display ?? '' : ''
}

function areaFor(text: string, unit: 'ft' | 'inch'): number | null {
  const t = text.trim()
  if (!t) return null
  const parsed = parseSizeExpression(t, 'rectangle', unit)
  return parsed.valid && parsed.areaSqft ? parsed.areaSqft : null
}

/**
 * Is the product being typed as "new" already on the saved list?
 * Used only to offer one tap onto the saved product — never to merge in secret.
 */
export function findSavedMatch(
  rows: PriceRow[],
  draft: { name: string; size: string; sizeUnit: 'ft' | 'inch' }
): PriceRow | null {
  const name = draft.name.trim().toLowerCase()
  if (!name) return null
  const wantedArea = areaFor(draft.size, draft.sizeUnit)
  const wantedDisplay = sizeDisplayFor(draft.size, draft.sizeUnit)
  const wantedBlank = draft.size.trim() === ''
  const wantedRaw = draft.size.trim().toLowerCase()
  for (const r of rows) {
    if (r.name.trim().toLowerCase() !== name) continue
    if (wantedBlank && r.size.trim() === '') return r
    if (wantedArea !== null && r.areaSqft !== null && r.areaSqft !== undefined && Math.abs(wantedArea - r.areaSqft) < 0.01) {
      return r
    }
    if (wantedDisplay && r.size === wantedDisplay) return r
    if (wantedArea === null && r.size.trim().toLowerCase() === wantedRaw) return r
  }
  return null
}

/** Where the engine will put this line: an existing variant, or a brand-new one. */
export function resolveEstimateTarget(
  line: BillDraftLine,
  rows: PriceRow[]
): { variantId: string; baseUnit: StockUnit; areaSqft: number | null } {
  if (line.kind === 'saved') {
    return {
      variantId: line.variantId,
      baseUnit: line.stockUnit ?? 'piece',
      areaSqft: line.areaSqft ?? null,
    }
  }
  // the engine reuses a product an earlier quick bill made with the same
  // words and the same size — mirror that here so the estimate is honest
  const wantedDisplay = sizeDisplayFor(line.size, line.sizeUnit)
  const match = rows.find(
    (r) => r.isQuickBill && r.name === line.name.trim() && r.size === wantedDisplay
  )
  if (match) return { variantId: match.variantId, baseUnit: match.baseUnit, areaSqft: match.areaSqft }
  return { variantId: '', baseUnit: 'piece', areaSqft: null }
}

export interface LineEstimate {
  ok: boolean
  error?: string
  total: number
  cost: number
  profit: number
  areaSqft: number | null
  /** pieces that will come off the shelf */
  fromStock: number
  /** pieces billed that were not in the stock book */
  unknown: number
}

export interface BillEstimate {
  total: number
  cost: number
  profit: number
  perLine: Record<string, LineEstimate>
}

/**
 * What the bill will post, to the rupee: the same `priceQuickLine` and the same
 * `planQuickLine` the engine runs, against the same shelf, line by line in order.
 */
export function estimateBill(
  lines: BillDraftLine[],
  ctx: { rows: PriceRow[]; holderKey: string; snapshot: ShelfSnapshot }
): BillEstimate {
  const shelf = makeShelfState(ctx.holderKey, ctx.snapshot)
  const perLine: Record<string, LineEstimate> = {}
  let total = 0
  let cost = 0

  for (const line of lines) {
    const pin = draftToPin(line)
    const priced = priceQuickLine(pin)
    const problem = draftProblem(line, priced)
    const target = resolveEstimateTarget(line, ctx.rows)
    const area = priced.area_sqft ?? (line.kind === 'saved' ? null : target.areaSqft) ?? null

    if (!priced.ok || draftNum(line.qty) <= 0) {
      perLine[line.key] = {
        ok: false,
        error: problem ?? priced.error,
        total: 0,
        cost: 0,
        profit: 0,
        areaSqft: area,
        fromStock: 0,
        unknown: 0,
      }
      continue
    }
    try {
      const plan = planQuickLine({
        pin,
        area,
        baseUnit: target.baseUnit,
        variantId: target.variantId,
        shelf,
      })
      total += priced.total
      cost += plan.cogs
      perLine[line.key] = {
        ok: problem === null,
        error: problem ?? undefined,
        total: priced.total,
        cost: plan.cogs,
        profit: money(priced.total - plan.cogs),
        areaSqft: area,
        fromStock: plan.fromStock,
        unknown: plan.unknown,
      }
    } catch (e) {
      perLine[line.key] = {
        ok: false,
        error: e instanceof Error ? e.message : 'Check this line.',
        total: 0,
        cost: 0,
        profit: 0,
        areaSqft: area,
        fromStock: 0,
        unknown: 0,
      }
    }
  }

  total = money(total)
  cost = money(cost)
  return { total, cost, profit: money(total - cost), perLine }
}
