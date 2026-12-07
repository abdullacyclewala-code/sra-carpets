import type { StaffMember, StockUnit } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS, getBusinessSettings } from '../db/dexie'
import { uuid, todayISODate } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { postJournal } from './journal'
import { createStockLot, applyBalanceDelta, holderKeyFor, toQty } from './inventory'
import { nextDocumentNumber } from './sequences'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit } from './audit'

/**
 * A shop that has been trading for years does not start with zero. The owner
 * enters what is already on the shelf, what is in the drawer, what is in GPay,
 * and what is owed either way. Everything is dated to the day before trading
 * starts and posted as one balanced opening entry, so the books are correct
 * from the first bill instead of being quietly wrong forever.
 */
export interface OpeningBalanceInput {
  location_id: string
  opening_date?: string
  /** Value of stock already on the shelf, as the owner counts it. */
  closing_stock_value: number
  cash_in_hand: number
  upi_balance: number
  bank_balance: number
  /** What customers already owe the shop. */
  receivable_total: number
  /** What the shop already owes its parties. */
  payable_total: number
  /**
   * Stock entered by hand rather than valued in one figure. Each line becomes
   * a real layer, so the shop can actually sell it later.
   */
  stock_lines?: Array<{
    variant_id: string
    qty: number
    unit: StockUnit
    unit_cost: number
  }>
  notes?: string
}

export interface OpeningBalanceResult {
  entry_id: string | null
  journal_number: string | null
  totals: {
    stock: number
    cash: number
    upi: number
    bank: number
    receivable: number
    payable: number
    equity: number
  }
  stock_layers_created: number
}

const OPENING_REFERENCE = 'opening_balance'

/** Has an opening balance already been posted for this shop? */
export async function openingBalanceStatus(
  targetDb: SraCarpetsDatabase = db
): Promise<{ posted: boolean; posted_at: string | null; equity: number }> {
  const existing = await targetDb.journal_entries
    .where('reference_type')
    .equals(OPENING_REFERENCE)
    .toArray()
  const live = existing.filter((e) => !e.is_reversal)
  if (!live.length) return { posted: false, posted_at: null, equity: 0 }
  const entry = live.sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
  const lines = await targetDb.journal_lines
    .where('journal_entry_id')
    .equals(entry.id)
    .toArray()
  const equity = lines
    .filter((l) => l.account_id === SYSTEM_IDS.ACC_EQUITY)
    .reduce((n, l) => n + (l.credit ?? 0) - (l.debit ?? 0), 0)
  return { posted: true, posted_at: entry.created_at, equity: money(equity) }
}

function assertAmount(label: string, value: number): number {
  if (Number.isNaN(value) || !Number.isFinite(value)) {
    throw new BusinessRuleError(`Enter a valid number for ${label}.`)
  }
  if (value < 0) throw new BusinessRuleError(`${label} cannot be negative.`)
  return money(value)
}

/**
 * Posts the opening position once. Refuses to run twice: a second opening
 * entry would silently double the owner's capital and the shop's cash.
 */
