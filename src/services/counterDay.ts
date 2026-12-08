import type { StaffMember } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { postJournal } from './journal'
import { writeAudit, enqueueOutbox } from './audit'
import { nextDocumentNumber } from './sequences'
import { getOpenSession, recordCashMovement, resolveCashAccount, resolveUpiAccount, cashDrawerBalance } from './cash'
import { getBusinessSettings, getDeviceCode } from '../db/dexie'
import { appendMovement, applyBalanceDelta, toQty } from './inventory'
import { settleOnAccount } from './counterAccount'

/**
 * Daily counter settlement — amounts only.
 *
 * The employee tells us two numbers and nothing else:
 *
 *     sold today         ₹1,50,000
 *     his profit          ₹30,000
 *
 * From those two, everything else is arithmetic — no product names, no quantities:
 *
 *     payment to the shop    = sold − his profit        = ₹1,20,000
 *     counter inventory falls by   the payment          = ₹1,20,000  (loaded value sold)
 *     actual inventory falls by    payment ÷ (1+markup) = ₹1,00,000  (true cost sold)
 *     shop's profit                = payment − actual   =   ₹20,000
 *     employee's profit            = his profit         =   ₹30,000  (his, never the shop's)
 *
 * Why the counter inventory figure is exact: his profit can only exist if he sold
 * goods whose loaded value is the difference. So the difference IS the loaded
 * value of what left the shelf.
 *
 * The shop's own stock ledger keeps the TRUE cost, so the ₹200-per-piece revaluation
 * is no longer posted into inventory — that is what used to double the shop's books.
 */

export interface CounterDayInput {
  location_id: string
  /** what the counter took across the counter today */
  sold_amount: number
  /** what the employee says is his own profit — never the shop's */
  employee_profit: number
  /** markup the shop adds on top of true cost, e.g. 0.2 for 20% (charge 1200 on 1000) */
  markup_pct: number
  /** how much of the payment actually reached the shop today */
  cash_paid: number
  upi_paid: number
  bank_paid?: number
  notes?: string
  expense_lines?: Array<{ category_id: string; amount: number; notes?: string }>
  sale_date?: string
}

export interface DepartmentLine {
  variant_id: string
  name: string
  size: string
  qty: number
  /** what left the counter's shelf at the loaded price */
  loaded_value: number
  /** what those same pieces truly cost the shop */
  true_cost: number
  provisional: boolean
}

export interface CounterDayResult {
  settlement_id: string
  settlement_number: string
  sold_amount: number
  employee_profit: number
  /** money the counter owes the shop for today's goods */
  payment: number
  /** how much of it physically arrived */
  received_today: number
  /** what is still owed on today's goods after today's money */
  still_owed: number
  expenses: number
  counter_net: number
  counter_inventory_used: number
  actual_inventory_used: number
  shop_profit: number
  estimated_pieces: number
  /** how much of the priced transfers today's goods cleared */
  settled_against_transfers: number
  /** loaded value still sitting on the counter's shelf */
  counter_inventory_left: number
  /** true cost still sitting on the counter's shelf */
  actual_inventory_left: number
  departments: DepartmentLine[]
}

const TINY = 0.0005

/**
 * The rule for one counter: does the employee write his own profit, or does the
 * app take a share of what he sold?
 *
 * Precedence, most specific first:
 *   1. this employee's own setting (Staff & approvals)
 *   2. the shop-wide default (Settings)
 *   3. manual, with no percentage
 *
 * Nothing is cached: the Counter day screen asks every time it opens, so a change
 * the owner makes to a rate is in force on the next settlement.
 */
export interface CounterProfitRule {
  mode: 'manual' | 'percent'
  /** 0.4 for 40% */
  percent: number
  /** where the rule came from, so the screen can say so plainly */
  source: 'employee' | 'shop' | 'default'
  employeeName?: string
}

