import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { dashboardMetrics, todayRange } from '../services/reports'
import { accountBalances, trialBalanceTotals, verifyAllJournalsBalanced } from '../services/journal'
import { recordCounterDayPayment, cashDrawerBalance } from '../services/cash'

/**
 * The owner's own arithmetic, which the app must reproduce exactly:
 *
 *   bought at ₹1,000 → given to the counter at ₹1,200 → sold for ₹1,500
 *   counter profit ₹300 · shop profit ₹200 · total ₹500
 *   the counter pays the shop daily, out of the money it collected.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`margin_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function shopSends(qty: number, counterPrice: number | null) {
  const { variants } = await createProduct(
    {
      name: 'Rug',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        { size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1500 },
      ],
    },
    owner,
    db
  )
  const variant = variants[0]
  await postOpeningStock(
    {
      variant_id: variant.id,
      location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      qty: 5,
      unit: 'piece',
      unit_cost: 1000,
    },
    owner,
    db
  )
  const { locationId } = await createCounterLocation(
    { name: 'Dadar', code: 'DD', stock_mode: 'independent' },
    owner,
    db
  )
  const transfer = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: locationId,
      items: [{ variant_id: variant.id, qty, unit: 'piece', counter_unit_cost: counterPrice }],
    },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
  await receiveTransfer(
    {
      transfer_id: transfer.id,
      lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })),
    },
    owner,
    db
  )
  return { variant, counter: locationId, transfer }
}

async function counterSells(variantId: string, counter: string, at: number) {
  const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
  const { sale } = await postSale(
    {
      customer_id: walkin.id,
      location_id: counter,
      sale_type: 'retail',
      invoice_format: 'cash_memo',
      items: [{ variant_id: variantId, qty: 1, sale_unit: 'piece', actual_unit_price: at }],
      payment_lines: [{ method: 'cash', amount: at }],
    },
    owner,
    db
  )
  return sale
}

describe("the shop's margin on counter goods is real profit", () => {
  it('1000 cost, 1200 to the counter, 1500 sale — 300 + 200 = 500 total', async () => {
    const { variant, counter } = await shopSends(1, 1200)
    const sale = await counterSells(variant.id, counter, 1500)

    // the counter's own slice is measured against what it was charged
    expect(sale.total_cogs).toBe(1200)
    expect(sale.gross_profit).toBe(300)

    // the shop's slice is REPORTED the day the goods leave, but it is not
    // profit until the counter pays: the simplified counter earns its
    // percentage on the money received, never on the dispatch
    const metrics = await dashboardMetrics(todayRange(), db)
    expect(metrics.counter_margin).toBe(200)
    expect(metrics.gross_profit).toBe(300)
  })

  it('nothing is invented when goods go to a counter at cost', async () => {
    const { variant, counter } = await shopSends(1, null)
    await counterSells(variant.id, counter, 1500)
    const metrics = await dashboardMetrics(todayRange(), db)
    // no margin was charged, so none is claimed. The counter's sale still
    // carries its own profit, which the books record as a normal sale.
    expect(metrics.counter_margin).toBe(0)
    expect(metrics.gross_profit).toBe(500)
  })

  it('the margin is the stated figure, not a recomputation that drifts', async () => {
    const { transfer } = await shopSends(2, 1250)
    const lines = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
    // 2 × 1000 cost, 2 × 1250 charged → a recorded 500 margin
    expect(lines[0].shop_cost_total).toBe(2000)
    expect(lines[0].counter_total).toBe(2500)
    const metrics = await dashboardMetrics(todayRange(), db)
    expect(metrics.counter_margin).toBe(500)
  })

  it('keeps inventory equal to the goods actually on hand, and the books balanced', async () => {
    const { variant, counter } = await shopSends(1, 1200)
    await counterSells(variant.id, counter, 1500)

    const lots = await db.stock_lots.toArray()
    const lotValue = lots.reduce(
      (n, l) => n + l.remaining_qty * (l.landed_unit_cost ?? l.unit_cost ?? 0),
      0
    )
    const balances = await accountBalances(db)
    const byId = new Map(balances.map((b) => [b.account_id, b.balance]))
    // one of the five pieces left the shop and was revalued to 1250 at the
    // counter; the rest stay at the 1000 they cost → 4000 + 1250 = 5250?
    // No: the piece itself was sold, so only its 250 uplift was ever booked.
    // Four pieces remain at 1000 = 4000, and the uplift on the sold piece has
    // become profit already. The ledger must agree with the shelf exactly.
    expect(lotValue).toBe(4000)
    expect(byId.get(SYSTEM_IDS.ACC_INVENTORY)).toBe(4000)

    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
  })

  it('refuses a counter price below shop cost, so a loss cannot be hidden', async () => {
    // the app blocks this outright rather than quietly booking a loss — the
    // owner is told to raise the price or send at cost
    await expect(shopSends(1, 900)).rejects.toThrow(/below what this item cost the shop/i)
  })
})

describe('the counter pays the shop daily', () => {
  it('moves cash and GPay from the counter to the shop, both recorded', async () => {
    const { variant, counter } = await shopSends(2, 1200)
    await counterSells(variant.id, counter, 1500)
    await counterSells(variant.id, counter, 1500)

    const counterCashBefore = await cashDrawerBalance(counter, db)
    expect(counterCashBefore).toBe(3000)

    await recordCounterDayPayment(
      { location_id: counter, cash_amount: 2000, upi_amount: 1000 },
      owner,
      db
    )

    // the counter's drawer really dropped, and the shop's drawer really rose
    expect(await cashDrawerBalance(counter, db)).toBe(1000)
    expect(await cashDrawerBalance(SYSTEM_IDS.MAIN_SHOP_LOC, db)).toBe(2000)

    const balances = await accountBalances(db)
    const byId = new Map(balances.map((b) => [b.account_id, b.balance]))
    expect(byId.get(SYSTEM_IDS.ACC_CASH_MAIN)).toBe(2000)
    expect(byId.get(SYSTEM_IDS.ACC_UPI_MAIN)).toBe(1000)

    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
  })

  it('refuses to hand over more cash than the counter actually holds', async () => {
    const { counter } = await shopSends(1, 1200)
    await expect(
      recordCounterDayPayment({ location_id: counter, cash_amount: 9999 }, owner, db)
    ).rejects.toThrow(/holds ₹0\.00 in cash/i)
  })

  it('will not let the shop pay itself', async () => {
    await expect(
      recordCounterDayPayment(
        { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, cash_amount: 100 },
        owner,
        db
      )
    ).rejects.toThrow(/pick a counter/i)
  })
})
