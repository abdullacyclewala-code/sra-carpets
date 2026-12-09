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
 * The counter keeps amounts, not items.
 *
 * The counter has no inventory in the shop's name. It holds two running values:
 *
 *   1st — ACTUAL  : what the goods on its shelf cost the shop
 *   2nd — SELLING : what the same goods will bring when the counter sells them
 *
 * The two differ by the percentage for the day, always:
 *   selling ₹1,000  →  actual ₹850  at 15%
 *
 * Opening the counter   : type what it holds; the second figure follows the %
 * Goods from the shop   : the shop's cost amount joins the 1st, the selling
 *                         amount joins the 2nd. Pieces leave the shop. No sale.
 * A payment received    : the shop books a sale of that money and its % as
 *                         profit; the counter's selling falls by the money and
 *                         its actual falls by the money less the %.
 */

const TINY = 0.0001

/** The cut the shop keeps when nothing else has been chosen. */
export const DEFAULT_COUNTER_PROFIT_PCT = 0.15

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
  if (!(pct >= 0) || pct >= 1) {
    throw new BusinessRuleError('Pick a percentage between 0 and 99.', 'VALIDATION')
  }
  await targetDb.app_meta.put({ key: `counter_pct:${locationId}`, value: { pct }, updated_at: nowISO() })
}

/** The two amounts a counter is holding, plus its running history. */
export interface CounterAmounts {
  location_id: string
  /** what the goods at the counter cost the shop */
  actual: number
  /** what those goods will bring when the counter sells them */
  selling: number
  /** selling − actual: the difference still sitting at the counter */
  difference: number
  /** the percentage the shelf is valued at */
  pct: number
  /** everything that has moved, newest first */
  movements: CounterAmountRow[]
}

export interface CounterAmountRow {
  id: string
  kind: 'opening' | 'from_shop' | 'payment'
  day: string
  actual_delta: number
  selling_delta: number
  note?: string
}

/**
 * What this counter is holding, in both sets of rupees.
 *
 * Every movement is kept, so the two figures are always the sum of what
 * actually happened — never a number remembered in a field that can drift.
 */
export async function counterAmounts(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterAmounts> {
  const rows = await targetDb.counter_value_moves.where('location_id').equals(locationId).toArray()
  const pct = await counterProfitPercent(locationId, targetDb)
  let actual = 0
  let selling = 0
  for (const r of rows) {
    actual = money(actual + r.actual_delta)
    selling = money(selling + r.selling_delta)
  }
  return {
    location_id: locationId,
    actual,
    selling,
    difference: money(selling - actual),
    pct,
    movements: rows
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        day: r.day,
        actual_delta: r.actual_delta,
        selling_delta: r.selling_delta,
        note: r.note,
      })),
  }
}

async function recordMove(
  move: {
    location_id: string
    kind: 'opening' | 'from_shop' | 'payment'
    day: string
    actual_delta: number
    selling_delta: number
    reference_id?: string
    note?: string
    actor_id?: string
  },
  targetDb: SraCarpetsDatabase
): Promise<void> {
  const now = nowISO()
  await targetDb.counter_value_moves.put({
    id: uuid(),
    location_id: move.location_id,
    kind: move.kind,
    day: move.day,
    actual_delta: money(move.actual_delta),
    selling_delta: money(move.selling_delta),
    reference_id: move.reference_id,
    note: move.note,
    created_by: move.actor_id,
    created_at: now,
    updated_at: now,
  })
}

// ---------------------------------------------------------------------------
// Setting the counter up
// ---------------------------------------------------------------------------

export interface CounterSetupInput {
  location_id: string
  /** what the counter is holding at its selling price */
  selling_value: number
  /** what the same goods cost the shop; left out = selling less the % */
  actual_value?: number
  day?: string
  notes?: string
}

/**
 * "The counter is holding ₹1,20,000 of goods." Only amounts are entered — the
 * counter has no named items, so none are created and none appear in the shop's
 * stock list.
 */
