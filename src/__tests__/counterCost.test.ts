import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { postOpeningBalances, openingBalanceStatus } from '../services/opening'
import { accountBalances, trialBalanceTotals, verifyAllJournalsBalanced } from '../services/journal'

/**
 * The retail counter buys from the shop at a price that already contains the
 * shop's margin. These tests prove the money is split exactly: the shop's
 * profit is locked in at dispatch, the counter's own profit is measured
 * against the price it paid, and nothing is counted twice.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`countercost_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function productAt(cost: number, qty: number) {
  const { variants } = await createProduct(
    {
      name: 'Test Rug',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        {
          size_input: '2x3',
          base_unit: 'piece',
          default_sale_unit: 'piece',
          retail_price: 1800,
          wholesale_price: 1200,
        },
      ],
    },
    owner,
    db
  )
  const variant = variants[0]
  await postOpeningStock(
    { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece', unit_cost: cost },
    owner,
    db
  )
  return variant
}

async function sendToCounter(variantId: string, qty: number, counterPrice: number | null) {
  const { locationId } = await createCounterLocation(
    { name: 'Front Stall', code: 'FS-1', stock_mode: 'independent' },
    owner,
    db
  )
  const transfer = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: locationId,
      items: [{ variant_id: variantId, qty, unit: 'piece', counter_unit_cost: counterPrice }],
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
  return { counter: locationId, transfer }
}

describe('counter cost carries the shop margin', () => {
  it('lands at the counter at the price the owner charged, not the shop cost', async () => {
    const variant = await productAt(1000, 10)
    const { counter } = await sendToCounter(variant.id, 5, 1250)

    const lots = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${counter}` })
      .toArray()
    expect(lots).toHaveLength(1)
    expect(lots[0].unit_cost).toBe(1250)
    // the shop's own cost is remembered on the transfer line for the owner
    const line = (await db.stock_transfer_items.toArray())[0]
    expect(line.unit_cost_snapshot).toBe(1000)
    expect(line.counter_unit_cost).toBe(1250)
  })

  it('a counter sale reports profit against what the counter paid', async () => {
    const variant = await productAt(1000, 10)
    const { counter } = await sendToCounter(variant.id, 5, 1250)

    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 1, sale_unit: 'piece', actual_unit_price: 1800 }],
        payment_lines: [{ method: 'cash', amount: 1800 }],
      },
      owner,
      db
    )

    // counter profit = 1800 − 1250, never 1800 − 1000
    expect(sale.total_cogs).toBe(1250)
    expect(sale.gross_profit).toBe(550)
  })

  it('refuses a counter price below what the goods cost the shop', async () => {
    const variant = await productAt(1000, 10)
    const { locationId } = await createCounterLocation(
      { name: 'Front Stall', code: 'FS-1', stock_mode: 'independent' },
      owner,
      db
    )
    await expect(
      dispatchTransfer(
        {
          from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          to_location_id: locationId,
          items: [{ variant_id: variant.id, qty: 2, unit: 'piece', counter_unit_cost: 900 }],
        },
        owner,
        db
      )
    ).rejects.toThrow(/below what this item cost the shop/)
  })

  it('sends at the shop cost when no counter price is given', async () => {
    const variant = await productAt(1000, 10)
    const { counter } = await sendToCounter(variant.id, 4, null)
    const lots = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${counter}` })
      .toArray()
    expect(lots[0].unit_cost).toBe(1000)
  })

  it('keeps every journal balanced across shop and counter', async () => {
    const variant = await productAt(1000, 10)
    const { counter } = await sendToCounter(variant.id, 5, 1250)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 2, sale_unit: 'piece', actual_unit_price: 1800 }],
        payment_lines: [{ method: 'cash', amount: 3600 }],
      },
      owner,
      db
    )
    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    expect(check.offenders).toEqual([])
    const tb = await trialBalanceTotals(db)
    expect(Math.abs(tb.debit - tb.credit)).toBeLessThan(0.005)
  })
})

describe('opening balances', () => {
  it('posts cash, GPay, stock and dues as one balanced entry', async () => {
    const result = await postOpeningBalances(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        closing_stock_value: 50000,
        cash_in_hand: 12000,
        upi_balance: 8000,
        bank_balance: 0,
        receivable_total: 5000,
        payable_total: 15000,
      },
      owner,
      db
    )

    // capital = everything held, less everything owed
    expect(result.totals.equity).toBe(60000)
    expect(result.journal_number).toBeTruthy()

    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    expect(check.offenders).toEqual([])
    const tb = await trialBalanceTotals(db)
    expect(Math.abs(tb.debit - tb.credit)).toBeLessThan(0.005)

    // the balances really show up in the live position
    const balances = await accountBalances(db)
    const byId = new Map(balances.map((b) => [b.account_id, b.balance]))
    expect(byId.get(SYSTEM_IDS.ACC_CASH_MAIN)).toBe(12000)
    expect(byId.get(SYSTEM_IDS.ACC_UPI_MAIN)).toBe(8000)
    expect(byId.get(SYSTEM_IDS.ACC_INVENTORY)).toBe(50000)
  })

  it('refuses to run twice — a second opening would double the cash', async () => {
    await postOpeningBalances(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        closing_stock_value: 0,
        cash_in_hand: 1000,
        upi_balance: 0,
        bank_balance: 0,
        receivable_total: 0,
        payable_total: 0,
      },
      owner,
      db
    )
    await expect(
      postOpeningBalances(
        {
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          closing_stock_value: 0,
          cash_in_hand: 1000,
          upi_balance: 0,
          bank_balance: 0,
          receivable_total: 0,
          payable_total: 0,
        },
        owner,
        db
      )
    ).rejects.toThrow(/already been set/)
  })

  it('refuses when the listed goods do not match the stated stock value', async () => {
    const variant = await productAt(1000, 5)
    await expect(
      postOpeningBalances(
        {
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          closing_stock_value: 99999,
          cash_in_hand: 0,
          upi_balance: 0,
          bank_balance: 0,
          receivable_total: 0,
          payable_total: 0,
          stock_lines: [{ variant_id: variant.id, qty: 5, unit: 'piece', unit_cost: 1000 }],
        },
        owner,
        db
      )
    ).rejects.toThrow(/not counted twice/)
  })

  it('creates real stock the counter can sell when goods are listed', async () => {
    const variant = await productAt(1000, 1) // bootstrap stock not needed for this check
    await db.stock_lots.clear()
    await db.stock_balances.clear()

    await postOpeningBalances(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        closing_stock_value: 0,
        cash_in_hand: 0,
        upi_balance: 0,
        bank_balance: 0,
        receivable_total: 0,
        payable_total: 0,
        stock_lines: [{ variant_id: variant.id, qty: 7, unit: 'piece', unit_cost: 1000 }],
      },
      owner,
      db
    )

    const balance = await db.stock_balances
      .where({ variant_id: variant.id, holder_key: `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}` })
      .first()
    expect(balance?.sellable_qty).toBe(7)

    // and the goods can actually be billed
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 1, sale_unit: 'piece', actual_unit_price: 1800 }],
        payment_lines: [{ method: 'cash', amount: 1800 }],
      },
      owner,
      db
    )
    expect(sale.gross_profit).toBe(800)
  })

  it('refuses when the shop would open with negative capital', async () => {
    await expect(
      postOpeningBalances(
        {
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          closing_stock_value: 0,
          cash_in_hand: 1000,
          upi_balance: 0,
          bank_balance: 0,
          receivable_total: 0,
          payable_total: 50000,
        },
        owner,
        db
      )
    ).rejects.toThrow(/negative capital/)
  })

  it('is owned by the owner alone', async () => {
    const employee: StaffMember = {
      ...owner,
      id: 'employee-1',
      role: 'employee',
      full_name: 'Counter Boy',
    }
    await expect(
      postOpeningBalances(
        {
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          closing_stock_value: 0,
          cash_in_hand: 100,
          upi_balance: 0,
          bank_balance: 0,
          receivable_total: 0,
          payable_total: 0,
        },
        employee,
        db
      )
    ).rejects.toThrow(/Only the owner/)
  })

  it('reports its own status so the screen cannot be run twice by accident', async () => {
    expect((await openingBalanceStatus(db)).posted).toBe(false)
    await postOpeningBalances(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        closing_stock_value: 0,
        cash_in_hand: 2500,
        upi_balance: 0,
        bank_balance: 0,
        receivable_total: 0,
        payable_total: 0,
      },
      owner,
      db
    )
    const after = await openingBalanceStatus(db)
    expect(after.posted).toBe(true)
    expect(after.equity).toBe(2500)
  })
})

describe('two costs: what you paid vs what the counter pays', () => {
  it('records the real purchase cost and the counter price separately', async () => {
    // the owner buys a rug for 2000 and charges the counter 2400
    const variant = await productAt(2000, 10)
    const { counter, transfer } = await sendToCounter(variant.id, 6, 2400)

    const line = (await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray())[0]
    expect(line.unit_cost_snapshot).toBe(2000) // what the shop paid
    expect(line.counter_unit_cost).toBe(2400) // what the counter is charged

    // the goods sit at the counter valued at the price it paid
    const counterLot = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${counter}` })
      .first()
    expect(counterLot?.unit_cost).toBe(2400)

    // and the shop keeps its own cost on its remaining stock
    const shopLot = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}` })
      .first()
    expect(shopLot?.unit_cost).toBe(2000)
  })

  it('the counter margin is 400 a piece, and the shop cost stays unaltered', async () => {
    const variant = await productAt(2000, 10)
    const { counter } = await sendToCounter(variant.id, 6, 2400)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!

    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 2, sale_unit: 'piece', actual_unit_price: 3000 }],
        payment_lines: [{ method: 'cash', amount: 6000 }],
      },
      owner,
      db
    )

    // 2 pieces sold at 3000 = 6000, cost to the counter 2400 each = 4800
    expect(sale.total_cogs).toBe(4800)
    expect(sale.gross_profit).toBe(1200) // 2 × (3000 − 2400)

    // the shop's own profit on the transfer (400 × 2) never touches this bill
    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    const tb = await trialBalanceTotals(db)
    expect(Math.abs(tb.debit - tb.credit)).toBeLessThan(0.005)
  })

  it('the shop ends up whole: it paid 2000, the counter owes it 2400 a piece', async () => {
    const variant = await productAt(2000, 6)
    const { counter } = await sendToCounter(variant.id, 6, 2400)

    // counter value on hand must use the counter's price, not the shop's
    const lots = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${counter}` })
      .toArray()
    const counterValue = lots.reduce((n, l) => n + l.remaining_qty * (l.unit_cost ?? 0), 0)
    expect(counterValue).toBe(14400) // 6 × 2400
  })
})

describe('stock layers move with the goods', () => {
  it('sending goods to a counter empties them out of the shop', async () => {
    // BUG THIS GUARDS: dispatch moved the balance but left the shop's stock
    // layer untouched, so the same pieces were counted at the shop and at the
    // counter. Stock valuation and slow-moving reports then overstated by the
    // whole quantity that had been sent out.
    const variant = await productAt(1000, 10)
    const shopHolder = `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`

    const before = await db.stock_lots.where('holder_key').equals(shopHolder).toArray()
    expect(before.reduce((n, l) => n + l.remaining_qty, 0)).toBe(10)

    const { counter } = await sendToCounter(variant.id, 5, 1250)

    const after = await db.stock_lots.where('holder_key').equals(shopHolder).toArray()
    expect(after.reduce((n, l) => n + l.remaining_qty, 0)).toBe(5)

    const counterLots = await db.stock_lots
      .where({ variant_id: variant.id, holder_key: `loc:${counter}` })
      .toArray()
    expect(counterLots.reduce((n, l) => n + l.remaining_qty, 0)).toBe(5)

    // the two ends together hold exactly what the shop started with
    expect(after.reduce((n, l) => n + l.remaining_qty, 0) + 5).toBe(10)

    // and their values use each side's own cost
    expect(after[0].unit_cost).toBe(1000)
    expect(counterLots[0].unit_cost).toBe(1250)
  })

  it('a sale at the counter does not eat the shop stock', async () => {
    const variant = await productAt(1000, 10)
    const { counter } = await sendToCounter(variant.id, 5, 1250)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!

    await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 2, sale_unit: 'piece', actual_unit_price: 1800 }],
        payment_lines: [{ method: 'cash', amount: 3600 }],
      },
      owner,
      db
    )

    const shop = await db.stock_lots.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).toArray()
    const atCounter = await db.stock_lots.where('holder_key').equals(`loc:${counter}`).toArray()
    expect(shop.reduce((n, l) => n + l.remaining_qty, 0)).toBe(5)
    expect(atCounter.reduce((n, l) => n + l.remaining_qty, 0)).toBe(3)
  })
})
