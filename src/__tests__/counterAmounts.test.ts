import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createCounterLocation, createProduct } from '../services/catalog'
import { postOpeningStock } from '../services/stockOps'
import {
  counterAmounts,
  recordCounterPayment,
  sendValueToCounter,
  setUpCounterValue,
} from '../services/counterAmounts'
import { dashboardMetrics } from '../services/reports'

/**
 * The shop's own workflow, written down once and checked line by line.
 *
 *  1. The counter holds two amounts: what its goods cost the shop, and what
 *     they will sell for. It has no named stock.
 *  2. Goods from the shop push the shop's cost onto the first figure and the
 *     selling value onto the second. The pieces leave the shop. No sale.
 *  3. The counter pays the shop. The money is a SALE, the percentage is PROFIT,
 *     and the counter's two figures fall by the money and by the money less %.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`amt_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function newCounter(name = 'Front Counter') {
  const { locationId } = await createCounterLocation(
    { name, code: name.slice(0, 4).toUpperCase(), stock_mode: 'independent' },
    owner,
    db
  )
  return locationId
}

describe('1. the counter is set up with amounts', () => {
  it('₹1.2 lakh selling becomes ₹1.02 lakh actual at 15%', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 120000 }, owner, db)

    const held = await counterAmounts(counter, db)
    expect(held.selling).toBe(120000)
    expect(held.actual).toBe(102000)
    expect(held.difference).toBe(18000)
  })

  it('the counter shows no named stock anywhere', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 120000 }, owner, db)
    // the only stock_lots in the system are the shop's own
    const lots = await db.stock_lots.toArray()
    expect(lots.filter((l) => l.holder_key === `loc:${counter}`)).toHaveLength(0)
  })
})

describe('2. goods come from the shop', () => {
  it("the shop's cost joins the 1st figure, the selling value the 2nd, and the pieces leave", async () => {
    // shop buys 20 rugs at ₹850
    const { variants } = await createProduct(
      {
        name: 'Rug',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [
          { size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1200 },
        ],
      } as never,
      owner,
      db
    )
    const v = variants[0]
    await postOpeningStock(
      { variant_id: v.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 20, unit: 'piece', unit_cost: 850 },
      owner,
      db
    )
    const shopBefore = (await db.stock_balances.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).first())!

    const counter = await newCounter()
    // send 10 rugs: ₹8,500 cost, ₹10,000 selling
    await sendValueToCounter(
      { location_id: counter, cost_value: 8500, selling_value: 10000 },
      owner,
      db
    )

    const held = await counterAmounts(counter, db)
    expect(held.actual).toBe(8500)
    expect(held.selling).toBe(10000)
    expect(held.difference).toBe(1500)

    // the shop is 10 pieces lighter and nothing was sold
    const shopAfter = (await db.stock_balances.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).first())!
    expect(shopBefore.sellable_qty - shopAfter.sellable_qty).toBe(10)
    const metrics = await dashboardMetrics({ from: '2000-01-01', to: '2999-12-31' } as never, db)
    expect(metrics.net_sales).toBe(0)
    expect(metrics.gross_profit).toBe(0)
  })

  it('refuses to send more value than the shop is holding', async () => {
    const counter = await newCounter()
    await expect(
      sendValueToCounter({ location_id: counter, cost_value: 500000, selling_value: 600000 }, owner, db)
    ).rejects.toThrow(/holds/i)
  })
})

describe('3. the counter pays the shop', () => {
  it('₹1,000 → sale ₹1,000, profit ₹150, counter selling −1,000, counter actual −850', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 10000 }, owner, db)
    // 10,000 selling / 8,500 actual

    const r = await recordCounterPayment(
      { location_id: counter, received: 1000, profit_pct: 0.15 },
      owner,
      db
    )

    // the payment itself
    expect(r.received).toBe(1000)
    expect(r.profit).toBe(150)
    expect(r.actual_cost).toBe(850)

    // the counter's two figures
    const held = await counterAmounts(counter, db)
    expect(held.selling).toBe(9000) // 10,000 − 1,000
    expect(held.actual).toBe(7650) // 8,500 − 850

    // the shop's books
    const m = await dashboardMetrics({ from: '2000-01-01', to: '2999-12-31' } as never, db)
    expect(m.net_sales).toBe(1000)
    expect(m.gross_profit).toBe(150)
  })

  it('three payments in a row each take their own slice', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 10000 }, owner, db)

    for (let i = 0; i < 3; i++) {
      await recordCounterPayment({ location_id: counter, received: 1000, profit_pct: 0.15 }, owner, db)
    }

    const held = await counterAmounts(counter, db)
    expect(held.selling).toBe(7000)
    expect(held.actual).toBe(5950) // 8,500 − 3 × 850

    const m = await dashboardMetrics({ from: '2000-01-01', to: '2999-12-31' } as never, db)
    expect(m.net_sales).toBe(3000)
    expect(m.gross_profit).toBe(450) // 3 × 150
  })

  it('refuses a payment bigger than the counter is holding', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 1000 }, owner, db)
    await expect(
      recordCounterPayment({ location_id: counter, received: 5000, profit_pct: 0.15 }, owner, db)
    ).rejects.toThrow(/holding/i)
  })

  it('the books balance after every step', async () => {
    const counter = await newCounter()
    await setUpCounterValue({ location_id: counter, selling_value: 10000 }, owner, db)
    await recordCounterPayment({ location_id: counter, received: 1000, profit_pct: 0.15 }, owner, db)

    const entries = await db.journal_entries.toArray()
    const lines = await db.journal_lines.toArray()
    for (const e of entries) {
      const mine = lines.filter((l) => l.journal_entry_id === e.id)
      const d = mine.reduce((n, l) => n + (l.debit ?? 0), 0)
      const c = mine.reduce((n, l) => n + (l.credit ?? 0), 0)
      expect(Math.abs(d - c)).toBeLessThan(0.005)
    }
  })
})