export async function setUpCounterValue(
  input: CounterSetupInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ actual: number; selling: number; difference: number }> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner sets a counter up.', 'PERMISSION')
  }
  const selling = money(input.selling_value)
  if (!(selling > 0)) {
    throw new BusinessRuleError('Enter the value the counter is holding.', 'VALIDATION')
  }
  const standing = await counterProfitPercent(input.location_id, targetDb)
  const actual = money(input.actual_value ?? selling * (1 - standing))
  if (actual < 0 || actual > selling + 0.004) {
    throw new BusinessRuleError('The cost cannot be more than the selling value.', 'VALIDATION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter at the front of the shop.', 'VALIDATION')
    }
    const day = input.day ?? todayISODate()
    const id = uuid()
    const difference = money(selling - actual)

    // The goods sit at the counter at what they cost the shop; the gap to the
    // selling value is not profit — it is only earned when the counter pays.
    await postJournal(
      {
        entry_date: day,
        reference_type: 'counter_opening',
        reference_id: id,
        location_id: counter.id,
        description: `${counter.name} — opening value, cost ₹${actual.toFixed(0)} / selling ₹${selling.toFixed(0)}`,
        created_by: actor.id,
        lines: [
          { account_id: SYSTEM_IDS.ACC_COUNTER_STOCK, debit: actual, credit: 0 },
          { account_id: SYSTEM_IDS.ACC_EQUITY, debit: 0, credit: actual },
        ].filter((l) => l.debit > 0.004 || l.credit > 0.004),
      },
      targetDb
    )

    await recordMove(
      {
        location_id: counter.id,
        kind: 'opening',
        day,
        actual_delta: actual,
        selling_delta: selling,
        reference_id: id,
        note: input.notes,
        actor_id: actor.id,
      },
      targetDb
    )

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

    return { actual, selling, difference }
  })
}

// ---------------------------------------------------------------------------
// Goods straight from the shop, by value
// ---------------------------------------------------------------------------

export interface CounterValueFromShopInput {
  location_id: string
  /** what these goods cost the shop — goes onto the counter's 1st figure */
  cost_value: number
  /** what they will sell for — goes onto the counter's 2nd figure */
  selling_value: number
  day?: string
  notes?: string
}

/**
 * Puts a value of goods onto a counter that came from the shop's own stock.
 *
 * The shop's stock is reduced by the same cost value, so the two places never
 * both count the same goods. Nothing is sold and nothing is named.
 */
export async function sendValueToCounter(
  input: CounterValueFromShopInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ actual: number; selling: number; shop_stock_left: number }> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner moves stock to a counter.', 'PERMISSION')
  }
  const cost = money(input.cost_value)
  const selling = money(input.selling_value)
  if (!(cost > 0)) throw new BusinessRuleError('Enter what these goods cost you.', 'VALIDATION')
  if (selling < cost - 0.004) {
    throw new BusinessRuleError('The selling value cannot be less than the cost.', 'VALIDATION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter at the front of the shop.', 'VALIDATION')
    }

    // The shop's shelf must actually hold this much, or the books would invent goods.
    const shopLots = await targetDb.stock_lots
      .where('holder_key')
      .equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`)
      .toArray()
    const shopValue = money(
      shopLots
        .filter((l) => l.remaining_qty > TINY)
        .reduce((n, l) => n + (l.landed_unit_cost ?? l.unit_cost ?? 0) * l.remaining_qty, 0)
    )
    if (shopValue + 0.01 < cost) {
      throw new BusinessRuleError(
        `The shop's shelf holds ₹${shopValue.toFixed(2)} at cost, but ₹${cost.toFixed(2)} is being sent. ` +
          'Enter a smaller value.',
        'CONFLICT'
      )
    }

    const day = input.day ?? todayISODate()
    const id = uuid()

    // the shop's own shelf comes down by exactly this cost value
    const left = await reduceShopByValue(cost, { id, day, actor, targetDb })

    await postJournal(
      {
        entry_date: day,
        reference_type: 'counter_value_out',
        reference_id: id,
        location_id: counter.id,
        description: `${counter.name} — goods worth ₹${selling.toFixed(0)} sent from the shop`,
        created_by: actor.id,
        lines: [
          { account_id: SYSTEM_IDS.ACC_COUNTER_STOCK, debit: cost, credit: 0 },
          { account_id: SYSTEM_IDS.ACC_INVENTORY, debit: 0, credit: cost },
        ].filter((l) => l.debit > 0.004 || l.credit > 0.004),
      },
      targetDb
    )

    await recordMove(
      {
        location_id: counter.id,
        kind: 'from_shop',
        day,
        actual_delta: cost,
        selling_delta: selling,
        reference_id: id,
        note: input.notes,
        actor_id: actor.id,
      },
      targetDb
    )

    await writeAudit(
      {
        action: 'counter.value_in',
        entityType: 'location',
        entityId: counter.id,
        locationId: counter.id,
        actor,
        newValues: { cost_value: cost, selling_value: selling },
      },
      targetDb
    )

    return { actual: cost, selling, shop_stock_left: left }
  })
}