export async function postOpeningBalances(
  input: OpeningBalanceInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<OpeningBalanceResult> {
  if (actor.role !== 'owner') {
    throw new BusinessRuleError('Only the owner can set opening balances.')
  }
  const already = await openingBalanceStatus(targetDb)
  if (already.posted) {
    throw new BusinessRuleError(
      'Opening balances have already been set. Use an adjustment if a figure needs correcting.'
    )
  }

  const location = await targetDb.locations.get(input.location_id)
  if (!location) throw new BusinessRuleError('Choose the shop whose balances you are entering.', 'NOT_FOUND')

  const cash = assertAmount('Cash in hand', input.cash_in_hand)
  const upi = assertAmount('GPay balance', input.upi_balance)
  const bank = assertAmount('Bank balance', input.bank_balance)
  const receivable = assertAmount('What customers owe you', input.receivable_total)
  const payable = assertAmount('What you owe parties', input.payable_total)

  const lines = input.stock_lines ?? []
  for (const line of lines) {
    if (!(line.qty > 0)) {
      throw new BusinessRuleError('Every opening stock line needs a quantity greater than zero.')
    }
    if (!(line.unit_cost >= 0)) {
      throw new BusinessRuleError('Every opening stock line needs a cost price.')
    }
  }

  const lineStockValue = money(lines.reduce((n, l) => n + l.qty * l.unit_cost, 0))
  const statedStock = assertAmount('Closing stock value', input.closing_stock_value)

  // If stock is listed by item, its value is the truth; a separate figure
  // would double-count the same goods.
  if (lines.length && statedStock > 0.004 && Math.abs(statedStock - lineStockValue) > 0.5) {
    throw new BusinessRuleError(
      `The stock you listed is worth ₹${lineStockValue.toFixed(2)} but you entered a closing stock value of ` +
        `₹${statedStock.toFixed(2)}. Use one or the other so the goods are not counted twice.`
    )
  }
  const stockValue = lines.length ? lineStockValue : statedStock

  const totalDebit = money(stockValue + cash + upi + bank + receivable)
  const equity = money(totalDebit - payable)
  if (equity < -0.004) {
    throw new BusinessRuleError(
      `You owe ₹${payable.toFixed(2)} but only hold ₹${totalDebit.toFixed(2)} in goods, cash, GPay and ` +
        'receivables. Check the figures: the shop cannot open with negative capital.'
    )
  }

  const settings = await getBusinessSettings(targetDb)
  const referenceId = uuid()
  const journalNumber = await nextDocumentNumber('JE', settings.invoice_prefix, targetDb)
  const openingDate = input.opening_date ?? todayISODate()

  // 1) real stock layers, so the goods can actually be sold
  let layersCreated = 0
  for (const line of lines) {
    const variant = await targetDb.product_variants.get(line.variant_id)
    if (!variant) continue
    const holder = holderKeyFor({ holderType: 'location', locationId: input.location_id })
    await createStockLot(
      {
        variantId: line.variant_id,
        holderKey: holder,
        holderType: 'location',
        locationId: input.location_id,
        sourceType: 'opening',
        sourceId: referenceId,
        qty: line.qty,
        unitCost: line.unit_cost,
        isProvisional: false,
        receivedAt: openingDate,
      },
      targetDb
    )
    await applyBalanceDelta(
      {
        variantId: line.variant_id,
        holderKey: holder,
        holderType: 'location',
        locationId: input.location_id,
        sellableDelta: toQty(line.qty),
      },
      targetDb
    )
    layersCreated++
  }

  // 2) the balanced opening entry
  const journalLines = []
  if (stockValue > 0.004) {
    journalLines.push({
      account_id: SYSTEM_IDS.ACC_INVENTORY,
      debit: stockValue,
      memo: 'Opening stock on hand',
    })
  }
  if (cash > 0.004) {
    journalLines.push({
      account_id: location.default_cash_account_id ?? SYSTEM_IDS.ACC_CASH_MAIN,
      debit: cash,
      memo: 'Opening cash in hand',
    })
  }
  if (upi > 0.004) {
    journalLines.push({
      account_id: location.default_upi_account_id ?? SYSTEM_IDS.ACC_UPI_MAIN,
      debit: upi,
      memo: 'Opening GPay / UPI balance',
    })
  }
  if (bank > 0.004) {
    journalLines.push({
      account_id: location.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN,
      debit: bank,
      memo: 'Opening bank balance',
    })
  }
  if (receivable > 0.004) {
    journalLines.push({
      account_id: SYSTEM_IDS.ACC_AR,
      debit: receivable,
      memo: 'Customers already owing at opening',
    })
  }
  if (payable > 0.004) {
    journalLines.push({
      account_id: SYSTEM_IDS.ACC_AP,
      credit: payable,
      memo: 'Parties already owed at opening',
    })
  }
  if (equity > 0.004) {
    journalLines.push({
      account_id: SYSTEM_IDS.ACC_EQUITY,
      credit: equity,
      memo: 'Owner capital at opening',
    })
  }

  let entryId: string | null = null
  if (journalLines.length >= 2) {
    const { entry } = await postJournal(
      {
        entry_date: openingDate,
        reference_type: OPENING_REFERENCE,
        reference_id: referenceId,
        location_id: input.location_id,
        description: 'Opening balances',
        lines: journalLines,
        created_by: actor.id,
        invoice_prefix: settings.invoice_prefix,
      },
      targetDb
    )
    entryId = entry.id
  }

  await writeAudit(
    {
      action: 'opening_balances.posted',
      entityType: 'journal_entry',
      entityId: entryId ?? referenceId,
      locationId: input.location_id,
      actor,
      newValues: { stockValue, cash, upi, bank, receivable, payable, equity, journalNumber },
      reason: input.notes,
    },
    targetDb
  )

  return {
    entry_id: entryId,
    journal_number: entryId ? journalNumber : null,
    totals: { stock: stockValue, cash, upi, bank, receivable, payable, equity },
    stock_layers_created: layersCreated,
  }
}
