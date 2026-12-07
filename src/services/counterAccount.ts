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
  /** ever charged for goods handed over */
  charged_total: number
  /** ever paid back */
  paid_total: number
  /** goods given but not a single rupee paid against them yet */
  unpaid_lines: number
}

/** Everything the shop has charged one counter, line by line. */
async function counterTransferLines(
  locationId: string,
  targetDb: SraCarpetsDatabase
): Promise<Array<{ transfer: StockTransfer; line: StockTransferItem }>> {
  const transfers = await targetDb.stock_transfers
    .where('to_location_id')
    .equals(locationId)
    .toArray()
  const rows: Array<{ transfer: StockTransfer; line: StockTransferItem }> = []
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
      rows.push({ transfer, line })
    }
  }
  return rows
}

function lineTotal(line: StockTransferItem): number {
  return money(line.counter_total ?? money((line.counter_unit_cost ?? 0) * line.sent_qty))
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
  for (const { line } of rows) {
    const total = lineTotal(line)
    const linePaid = money(Math.min(line.paid_total ?? 0, total))
    charged = money(charged + total)
    paid = money(paid + linePaid)
    if (linePaid + 0.004 < total) unpaidLines++
  }
  return {
    location_id: locationId,
    counter_name: counter.name,
    owed: money(charged - paid),
    charged_total: charged,
    paid_total: paid,
    unpaid_lines: unpaidLines,
  }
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
    for (const { line } of rows) {
      if (remaining <= 0.004) break
      const total = lineTotal(line)
      const alreadyPaid = money(Math.min(line.paid_total ?? 0, total))
      const dueOnLine = money(total - alreadyPaid)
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