/** Take a rupee value off the main shop's shelf at cost, oldest goods first. */
async function reduceShopByValue(
  amount: number,
  ctx: { id: string; day: string; actor: StaffMember; targetDb: SraCarpetsDatabase }
): Promise<number> {
  const holderKey = `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`
  const lots = (await ctx.targetDb.stock_lots.where('holder_key').equals(holderKey).toArray())
    .filter((l) => l.remaining_qty > TINY)
    .sort((a, b) => (a.received_at < b.received_at ? -1 : 1))

  let remaining = money(amount)
  const device = await getDeviceCode(ctx.targetDb)

  for (const lot of lots) {
    if (remaining <= 0.005) break
    const unit = lot.landed_unit_cost ?? lot.unit_cost ?? 0
    if (!(unit > 0)) continue
    let pieces = Math.min(lot.remaining_qty, Math.floor(remaining / unit))
    if (pieces < 1) pieces = Math.min(lot.remaining_qty, 1)
    const take = toQty(pieces)
    if (take <= TINY) continue

    await consumeFifo({ variantId: lot.variant_id, holderKey, qty: take }, ctx.targetDb)
    await applyBalanceDelta(
      {
        variantId: lot.variant_id,
        holderKey,
        holderType: 'location',
        locationId: SYSTEM_IDS.MAIN_SHOP_LOC,
        sellableDelta: -take,
      },
      ctx.targetDb
    )
    await appendMovement(
      {
        variant_id: lot.variant_id,
        holder_key: holderKey,
        holder_type: 'location',
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        movement_type: 'transfer_issue',
        stock_bucket: 'sellable',
        qty_delta: -take,
        base_unit: 'piece',
        unit_cost_snapshot: unit,
        is_provisional_cost: false,
        is_negative_override: false,
        reference_type: 'counter_value_out',
        reference_id: ctx.id,
        reason: 'Goods sent to a counter',
        device_id: device,
        created_by: ctx.actor.id,
        created_at: `${ctx.day}T12:00:00.000Z`,
      } as never,
      ctx.targetDb
    )

    remaining = money(remaining - unit * take)
  }

  const left = (await ctx.targetDb.stock_lots.where('holder_key').equals(holderKey).toArray())
    .filter((l) => l.remaining_qty > TINY)
    .reduce((n, l) => n + (l.landed_unit_cost ?? l.unit_cost ?? 0) * l.remaining_qty, 0)
  return money(left)
}

// ---------------------------------------------------------------------------
// The payment the counter hands over
// ---------------------------------------------------------------------------

export interface CounterPaymentInput {
  location_id: string
  /** the money that reached the shop */
  received: number
  /** the shop's cut as a fraction — 0.15 for 15% */
  profit_pct: number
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
  /** the counter's selling figure after this payment */
  selling_left: number
  /** the counter's actual figure after this payment */
  actual_left: number
}

/**
 * Books the money a counter handed over.
 *
 *   sale        ₹1,000   (the shop's takings)
 *   profit        ₹150   (15% of the money)
 *   cost          ₹850
 *   counter      selling −₹1,000, actual −₹850
 */