export async function counterProfitRule(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterProfitRule> {
  const settings = await getBusinessSettings(targetDb)
  const shopMode = settings.counter_profit_mode ?? 'manual'
  const shopPercent =
    settings.counter_profit_percent === undefined || settings.counter_profit_percent === null
      ? 0
      : settings.counter_profit_percent / 100

  // who works at this counter — the most recently assigned one wins
  const assignments = await targetDb.staff_counter_assignments
    .where('location_id')
    .equals(locationId)
    .toArray()
  const staffIds = new Set(assignments.map((a) => a.staff_id))

  for (const staffId of staffIds) {
    const limit = await targetDb.staff_limits.where('staff_id').equals(staffId).first()
    if (limit?.counter_profit_mode) {
      const member = await targetDb.staff_members.get(staffId)
      return {
        mode: limit.counter_profit_mode,
        percent:
          limit.counter_profit_percent === null || limit.counter_profit_percent === undefined
            ? shopPercent
            : limit.counter_profit_percent / 100,
        source: 'employee',
        employeeName: member?.full_name,
      }
    }
  }

  return {
    mode: shopMode,
    percent: shopPercent,
    source: settings.counter_profit_mode ? 'shop' : 'default',
  }
}

/** What the counter keeps when the percentage rule applies. */
export function profitByPercent(soldAmount: number, percent: number): number {
  const sold = money(soldAmount ?? 0)
  const pct = Math.min(Math.max(percent ?? 0, 0), 1)
  return money(sold * pct)
}

/** Read the markup from the counter (falls back to what the operator typed). */
export async function counterMarkup(locationId: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const loc = await targetDb.locations.get(locationId)
  const raw = loc?.counter_markup_pct
  if (raw === null || raw === undefined) return 0.2
  return raw > 1 ? raw / 100 : raw
}

/**
 * What one counter is holding right now — the two inventories, read from the same goods.
 * Quantity is stored once; the loaded value uses the price each lot was received at.
 */
export async function counterStock(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<{ loaded: number; actual: number; lines: DepartmentLine[] }> {
  const holderKey = `loc:${locationId}`
  const lots = await targetDb.stock_lots.where('holder_key').equals(holderKey).toArray()
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const products = new Map((await targetDb.products.toArray()).map((p) => [p.id, p]))
  const lines = new Map<string, DepartmentLine>()

  for (const lot of lots) {
    if (lot.remaining_qty <= TINY) continue
    const v = variants.get(lot.variant_id)
    const p = v ? products.get(v.product_id) : undefined
    // the shelf carries what the counter was charged. The shop's true cost of
    // the same pieces comes from the transfer lines below, never from here.
    const loadedUnit = lot.landed_unit_cost ?? lot.unit_cost
    const value = (loadedUnit ?? 0) * lot.remaining_qty
    const prev = lines.get(lot.variant_id)
    lines.set(lot.variant_id, {
      variant_id: lot.variant_id,
      name: p?.name ?? 'Product',
      size: v?.size_display ?? '',
      qty: toQty((prev?.qty ?? 0) + lot.remaining_qty),
      loaded_value: money((prev?.loaded_value ?? 0) + value),
      true_cost: 0,
      provisional: loadedUnit === null || loadedUnit === undefined,
    })
  }

  // the shop's true cost of the same pieces, from the transfers that brought them
  for (const line of lines.values()) {
    line.true_cost = money(await trueCostOfHolding(locationId, line.variant_id, line.qty, targetDb))
  }

  const list = [...lines.values()]
  return {
    loaded: money(list.reduce((n, l) => n + l.loaded_value, 0)),
    actual: money(list.reduce((n, l) => n + l.true_cost, 0)),
    lines: list,
  }
}

/** The shop's true cost of `qty` pieces of a variant that went out to a counter. */
async function trueCostOfHolding(
  locationId: string,
  variantId: string,
  qty: number,
  targetDb: SraCarpetsDatabase
): Promise<number> {
  const transfers = await targetDb.stock_transfers.where('to_location_id').equals(locationId).toArray()
  let sentQty = 0
  let sentCost = 0
  for (const t of transfers) {
    if (t.status === 'cancelled' || t.status === 'draft') continue
    const items = await targetDb.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
    for (const it of items) {
      if (it.variant_id !== variantId) continue
      if (it.counter_unit_cost === null || it.counter_unit_cost === undefined) continue
      sentQty += it.sent_qty
      sentCost += it.shop_cost_total ?? 0
    }
  }
  if (sentQty <= TINY) return 0
  const unitCost = money(sentCost / sentQty)
  return money(Math.min(qty, sentQty) * unitCost)
}

/**
 * Books one day at a counter. All or nothing — if any part fails, nothing is written.
 */
export async function recordCounterDay(
  input: CounterDayInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterDayResult> {
  const sold = money(input.sold_amount ?? 0)
  const empProfit = money(input.employee_profit ?? 0)
  const cashPaid = money(input.cash_paid ?? 0)
  const upiPaid = money(input.upi_paid ?? 0)
  const bankPaid = money(input.bank_paid ?? 0)
  const received = money(cashPaid + upiPaid + bankPaid)

  if (!(sold > 0)) throw new BusinessRuleError('Enter how much the counter sold today.')
  if (empProfit < 0) throw new BusinessRuleError('The employee’s profit cannot be negative.')
  if (empProfit > sold + 0.004) {
    throw new BusinessRuleError(
      `His profit (₹${empProfit.toFixed(2)}) cannot be more than what he sold (₹${sold.toFixed(2)}).`
    )
  }
  if (cashPaid < 0 || upiPaid < 0 || bankPaid < 0) {
    throw new BusinessRuleError('A payment cannot be negative.')
  }

  const payment = money(sold - empProfit)
  if (!(payment > 0)) {
    throw new BusinessRuleError('After his profit there is nothing for the shop — check the two figures.')
  }
  if (received > payment + 0.004) {
    throw new BusinessRuleError(
      `He cannot hand over ₹${received.toFixed(2)} when today's goods only come to ₹${payment.toFixed(2)}.`
    )
  }

  const markup = await counterMarkup(input.location_id, targetDb)

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter — the shop does not settle with itself.', 'VALIDATION')
    }

    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const saleDate = input.sale_date ?? todayISODate()
    const device = await getDeviceCode(targetDb)

    // ---- guard: no more can come off the shelf than is on it ----
    const holding = await counterStock(input.location_id, targetDb)
    if (payment > holding.loaded + 0.004) {
      throw new BusinessRuleError(
        `${counter.name} is only holding ₹${holding.loaded.toFixed(2)} of goods at the counter price, ` +
          `but today's figures mean ₹${payment.toFixed(2)} left the shelf. ` +
          'Check the amount sold or his profit.'
      )
    }
    if (cashPaid > 0.004) {
      const held = await cashDrawerBalance(input.location_id, targetDb)
      if (cashPaid > held + 0.004) {
        throw new BusinessRuleError(
          `${counter.name} holds ₹${held.toFixed(2)} in cash but you are recording ₹${cashPaid.toFixed(2)}. ` +
            'Record a smaller cash figure, or put the rest on GPay.'
        )
      }
    }

    const settlementId = uuid()
    const settlementNumber = await nextDocumentNumber('CDS', settings.invoice_prefix, targetDb)

    // ---- split today's loaded value across the goods actually on the shelf ----
    const departments: DepartmentLine[] = []
    let remaining = payment
    // biggest holding first, so a mixed shelf is walked down proportionally
    const sorted = [...holding.lines].sort((a, b) => b.loaded_value - a.loaded_value)
    for (const line of sorted) {
      if (remaining <= TINY) break
      if (line.loaded_value <= TINY) continue
      const take = money(Math.min(line.loaded_value, remaining))
      if (take <= TINY) continue
      const share = take / line.loaded_value
      departments.push({
        variant_id: line.variant_id,
        name: line.name,
        size: line.size,
        qty: toQty(line.qty * share),
        loaded_value: take,
        true_cost: money(line.true_cost * share),
        provisional: line.provisional,
      })
      remaining = money(remaining - take)
    }
    if (remaining > 0.01) {
      throw new BusinessRuleError(
        `${counter.name} cannot account for ₹${remaining.toFixed(2)} of today's goods — ` +
          `its shelf only holds ₹${holding.loaded.toFixed(2)} at the counter price.`
      )
    }

    // ---- expenses first (salary, chai, rent) ----
    let expenseTotal = 0
    for (const exp of input.expense_lines ?? []) {
      if (!(exp.amount > 0)) continue
      const category = await targetDb.expense_categories.get(exp.category_id)
      if (!category) throw new BusinessRuleError('Choose an expense category.', 'NOT_FOUND')
      const accountId = await resolvePaymentAccountForCounter(input.location_id, 'cash', targetDb)
      const openSession = await getOpenSession(input.location_id, actor.id, targetDb)
      const expenseId = uuid()
      await targetDb.expenses.put({
        id: expenseId,
        expense_number: await nextDocumentNumber('EXP', settings.invoice_prefix, targetDb),
        category_id: category.id,
        category_name_snapshot: category.name,
        location_id: input.location_id,
        account_id: accountId,
        payment_method: 'cash',
        payee: undefined,
        amount: money(exp.amount),
        expense_date: saleDate,
        notes: exp.notes ?? `Counter expense — ${counter.name}`,
        cash_session_id: openSession?.id ?? null,
        idempotency_key: `expense:${expenseId}`,
        created_by: actor.id,
        created_at: now,
      })
      await postJournal(
        {
          entry_date: saleDate,
          reference_type: 'expense',
          reference_id: expenseId,
          location_id: input.location_id,
          description: `Counter expense — ${category.name} at ${counter.name}`,
          created_by: actor.id,
          lines: [
            { account_id: SYSTEM_IDS.ACC_EXPENSE, debit: money(exp.amount), memo: category.name },
            { account_id: accountId, credit: money(exp.amount), memo: 'cash paid at the counter' },
          ],
        },
        targetDb
      )
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: openSession?.id ?? null,
          location_id: input.location_id,
          account_id: accountId,
          direction: 'out',
          amount: money(exp.amount),
          movement_reason: 'expense',
          reference_id: expenseId,
          created_by: actor.id,
        })
      )
      expenseTotal = money(expenseTotal + exp.amount)
    }

    // ---- the goods leave the counter's shelf ----
    let loadedUsed = 0
    let trueUsed = 0
    for (const dep of departments) {
      const variant = await targetDb.product_variants.get(dep.variant_id)
      if (!variant) continue
      if (dep.qty <= TINY) {
        loadedUsed = money(loadedUsed + dep.loaded_value)
        trueUsed = money(trueUsed + dep.true_cost)
        continue
      }
      // take the pieces off the counter's own lots, oldest first
      const lots = (await targetDb.stock_lots.where('holder_key').equals(`loc:${input.location_id}`).toArray())
        .filter((l) => l.variant_id === dep.variant_id && l.remaining_qty > TINY)
        .sort((a, b) => (a.received_at < b.received_at ? -1 : 1))
      const ratio = dep.qty / Math.max(
        TINY,
        lots.reduce((n, l) => n + l.remaining_qty, 0)
      )
      for (const lot of lots) {
        const take = toQty(lot.remaining_qty * Math.min(1, ratio))
        if (take <= TINY) continue
        await targetDb.stock_lots.put({ ...lot, remaining_qty: toQty(lot.remaining_qty - take) })
      }

      await applyBalanceDelta(
        {
          variantId: dep.variant_id,
          holderKey: `loc:${input.location_id}`,
          holderType: 'location',
          locationId: input.location_id,
          stockPoolId: null,
          sellableDelta: -dep.qty,
        },
        targetDb
      )
      await appendMovement(
        {
          variantId: dep.variant_id,
          holderKey: `loc:${input.location_id}`,
          holderType: 'location',
          locationId: input.location_id,
          counterLocationId: input.location_id,
          movementType: 'sale',
          stockBucket: 'sellable',
          qtyDelta: -dep.qty,
          baseUnit: variant.base_unit,
          unitCostSnapshot: null,
          isProvisionalCost: dep.provisional,
          referenceType: 'counter_settlement',
          referenceId: settlementId,
          reason: `Counter day — ${counter.name}`,
          deviceId: device,
          createdBy: actor.id,
        },
        targetDb
      )
      loadedUsed = money(loadedUsed + dep.loaded_value)
      trueUsed = money(trueUsed + dep.true_cost)
    }


    const shopProfit = money(loadedUsed - trueUsed)

    // ---- the money ----
    const fromCash = await resolveCashAccount(input.location_id, targetDb)
    const fromUpi = await resolveUpiAccount(input.location_id, targetDb)
    const legs: Array<{ from: string; to: string; amount: number; method: string }> = []
    if (cashPaid > TINY) legs.push({ from: fromCash, to: SYSTEM_IDS.ACC_CASH_MAIN, amount: cashPaid, method: 'cash' })
    if (upiPaid > TINY) legs.push({ from: fromUpi, to: SYSTEM_IDS.ACC_UPI_MAIN, amount: upiPaid, method: 'upi' })
    if (bankPaid > TINY) {
      const bankFrom = counter.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN
      legs.push({ from: bankFrom, to: SYSTEM_IDS.ACC_BANK_MAIN, amount: bankPaid, method: 'bank_transfer' })
    }
    for (const leg of legs) {
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: leg.method === 'cash' ? (await getOpenSession(input.location_id, actor.id, targetDb))?.id ?? null : null,
          location_id: input.location_id,
          account_id: leg.from,
          direction: 'out',
          amount: leg.amount,
          movement_reason: 'handover',
          reference_id: settlementId,
          created_by: actor.id,
        })
      )
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: null,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          account_id: leg.to,
          direction: 'in',
          amount: leg.amount,
          movement_reason: 'handover',
          reference_id: settlementId,
          created_by: actor.id,
        })
      )
    }

    // ---- one balanced entry for the whole day ----
    const lines: Parameters<typeof postJournal>[0]['lines'] = []
    if (loadedUsed > TINY) {
      // Inventory already carries these goods at the price the counter was
      // charged (booked when they were transferred), so the whole loaded value
      // leaves inventory now. Splitting it here would double-count it.
      // the sale the payment stands for
      lines.push({ account_id: SYSTEM_IDS.ACC_REVENUE, credit: loadedUsed, memo: `Sold at ${counter.name}` })
      // the goods leave the shelf at the price the counter was charged
      lines.push({ account_id: SYSTEM_IDS.ACC_COGS, debit: loadedUsed, memo: 'Goods sold at the counter price' })
      lines.push({
        account_id: SYSTEM_IDS.ACC_INVENTORY,
        credit: loadedUsed,
        memo: `Inventory released at the price ${counter.name} was charged`,
      })
    }
    // what reached the shop today, and what is still owed
    for (const leg of legs) {
      lines.push({ account_id: leg.to, debit: leg.amount, memo: `Received by ${leg.method}` })
    }
    const stillToday = money(payment - received)
    if (stillToday > TINY) {
      lines.push({ account_id: SYSTEM_IDS.ACC_AR, debit: stillToday, memo: `${counter.name} still owes for today` })
    }
    if (lines.length) {
      await postJournal(
        {
          entry_date: saleDate,
          reference_type: 'counter_day',
          reference_id: settlementId,
          location_id: input.location_id,
          description: `${counter.name} — sold ₹${sold.toFixed(2)}, his profit ₹${empProfit.toFixed(2)}`,
          created_by: actor.id,
          lines,
        },
        targetDb
      )
    }

    await targetDb.app_meta.put({
      key: `counter_day:${settlementId}`,
      value: {
      id: settlementId,
      settlement_number: settlementNumber,
      location_id: input.location_id,
      sale_date: saleDate,
      sold_amount: sold,
      employee_profit: empProfit,
      payment_due: payment,
      cash_paid: cashPaid,
      upi_paid: upiPaid,
      bank_paid: bankPaid,
      still_owed: stillToday,
      expenses: expenseTotal,
      counter_inventory_used: loadedUsed,
      actual_inventory_used: trueUsed,
      shop_profit: shopProfit,
      markup_pct: markup,
      notes: input.notes,
      },
      updated_at: now,
    })

    await writeAudit(
      {
        action: 'counter.day_recorded',
        entityType: 'location',
        entityId: input.location_id,
        locationId: input.location_id,
        actor,
        newValues: {
          settlement_number: settlementNumber,
          sold, employee_profit: empProfit, payment,
          received, still_owed: stillToday,
          shop_profit: shopProfit, expenses: expenseTotal,
        },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_counter_day',
        idempotencyKey: `counter_day:${settlementId}`,
        payload: { settlement_id: settlementId, location_id: input.location_id },
      },
      targetDb
    )

    // what today's goods cost is no longer owed — settle it against the
    // transfers that brought them, oldest first. Without this the counter would
    // be charged once for the day and again on the day it handed the money over.
    const settled = await settleOnAccount(
      { location_id: input.location_id, amount: loadedUsed, reference_id: settlementId, created_at: now },
      targetDb
    )

    const after = await counterStock(input.location_id, targetDb)
    return {
      settlement_id: settlementId,
      settlement_number: settlementNumber,
      sold_amount: sold,
      employee_profit: empProfit,
      payment,
      received_today: received,
      still_owed: stillToday,
      expenses: expenseTotal,
      counter_net: money(empProfit - expenseTotal),
      counter_inventory_used: loadedUsed,
      actual_inventory_used: trueUsed,
      shop_profit: shopProfit,
      estimated_pieces: departments.reduce((n, d) => n + d.qty, 0),
      settled_against_transfers: settled.settled,
      counter_inventory_left: after.loaded,
      actual_inventory_left: after.actual,
      departments,
    }
  })
}

/** Cash account for a counter's expense — falls back to the counter's drawer. */
async function resolvePaymentAccountForCounter(
  locationId: string,
  method: 'cash' | 'upi' | 'bank_transfer',
  targetDb: SraCarpetsDatabase
): Promise<string> {
  if (method === 'cash') return resolveCashAccount(locationId, targetDb)
  if (method === 'upi') return resolveUpiAccount(locationId, targetDb)
  return (await targetDb.locations.get(locationId))?.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN
}
