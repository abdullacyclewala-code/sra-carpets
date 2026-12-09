import type { Location, StaffMember } from '../types/domain'
import { db, SYSTEM_IDS, type SraCarpetsDatabase } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit, enqueueOutbox } from './audit'
import { postJournal } from './journal'
import { applyBalanceDelta, appendMovement, consumeFifo, toQty } from './inventory'
import { getDeviceCode } from '../db/dexie'

/**
 * The counter, simplified.
 *
 * One number goes in each day: the money the counter handed over. The cut the
 * shop keeps is that figure times the percentage picked for the day. Everything
 * else follows by arithmetic, at both prices the shop keeps:
 *
 *   payment received          ₹1,000
 *   profit % for the day            15%
 *   the shop's profit           ₹150   (1000 x 15%)
 *   actual cost of the goods    ₹850   (1000 - 150)
 *
 *   selling inventory  -₹1,000   what the counter's shelf is worth today
 *   actual inventory     -₹850   what those goods truly cost the shop
 *
 * There is no employee side. No per-item settlement, no cart. The counter is
 * just another till of the main shop that settles once a day.
 */

const TINY = 0.0001

/** No percentage entered for a day falls back to this, the shop's long-standing default. */
export const DEFAULT_COUNTER_PROFIT_PCT = 0.15

export interface CounterStockLine {
  variant_id: string
  name: string
  size: string
  qty: number
  /** what the counter's shelf charges for these pieces (selling price) */
  sell_value: number
  /** what they truly cost the shop (actual price) */
  cost_value: number
}

export interface CounterStock {
  /** value at the selling price — "selling inventory" */
  selling: number
  /** value at what the shop paid — "actual inventory" */
  actual: number
  lines: CounterStockLine[]
}

/**
 * What the counter is holding, valued both ways.
 *  - selling: the shelf's own landed cost, i.e. what the counter paid for it
 *  - actual: the shop's true purchase cost of the same pieces
 */
