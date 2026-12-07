import type { StaffMember, StockTransfer, StockTransferItem } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { postJournal } from './journal'
import { cashDrawerBalance, resolveCashAccount, resolveUpiAccount } from './cash'
import { writeAudit } from './audit'

/**
 * What a counter owes the shop.
 *
 * Goods leave the shop on the counter's account and are paid for as the counter
 * sells — never cash up front. So there is a real running balance per counter:
 *
 *   gave goods at ₹1,200  → counter owes ₹1,200 (shop's stock is down, its
 *                           profit of ₹200 is already booked)
 *   sold for ₹1,500       → counter keeps ₹300, still owes ₹1,200
 *   paid ₹500 tonight     → owes ₹700
 *   paid ₹500 in the day  → owes ₹200
 *
 * Nothing here invents money. The balance is exactly what was charged on the
 * transfer lines minus what has actually been paid against them.
 */

export interface CounterAccount {
  location_id: string
  counter_name: string
  /** charged for goods still not paid for */
  owed: number
  /** charged for goods it still holds (returns taken off) */
  charged_total: number
  /** everything ever priced onto it, before returns */
  charged_sent_total: number
  /** ever paid back */
  paid_total: number
  /** the shop's own profit on goods still with the counter — withdrawn on returns */
  shop_margin: number
  /** goods given but not a single rupee paid against them yet */
  unpaid_lines: number
}

/** Everything the shop has charged one counter, line by line. */
async function counterTransferLines(
  locationId: string,
  targetDb: SraCarpetsDatabase
): Promise<Array<{ transfer: StockTransfer; line: StockTransferItem; returnedQty: number }>> {
  const transfers = await targetDb.stock_transfers
    .where('to_location_id')
    .equals(locationId)
    .toArray()

  // goods this counter sent back to the shop, waiting to be signed for back home.
  // A returned piece is not the counter's to pay for any more.
  const outbound = await targetDb.stock_transfers
    .where('from_location_id')
    .equals(locationId)
    .toArray()
  const backToShop = outbound.filter(
    (t) =>
      t.status !== 'cancelled' &&
      t.status !== 'draft' &&
      (t.status === 'in_transit' || t.status === 'received' || t.status === 'discrepancy_review')
  )
  const returnedByVariant = new Map<string, number>()
  for (const t of backToShop) {
    const lines = await targetDb.stock_transfer_items
      .where('transfer_id')
      .equals(t.id)
      .toArray()
    for (const l of lines) {
      const qty = l.received_qty ?? l.sent_qty
      if (!(qty > 0.0005)) continue
      // only returns of the same goods the shop had charged for
      if (l.counter_unit_cost !== null && l.counter_unit_cost !== undefined) continue
      returnedByVariant.set(l.variant_id, money((returnedByVariant.get(l.variant_id) ?? 0) + qty))
    }
  }

  const rows: Array<{ transfer: StockTransfer; line: StockTransferItem; returnedQty: number }> = []
  for (const transfer of transfers) {
    if (transfer.status === 'cancelled' || transfer.status === 'draft') continue
    const lines = await targetDb.stock_transfer_items
      .where('transfer_id')
      .equals(transfer.id)
      .toArray()
    for (const line of lines) {
      // only lines the owner actually priced for the counter are a debt;
      // goods moved between two of the owner's own shelves are not
      if (line.counter_unit_cost === null || line.counter_unit_cost === undefined) continue
      const back = returnedByVariant.get(line.variant_id) ?? 0
      if (back > 0.0005) {
        // settle this line's own share of the return, oldest lines first
        const share = Math.min(back, line.sent_qty)
        returnedByVariant.set(line.variant_id, money(back - share))
        rows.push({ transfer, line, returnedQty: share })
      } else {
        rows.push({ transfer, line, returnedQty: 0 })
      }
    }
  }
  return rows
}

function lineTotal(line: StockTransferItem): number {
  return money(line.counter_total ?? money((line.counter_unit_cost ?? 0) * line.sent_qty))
}

/**
 * How much of a line the counter is still answerable for.
 *
 * Goods the shop charged it for, less goods it handed back. Part of an unpaid
 * line can go back — 10 pieces charged, 3 returned, 7 sold — so the return
 * share is worked out against the line's own weight, whether or not the return
 * transfer carried a price of its own.
 */
