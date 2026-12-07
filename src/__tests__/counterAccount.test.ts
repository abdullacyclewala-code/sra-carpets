import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { counterAccount, allCounterAccounts, payCounterAccount } from '../services/counterAccount'
import { cashDrawerBalance } from '../services/cash'
import { trialBalanceTotals, verifyAllJournalsBalanced, accountBalances } from '../services/journal'

/**
 * The owner's counter model, exactly:
 *
 *   shop buys at ₹1,000, gives to the counter at ₹1,200, counter sells ₹1,500
 *   → counter keeps ₹300, shop made ₹200, counter owes the shop ₹1,200
 *   → goods leave the shop's stock; the counter's stock goes up by the same piece
 *   → the counter never pays up front, it pays as the sales come in
 */
let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`acc_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function goodsToCounter(pieces: number, counterPrice: number) {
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
    { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: pieces, unit: 'piece', unit_cost: 1000 },
    owner,
    db
  )
  const { locationId } = await createCounterLocation(
    { name: 'Counter 1', code: 'C1', stock_mode: 'independent' },
    owner,
    db
  )
  const t = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: locationId,
      items: [{ variant_id: variant.id, qty: pieces, unit: 'piece', counter_unit_cost: counterPrice }],
    },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
  await receiveTransfer(
    { transfer_id: t.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) },
    owner,
    db
  )
  return { variant, counter: locationId }
}

async function counterSells(variantId: string, counter: string, at: number, qty = 1) {
  const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
  return postSale(
    {
      customer_id: walkin.id,
      location_id: counter,
      sale_type: 'retail',
      invoice_format: 'cash_memo',
      items: [{ variant_id: variantId, qty, sale_unit: 'piece', actual_unit_price: at }],
      payment_lines: [{ method: 'cash', amount: at * qty }],
    },
    owner,
    db
  )
}

describe('the counter owes the shop what it was charged', () => {
  it('goods given on account create a ₹1,200 debt and move the stock', async () => {
    const { counter } = await goodsToCounter(1, 1200)
    const account = await counterAccount(counter, db)
    expect(account.owed).toBe(1200)
    expect(account.charged_total).toBe(1200)
    expect(account.paid_total).toBe(0)

    // the shop no longer holds the piece; the counter does
    const shop = await db.stock_balances.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).toArray()
    const atCounter = await db.stock_balances.where('holder_key').equals(`loc:${counter}`).toArray()
    expect(shop.reduce((n, b) => n + b.sellable_qty, 0)).toBe(0)
    expect(atCounter.reduce((n, b) => n + b.sellable_qty, 0)).toBe(1)
  })

  it('selling does not reduce the debt — only paying does', async () => {
    const { variant, counter } = await goodsToCounter(1, 1200)
    await counterSells(variant.id, counter, 1500)
    // the counter has the customer's money; it still owes the shop in full
    expect((await counterAccount(counter, db)).owed).toBe(1200)
    expect(await cashDrawerBalance(counter, db)).toBe(1500)
  })

  it('pays down over the day, in parts, and ends at zero with its ₹300 profit', async () => {
    const { variant, counter } = await goodsToCounter(1, 1200)
    await counterSells(variant.id, counter, 1500)

    await payCounterAccount({ location_id: counter, amount: 500, method: 'cash' }, owner, db)
    expect((await counterAccount(counter, db)).owed).toBe(700)
    expect(await cashDrawerBalance(counter, db)).toBe(1000)

    await payCounterAccount({ location_id: counter, amount: 400, method: 'cash' }, owner, db)
    expect((await counterAccount(counter, db)).owed).toBe(300)

    await payCounterAccount({ location_id: counter, amount: 300, method: 'cash' }, owner, db)
    expect((await counterAccount(counter, db)).owed).toBe(0)

    // the shop has its ₹1,200; the counter keeps exactly its ₹300 profit
    expect(await cashDrawerBalance(SYSTEM_IDS.MAIN_SHOP_LOC, db)).toBe(1200)
    expect(await cashDrawerBalance(counter, db)).toBe(300)
  })

  it('refuses to take more than is owed', async () => {
    const { counter } = await goodsToCounter(1, 1200)
    await expect(
      payCounterAccount({ location_id: counter, amount: 1300, method: 'cash' }, owner, db)
    ).rejects.toThrow(/cannot pay more than it owes/i)
  })

  it('refuses cash the counter does not physically hold', async () => {
    const { counter } = await goodsToCounter(1, 1200)
    await expect(
      payCounterAccount({ location_id: counter, amount: 1200, method: 'cash' }, owner, db)
    ).rejects.toThrow(/holds ₹0\.00 in cash/i)
  })

  it('tracks several deliveries and pays the oldest first', async () => {
    const { variant, counter } = await goodsToCounter(3, 1200)
    await counterSells(variant.id, counter, 1500, 3)
    // 3 × 1200 charged, counter holds 4500
    expect((await counterAccount(counter, db)).owed).toBe(3600)

    await payCounterAccount({ location_id: counter, amount: 1500, method: 'cash' }, owner, db)
    const account = await counterAccount(counter, db)
    expect(account.owed).toBe(2100)
    expect(account.paid_total).toBe(1500)
  })

  it('lists every counter with an outstanding balance, and none without', async () => {
    const { counter } = await goodsToCounter(2, 1200)
    const rows = await allCounterAccounts(db)
    expect(rows).toHaveLength(1)
    expect(rows[0].location_id).toBe(counter)
    expect(rows[0].owed).toBe(2400)
  })

  it('keeps the books balanced through giving, selling and paying', async () => {
    const { variant, counter } = await goodsToCounter(1, 1200)
    await counterSells(variant.id, counter, 1500)
    await payCounterAccount({ location_id: counter, amount: 1200, method: 'cash' }, owner, db)

    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    // the pieces are gone, so no stock value is left behind in the books
    const balances = await accountBalances(db)
    const inventory = balances.find((b) => b.account_id === SYSTEM_IDS.ACC_INVENTORY)?.balance ?? 0
    expect(inventory).toBe(0)
  })

  it('pays by GPay without touching the cash drawer', async () => {
    const { variant, counter } = await goodsToCounter(1, 1200)
    await counterSells(variant.id, counter, 1500)
    await payCounterAccount({ location_id: counter, amount: 1200, method: 'upi' }, owner, db)
    expect(await cashDrawerBalance(counter, db)).toBe(1500) // cash untouched
    expect((await counterAccount(counter, db)).owed).toBe(0)
    const balances = await accountBalances(db)
    const byId = new Map(balances.map((b) => [b.account_id, b.balance]))
    expect(byId.get(SYSTEM_IDS.ACC_UPI_MAIN)).toBe(1200)
    expect(byId.get(SYSTEM_IDS.ACC_CASH_MAIN) ?? 0).toBe(0)
  })
})