export async function counterStock(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterStock> {
  const holderKey = `loc:${locationId}`
  const lots = await targetDb.stock_lots.where('holder_key').equals(holderKey).toArray()
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const products = new Map((await targetDb.products.toArray()).map((p) => [p.id, p]))
  const lines = new Map<string, CounterStockLine>()

  // The counter's shelf is carried at its SELLING value — what the counter will
  // eventually hand over. The shop's ACTUAL value of the same goods is that
  // figure minus the counter's percentage, exactly as the shop works it:
  //   selling ₹1,000  →  actual ₹850 at 15%
  const pct = await counterProfitPercent(locationId, targetDb)

  for (const lot of lots) {
    if (lot.remaining_qty <= TINY) continue
    const v = variants.get(lot.variant_id)
    const p = v ? products.get(v.product_id) : undefined
    const sellUnit = lot.landed_unit_cost ?? lot.unit_cost ?? 0
    const prev = lines.get(lot.variant_id)
    lines.set(lot.variant_id, {
      variant_id: lot.variant_id,
      name: p?.name ?? 'Product',
      size: v?.size_display ?? '',
      qty: toQty((prev?.qty ?? 0) + lot.remaining_qty),
      sell_value: money((prev?.sell_value ?? 0) + sellUnit * lot.remaining_qty),
      cost_value: 0,
    })
  }

  for (const line of lines.values()) {
    line.cost_value = money(line.sell_value * (1 - pct))
  }

  const list = [...lines.values()].sort((a, b) =>
    a.name.localeCompare(b.name) || a.size.localeCompare(b.size)
  )
  const selling = money(list.reduce((n, l) => n + l.sell_value, 0))
  return {
    selling,
    actual: money(selling * (1 - pct)),
    lines: list,
  }
}

/**
 * The percentage this counter keeps. A day may pick its own figure; the shelf
 * is valued at the counter's standing one, which defaults to the shop's 15%.
 */
export async function counterProfitPercent(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<number> {
  const row = await targetDb.app_meta.get(`counter_pct:${locationId}`)
  const stored = Number((row?.value as { pct?: number } | undefined)?.pct ?? NaN)
  return Number.isFinite(stored) && stored >= 0 && stored < 1 ? stored : DEFAULT_COUNTER_PROFIT_PCT
}

export async function setCounterProfitPercent(
  locationId: string,
  pct: number,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (!(pct >= 0) || pct >= 1) throw new BusinessRuleError('Pick a percentage between 0 and 99.', 'VALIDATION')
  await targetDb.app_meta.put({
    key: `counter_pct:${locationId}`,
    value: { pct },
    updated_at: nowISO(),
  })
}

/** One row per counter, for the landing screen. */
export interface CounterSummary {
  location: Location
  selling: number
  actual: number
  pieces: number
  /** money already recorded today */
  today_received: number
  today_profit: number
}

export async function counterSummaries(
  targetDb: SraCarpetsDatabase = db
): Promise<CounterSummary[]> {
  const counters = await targetDb.locations
    .filter((l) => l.location_type === 'counter' && l.is_active)
    .toArray()
  const today = todayISODate()

  const out: CounterSummary[] = []
  for (const location of counters) {
    const stock = await counterStock(location.id, targetDb)
    const day = await targetDb.counter_days.where('location_id').equals(location.id).toArray()
    const mine = day.filter((d) => String(d.day).startsWith(today))
    out.push({
      location,
      selling: stock.selling,
      actual: stock.actual,
      pieces: toQty(stock.lines.reduce((n, l) => n + l.qty, 0)),
      today_received: money(mine.reduce((n, d) => n + d.received, 0)),
      today_profit: money(mine.reduce((n, d) => n + d.profit, 0)),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Payments the counter handed over
// ---------------------------------------------------------------------------

export interface CounterPaymentInput {
  location_id: string
  /** the money that reached the shop */
  received: number
  /** the shop's cut, as a fraction — 0.15 for 15% */
  profit_pct: number
  /** cash / upi / bank portions of `received` */
  cash?: number
  upi?: number
  bank?: number
  day?: string
  notes?: string
}

export interface CounterPaymentResult {
  day_id: string
  day: string
  received: number
  profit: number
  actual_cost: number
  /** stock that came off the counter's shelf at the selling price */
  selling_reduced: number
  /** stock that came off at what it cost the shop */
  actual_reduced: number
  /** selling minus actual — what is left on the shelf after this payment */
  selling_left: number
  actual_left: number
}

/**
 * Books one day's money from a counter. All or nothing.
 *
 * The single figure `received` drives four things:
 *   1. it is a sale of the main shop (revenue)
 *   2. `profit_pct` of it is the shop's markup profit
 *   3. the rest is the cost of the goods that moved
 *   4. both inventories come down — selling by `received`, actual by the cost
 */
export async function recordCounterPayment(
  input: CounterPaymentInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterPaymentResult> {
  const received = money(input.received)
  if (!(received > 0)) throw new BusinessRuleError('Enter the money the counter handed over.', 'VALIDATION')
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner records a counter day.', 'PERMISSION')
  }

  const pct = Number.isFinite(input.profit_pct) ? input.profit_pct : DEFAULT_COUNTER_PROFIT_PCT
  if (pct < 0 || pct >= 1) {
    throw new BusinessRuleError('The profit percentage must be between 0 and 100.', 'VALIDATION')
  }

  const cash = money(input.cash ?? 0)
  const upi = money(input.upi ?? 0)
  const bank = money(input.bank ?? 0)
  const split = money(cash + upi + bank)
  if (split > received + 0.004) {
    throw new BusinessRuleError(
      `Cash, UPI and bank add up to ₹${split.toFixed(2)} but only ₹${received.toFixed(2)} came in.`,
      'VALIDATION'
    )
  }
  if (split > 0 && Math.abs(split - received) > 0.004) {
    throw new BusinessRuleError(
      `Cash, UPI and bank add up to ₹${split.toFixed(2)} — put the rest so they total ₹${received.toFixed(2)}.`,
      'VALIDATION'
    )
  }
  // no split given: the whole amount arrived as cash, the common case at a counter
  const cashPart = split === 0 ? received : cash
  const upiPart = split === 0 ? 0 : upi
  const bankPart = split === 0 ? 0 : bank

  const profit = money(received * pct)
  const actualCost = money(received - profit)

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter — the main shop does not settle with itself.', 'VALIDATION')
    }

    const day = input.day ?? todayISODate()
    const now = nowISO()
    const device = await getDeviceCode(targetDb)
    const id = uuid()

    // ---- take the goods off the counter's shelf, ONCE ----
    // The pieces leave the shelf one time. Their selling value (₹1,000) and
    // their actual cost to the shop (₹850) are two readings of the same goods,
    // never two separate trips. Reducing twice would take twice the stock.
    const taken = await takeFromCounterShelf(
      {
        location_id: counter.id,
        selling_amount: received,
        reference_type: 'counter_day',
        reference_id: id,
        actor,
        device,
        day,
      },
      targetDb
    )
    const sellingReduced = taken.selling
    const actualReduced = taken.actual

    // ---- the money ----
    const cashAccountId = await resolveCounterAccount(counter, 'cash', targetDb)
    const upiAccountId = await resolveCounterAccount(counter, 'upi', targetDb)
    const bankAccountId = await resolveCounterAccount(counter, 'bank', targetDb)

    const lines = [
      { account_id: cashAccountId, debit: cashPart, credit: 0 },
      { account_id: upiAccountId, debit: upiPart, credit: 0 },
      { account_id: bankAccountId, debit: bankPart, credit: 0 },
      { account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN, debit: 0, credit: profit },
      { account_id: SYSTEM_IDS.ACC_REVENUE, debit: 0, credit: actualCost },
    ].filter((l) => l.debit > 0.004 || l.credit > 0.004)

    await postJournal(
      {
        entry_date: day,
        reference_type: 'counter_day',
        reference_id: id,
        description: `${counter.name} — ₹${received.toFixed(0)} handed over (${Math.round(pct * 100)}% profit)`,
        lines,
        location_id: counter.id,
        created_by: actor.id,
      },
      targetDb
    )

    const row = {
      id,
      location_id: counter.id,
      day,
      received,
      profit_pct: pct,
      profit,
      actual_cost: actualCost,
      cash: cashPart,
      upi: upiPart,
      bank: bankPart,
      selling_reduced: sellingReduced,
      actual_reduced: actualReduced,
      notes: input.notes,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    }
    await targetDb.counter_days.put(row)

    await writeAudit(
      {
        action: 'counter.payment_received',
        entityType: 'location',
        entityId: counter.id,
        locationId: counter.id,
        actor,
        newValues: { received, profit_pct: pct, profit, actual_cost: actualCost, day },
      },
      targetDb
    )

    await enqueueOutbox(
      {
        actionType: 'post_counter_day',
        idempotencyKey: `counter-day:${id}`,
        payload: { counter_day: row },
      },
      targetDb
    ).catch(() => undefined)

    const left = await counterStock(counter.id, targetDb)
    return {
      day_id: id,
      day,
      received,
      profit,
      actual_cost: actualCost,
      selling_reduced: sellingReduced,
      actual_reduced: actualReduced,
      selling_left: left.selling,
      actual_left: left.actual,
    }
  })
}

/**
 * Take goods off a counter's shelf to cover a selling amount.
 *
 * One pass. The pieces chosen are worth `selling_amount` at the shelf's selling
 * price; the same pieces are worth their true cost at the shop's actual price.
 * Both figures come back so the caller can report the two inventories falling
 * by their own amounts without touching the stock twice.
 */
async function takeFromCounterShelf(
  params: {
    location_id: string
    selling_amount: number
    reference_type: string
    reference_id: string
    actor: StaffMember
    device: string
    day: string
  },
  targetDb: SraCarpetsDatabase
): Promise<{ pieces: number; selling: number; actual: number }> {
  const amount = money(params.selling_amount)
  if (!(amount > 0.004)) return { pieces: 0, selling: 0, actual: 0 }

  const stock = await counterStock(params.location_id, targetDb)
  if (stock.selling + 0.01 < amount) {
    const counter = await targetDb.locations.get(params.location_id)
    throw new BusinessRuleError(
      `${counter?.name ?? 'This counter'} holds ₹${stock.selling.toFixed(2)} of selling stock, ` +
        `but ₹${amount.toFixed(2)} has to come off it. Send goods to the counter first.`,
      'CONFLICT'
    )
  }

  const holderKey = `loc:${params.location_id}`
  const sorted = [...stock.lines].sort((a, b) => a.name.localeCompare(b.name))

  let remaining = amount
  let sellingTaken = 0
  let actualTaken = 0
  let piecesTaken = 0

  for (const line of sorted) {
    if (remaining <= 0.005) break
    if (line.sell_value <= TINY || line.qty <= TINY) continue
    const unitSell = line.sell_value / line.qty
    const unitActual = line.cost_value / line.qty
    if (!(unitSell > 0)) continue

    // whole pieces, and never more of the line than is physically there
    let pieces = Math.min(line.qty, Math.floor(remaining / unitSell))
    if (pieces < 1) pieces = Math.min(line.qty, 1)

    const take = toQty(pieces)
    if (take <= TINY) continue

    const sellValue = money(Math.min(remaining, unitSell * take))
    const actualValue = money(unitActual * take)

    await consumeFifo({ variantId: line.variant_id, holderKey, qty: take }, targetDb)

    await applyBalanceDelta(
      {
        variantId: line.variant_id,
        holderKey,
        holderType: 'location',
        locationId: params.location_id,
        sellableDelta: -take,
      },
      targetDb
    )

    await appendMovement(
      {
        variant_id: line.variant_id,
        holder_key: holderKey,
        holder_type: 'location',
        location_id: params.location_id,
        movement_type: 'sale_issue',
        stock_bucket: 'sellable',
        qty_delta: -take,
        base_unit: 'piece',
        unit_cost_snapshot: unitSell,
        is_provisional_cost: false,
        is_negative_override: false,
        reference_type: params.reference_type,
        reference_id: params.reference_id,
        reason: 'Counter day',
        device_id: params.device,
        created_by: params.actor.id,
        created_at: `${params.day}T12:00:00.000Z`,
      } as never,
      targetDb
    )

    remaining = money(remaining - sellValue)
    sellingTaken = money(sellingTaken + sellValue)
    actualTaken = money(actualTaken + actualValue)
    piecesTaken = toQty(piecesTaken + take)
  }

  return { pieces: piecesTaken, selling: sellingTaken, actual: actualTaken }
}

async function resolveCounterAccount(
  counter: Location,
  kind: 'cash' | 'upi' | 'bank',
  targetDb: SraCarpetsDatabase
): Promise<string> {
  if (kind === 'cash' && counter.default_cash_account_id) return counter.default_cash_account_id
  if (kind === 'upi' && counter.default_upi_account_id) return counter.default_upi_account_id
  if (kind === 'bank' && counter.default_bank_account_id) return counter.default_bank_account_id
  void targetDb
  return kind === 'cash'
    ? SYSTEM_IDS.ACC_CASH_MAIN
    : kind === 'upi'
      ? SYSTEM_IDS.ACC_UPI_MAIN
      : SYSTEM_IDS.ACC_BANK_MAIN
}

// ---------------------------------------------------------------------------
// Direct stock value at a counter — "the counter is holding ₹1.2 lakh of goods"
// ---------------------------------------------------------------------------

export interface CounterOpeningInput {
  location_id: string
  /** what the counter's shelf is worth at the selling price */
  selling_value: number
  /** the shop's true cost of the same goods; defaults to the profit % below it */
  actual_value?: number
  day?: string
  notes?: string
}

/**
 * Puts a stock value onto a counter's shelf without naming pieces.
 *
 * Two entries are written so the two inventories stay in step:
 *   selling: inventory (at selling) up, equity/contribution up
 *   actual:  inventory (at cost) up, equity/contribution up
 *
 * The difference between the two is the shop's markup profit, recognised as
 * margin in the same breath — exactly what a transfer at a marked-up price
 * does, but by value instead of by piece.
 */
export async function setCounterOpeningValue(
  input: CounterOpeningInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ selling: number; actual: number; margin: number }> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner sets a counter opening value.', 'PERMISSION')
  }
  const selling = money(input.selling_value)
  if (!(selling > 0)) throw new BusinessRuleError('Enter the value the counter is holding.', 'VALIDATION')
  const standing = await counterProfitPercent(input.location_id, targetDb)
  const actual = money(input.actual_value ?? selling * (1 - standing))
  if (actual < 0 || actual > selling + 0.004) {
    throw new BusinessRuleError('The actual cost cannot be more than the selling value.', 'VALIDATION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter.', 'VALIDATION')
    }
    const day = input.day ?? todayISODate()
    const id = uuid()
    const margin = money(selling - actual)

    await postJournal(
      {
        entry_date: day,
        reference_type: 'counter_opening',
        reference_id: id,
        description: `${counter.name} — opening stock value ₹${selling.toFixed(0)}`,
        // The shelf is carried at the selling value; the difference between that
        // and what the shop paid is its margin, recognised right here. Debits
        // and credits then balance exactly.
        lines: [
          { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: selling, credit: 0 },
          ...(margin > 0.004
            ? [{ account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN, debit: 0, credit: margin }]
            : []),
          { account_id: SYSTEM_IDS.ACC_EQUITY, debit: 0, credit: actual },
        ].filter((l) => l.debit > 0.004 || l.credit > 0.004),
        location_id: counter.id,
        created_by: actor.id,
      },
      targetDb
    )

    const row = {
      id,
      location_id: counter.id,
      day,
      selling_value: selling,
      actual_value: actual,
      margin,
      notes: input.notes,
      created_by: actor.id,
      created_at: nowISO(),
    }
    await targetDb.counter_opening_values.put(row)
    await writeAudit(
      {
        action: 'counter.opening_value',
        entityType: 'location',
        entityId: counter.id,
        locationId: counter.id,
        actor,
        newValues: { selling_value: selling, actual_value: actual },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_counter_opening',
        idempotencyKey: `counter-opening:${id}`,
        payload: { counter_opening: row },
      },
      targetDb
    ).catch(() => undefined)

    return { selling, actual, margin }
  })
}

/** Every counter day, newest first — the history the shop actually needs. */
export async function counterDays(locationId?: string, targetDb: SraCarpetsDatabase = db) {
  const rows = await targetDb.counter_days.toArray()
  const mine = locationId ? rows.filter((r) => r.location_id === locationId) : rows
  return mine.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
}

/** Kept for the reports: the same two figures a day produces. */
export function daySplit(received: number, profitPct: number) {
  const profit = money(received * profitPct)
  return { received: money(received), profit, actual_cost: money(received - profit) }
}