function openQtyOf(line: StockTransferItem, returnedQty: number): number {
  if (!(returnedQty > 0.0005)) return line.sent_qty
  return Math.max(0, line.sent_qty - returnedQty)
}

/** How much one counter owes right now, and how much it has ever paid. */
export async function counterAccount(
  locationId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<CounterAccount> {
  const counter = await targetDb.locations.get(locationId)
  if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
  const rows = await counterTransferLines(locationId, targetDb)
  let charged = 0
  let paid = 0
  let unpaidLines = 0
  let chargedTotalSent = 0
  let shopMargin = 0
  for (const { line, returnedQty } of rows) {
    const total = lineTotal(line)
    const unit = line.counter_unit_cost ?? 0
    // the bit still with the counter is what it still owes for
    const openQty = openQtyOf(line, returnedQty)
    const openTotal = money(unit * openQty)
    if (line.sent_qty > 0.0005) {
      const unitShopCost = money((line.shop_cost_total ?? 0) / line.sent_qty)
      shopMargin = money(shopMargin + money(unit - unitShopCost) * openQty)
    }
    const linePaid = money(Math.min(line.paid_total ?? 0, openTotal))
    charged = money(charged + openTotal)
    paid = money(paid + linePaid)
    if (linePaid + 0.004 < openTotal) unpaidLines++
    chargedTotalSent = money(chargedTotalSent + total)
  }
  return {
    location_id: locationId,
    counter_name: counter.name,
    owed: money(charged - paid),
    charged_total: charged,
    charged_sent_total: chargedTotalSent,
    paid_total: paid,
    shop_margin: money(shopMargin),
    unpaid_lines: unpaidLines,
  }
}

/**
 * The goods a counter settled through a daily amount — no product, no quantity.
 * These come off what it owes before any manually priced transfer line is
 * touched, so a day is never counted twice.
 */
export async function settleOnAccount(
  params: { location_id: string; amount: number; reference_id: string; created_at: string },
  targetDb: SraCarpetsDatabase = db
): Promise<{ settled: number; unpaid_left: number }> {
  const amount = money(params.amount)
  if (!(amount > 0)) return { settled: 0, unpaid_left: 0 }
  const rows = (await counterTransferLines(params.location_id, targetDb)).sort((a, b) =>
    (a.transfer.dispatched_at ?? a.transfer.created_at) < (b.transfer.dispatched_at ?? b.transfer.created_at) ? -1 : 1
  )
  let remaining = amount
  for (const { line, returnedQty } of rows) {
    if (remaining <= 0.004) break
    const openTotal = money((line.counter_unit_cost ?? 0) * openQtyOf(line, returnedQty))
    const alreadyPaid = money(Math.min(line.paid_total ?? 0, openTotal))
    const dueOnLine = money(openTotal - alreadyPaid)
    if (dueOnLine <= 0.004) continue
    const take = money(Math.min(dueOnLine, remaining))
    await targetDb.stock_transfer_items.put({ ...line, paid_total: money(alreadyPaid + take) })
    remaining = money(remaining - take)
  }
  return { settled: money(amount - remaining), unpaid_left: money(remaining) }
}

/** Every counter at once, for the list screen. */
export async function allCounterAccounts(
  targetDb: SraCarpetsDatabase = db
): Promise<CounterAccount[]> {
  const counters = await targetDb.locations
    .filter((l) => l.is_active && l.location_type === 'counter')
    .toArray()
  const out: CounterAccount[] = []
  for (const c of counters) out.push(await counterAccount(c.id, targetDb))
  return out.filter((a) => a.charged_total > 0.004 || a.owed > 0.004)
}

export interface CounterPaymentInput {
  location_id: string
  amount: number
  method: 'cash' | 'upi' | 'bank_transfer'
  notes?: string
  cash_session_id?: string | null
}

/**
 * The counter pays the shop some of what it owes — part of a debt, not a lump
 * guess. The money comes out of the counter's cash/GPay and lands in the
 * shop's, and the oldest unpaid goods are settled first so the balance can
 * never drift from the transfers behind it.
 */
export async function payCounterAccount(
  input: CounterPaymentInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ paid: number; owedBefore: number; owedAfter: number }> {
  if (!(input.amount > 0)) {
    throw new BusinessRuleError('Enter how much the counter is paying.')
  }
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const account = await counterAccount(input.location_id, targetDb)
    if (input.amount > account.owed + 0.004) {
      throw new BusinessRuleError(
        `${account.counter_name} owes ₹${account.owed.toFixed(2)} but you are recording a payment of ` +
          `₹${input.amount.toFixed(2)}. A counter cannot pay more than it owes — check the figure.`
      )
    }

    const fromAccount =
      input.method === 'cash'
        ? await resolveCashAccount(input.location_id, targetDb)
        : input.method === 'upi'
          ? await resolveUpiAccount(input.location_id, targetDb)
          : (await targetDb.locations.get(input.location_id))?.default_bank_account_id ??
            SYSTEM_IDS.ACC_BANK_MAIN
    const toAccount =
      input.method === 'cash'
        ? SYSTEM_IDS.ACC_CASH_MAIN
        : input.method === 'upi'
          ? SYSTEM_IDS.ACC_UPI_MAIN
          : SYSTEM_IDS.ACC_BANK_MAIN

    // cash cannot leave a drawer that does not hold it
    if (input.method === 'cash') {
      const held = await cashDrawerBalance(input.location_id, targetDb)
      if (input.amount > held + 0.004) {
        throw new BusinessRuleError(
          `${account.counter_name} holds ₹${held.toFixed(2)} in cash but you are recording a payment of ` +
            `₹${input.amount.toFixed(2)}. Record a smaller figure, or pay by GPay.`
        )
      }
    }

    const now = nowISO()
    const paymentId = uuid()

    // oldest debt first, so the balance always equals the unpaid lines
    const rows = (await counterTransferLines(input.location_id, targetDb)).sort((a, b) =>
      (a.transfer.dispatched_at ?? a.transfer.created_at) <
      (b.transfer.dispatched_at ?? b.transfer.created_at)
        ? -1
        : 1
    )
    let remaining = money(input.amount)
    for (const { line, returnedQty } of rows) {
      if (remaining <= 0.004) break
      const openTotal = money((line.counter_unit_cost ?? 0) * openQtyOf(line, returnedQty))
      const alreadyPaid = money(Math.min(line.paid_total ?? 0, openTotal))
      const dueOnLine = money(openTotal - alreadyPaid)
      if (dueOnLine <= 0.004) continue
      const take = money(Math.min(dueOnLine, remaining))
      await targetDb.stock_transfer_items.put({
        ...line,
        paid_total: money(alreadyPaid + take),
      })
      remaining = money(remaining - take)
    }

    await targetDb.cash_movements.put({
      id: uuid(),
      cash_session_id: input.cash_session_id ?? null,
      location_id: input.location_id,
      account_id: fromAccount,
      direction: 'out',
      amount: money(input.amount),
      movement_reason: input.method === 'cash' ? 'handover' : 'collection',
      reference_id: paymentId,
      created_by: actor.id,
      created_at: now,
    })
    await targetDb.cash_movements.put({
      id: uuid(),
      cash_session_id: null,
      location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      account_id: toAccount,
      direction: 'in',
      amount: money(input.amount),
      movement_reason: input.method === 'cash' ? 'handover' : 'collection',
      reference_id: paymentId,
      created_by: actor.id,
      created_at: now,
    })

    await postJournal(
      {
        reference_type: 'counter_payment',
        reference_id: paymentId,
        location_id: input.location_id,
        description: `${account.counter_name} paid the shop ${
          input.method === 'upi' ? 'by GPay' : input.method === 'cash' ? 'in cash' : 'by bank'
        }`,
        created_by: actor.id,
        lines: [
          { account_id: toAccount, debit: money(input.amount), memo: 'Shop received' },
          { account_id: fromAccount, credit: money(input.amount), memo: `${account.counter_name} paid` },
        ],
      },
      targetDb
    )

    await writeAudit(
      {
        action: 'counter.paid_shop',
        entityType: 'location',
        entityId: input.location_id,
        locationId: input.location_id,
        actor,
        newValues: {
          amount: money(input.amount),
          method: input.method,
          owed_before: account.owed,
          owed_after: money(account.owed - input.amount),
          notes: input.notes,
        },
      },
      targetDb
    )

    return {
      paid: money(input.amount),
      owedBefore: account.owed,
      owedAfter: money(account.owed - input.amount),
    }
  })
}