export async function recordCounterPayment(
  input: CounterPaymentInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterPaymentResult> {
  const received = money(input.received)
  if (!(received > 0)) {
    throw new BusinessRuleError('Enter the money the counter handed over.', 'VALIDATION')
  }
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner records a counter payment.', 'PERMISSION')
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
      `Cash, UPI and bank add up to ₹${split.toFixed(2)} — make them total ₹${received.toFixed(2)}.`,
      'VALIDATION'
    )
  }
  const cashPart = split === 0 ? received : cash
  const upiPart = split === 0 ? 0 : upi
  const bankPart = split === 0 ? 0 : bank

  const profit = money(received * pct)
  const actualCost = money(received - profit)

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter at the front of the shop.', 'VALIDATION')
    }

    const holding = await counterAmounts(counter.id, targetDb)
    if (holding.selling + 0.01 < received) {
      throw new BusinessRuleError(
        `${counter.name} is only holding ₹${holding.selling.toFixed(2)} of goods at selling value, ` +
          `but ₹${received.toFixed(2)} has come in. Add the counter's stock value first.`,
        'CONFLICT'
      )
    }

    const day = input.day ?? todayISODate()
    const id = uuid()

    const cashAccountId = counter.default_cash_account_id ?? SYSTEM_IDS.ACC_CASH_MAIN
    const upiAccountId = counter.default_upi_account_id ?? SYSTEM_IDS.ACC_UPI_MAIN
    const bankAccountId = counter.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN

    // money in, sale credited, and the goods that moved taken out of the
    // counter's stock at what they cost the shop
    await postJournal(
      {
        entry_date: day,
        reference_type: 'counter_day',
        reference_id: id,
        location_id: counter.id,
        description: `${counter.name} — ₹${received.toFixed(0)} received (${Math.round(pct * 100)}% profit)`,
        created_by: actor.id,
        lines: [
          { account_id: cashAccountId, debit: cashPart, credit: 0 },
          { account_id: upiAccountId, debit: upiPart, credit: 0 },
          { account_id: bankAccountId, debit: bankPart, credit: 0 },
          { account_id: SYSTEM_IDS.ACC_COUNTER_MARGIN, debit: 0, credit: profit },
          { account_id: SYSTEM_IDS.ACC_REVENUE, debit: 0, credit: actualCost },
          // the goods have left the counter, so they are no longer stock
          { account_id: SYSTEM_IDS.ACC_COGS, debit: actualCost, credit: 0 },
          { account_id: SYSTEM_IDS.ACC_COUNTER_STOCK, debit: 0, credit: actualCost },
        ].filter((l) => l.debit > 0.004 || l.credit > 0.004),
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
      selling_reduced: received,
      actual_reduced: actualCost,
      notes: input.notes,
      created_by: actor.id,
      created_at: nowISO(),
      updated_at: nowISO(),
    }
    await targetDb.counter_days.put(row)

    await recordMove(
      {
        location_id: counter.id,
        kind: 'payment',
        day,
        actual_delta: -actualCost,
        selling_delta: -received,
        reference_id: id,
        note: input.notes,
        actor_id: actor.id,
      },
      targetDb
    )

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

    const after = await counterAmounts(counter.id, targetDb)
    return {
      day_id: id,
      day,
      received,
      profit,
      actual_cost: actualCost,
      selling_left: after.selling,
      actual_left: after.actual,
    }
  })
}

/** One row per counter, for the landing screen. */
export interface CounterSummary {
  location: Location
  actual: number
  selling: number
  difference: number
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
    const held = await counterAmounts(location.id, targetDb)
    const days = (await targetDb.counter_days.where('location_id').equals(location.id).toArray()).filter(
      (d) => String(d.day).startsWith(today)
    )
    out.push({
      location,
      actual: held.actual,
      selling: held.selling,
      difference: held.difference,
      today_received: money(days.reduce((n, d) => n + d.received, 0)),
      today_profit: money(days.reduce((n, d) => n + d.profit, 0)),
    })
  }
  return out
}

export async function counterDays(locationId?: string, targetDb: SraCarpetsDatabase = db) {
  const rows = await targetDb.counter_days.toArray()
  const mine = locationId ? rows.filter((r) => r.location_id === locationId) : rows
  return mine.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
}

export function daySplit(received: number, profitPct: number) {
  const profit = money(received * profitPct)
  return { received: money(received), profit, actual_cost: money(received - profit) }
}
