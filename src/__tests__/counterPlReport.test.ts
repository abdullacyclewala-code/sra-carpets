import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { payCounterAccount } from '../services/counterAccount'
import { locationReport, dashboardMetrics, todayRange } from '../services/reports'

/**
 * The counter's sale and the shop's sale are two different things, and both must
 * be visible — but only counted once, each on its own line.
 *
 *   shop bought at ₹1,000, charged the counter ₹1,200, counter sold at ₹1,500
 *   → the counter's row: sales 1500, cost 1200, its profit 300
 *   → the same row: shop's margin 200, owes 1200
 *   → the whole truth: 300 + 200 = 500, and never 1500 + 1200 = 2700 of sales
 */
let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`pl_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function day(willPay: number | null) {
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
  const v = variants[0]
  await postOpeningStock(
    { variant_id: v.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 3, unit: 'piece', unit_cost: 1000 },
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
      items: [{ variant_id: v.id, qty: 1, unit: 'piece', counter_unit_cost: 1200 }],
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
  const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
  await postSale(
    {
      customer_id: walkin.id,
      location_id: locationId,
      sale_type: 'retail',
      invoice_format: 'cash_memo',
      items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 1500 }],
      payment_lines: [{ method: 'cash', amount: 1500 }],
    },
    owner,
    db
  )
  if (willPay !== null) {
    await payCounterAccount({ location_id: locationId, amount: willPay, method: 'cash' }, owner, db)
  }
  return locationId
}

describe("each counter's own profit, and the shop's margin on it", () => {
  it('shows the counter sold 1500, cost it 1200, earned 300, and the shop added 200', async () => {
    const counter = await day(null)
    const rows = await locationReport(todayRange(), db)
    const row = rows.find((r) => r.location_id === counter)!

    expect(row.sales_total).toBe(1500)
    expect(row.cogs).toBe(1200)
    expect(row.profit).toBe(300)
    expect(row.shop_margin_on_this_counter).toBe(200)
    expect(row.owes_shop).toBe(1200)
  })

  it('the two profits add to the truth: 300 + 200 = 500', async () => {
    await day(null)
    const rows = await locationReport(todayRange(), db)
    const counter = rows.find((r) => r.location_type === 'counter')!
    expect(counter.profit + counter.shop_margin_on_this_counter).toBe(500)

    // and the dashboard agrees, without ever adding the counter's 1500 and the
    // shop's 1200 together into faked 2700 of sales. The shop's margin is
    // reported but not counted as profit until the counter actually pays.
    const metrics = await dashboardMetrics(todayRange(), db)
    expect(metrics.net_sales).toBe(1500)
    expect(metrics.gross_profit).toBe(300)
  })

  it('paying the shop clears what it owes but changes no profit', async () => {
    const counter = await day(1200)
    const rows = await locationReport(todayRange(), db)
    const row = rows.find((r) => r.location_id === counter)!
    expect(row.owes_shop).toBe(0)
    expect(row.profit).toBe(300)
    expect(row.shop_margin_on_this_counter).toBe(200)
    // paying a debt is not a sale, and never revenue
    expect(row.sales_total).toBe(1500)
  })

  it('a part payment leaves the exact balance on the counter row', async () => {
    const counter = await day(450)
    const rows = await locationReport(todayRange(), db)
    expect(rows.find((r) => r.location_id === counter)!.owes_shop).toBe(750)
  })
})

describe('whose sale is it — the shop must never claim a counter bill', () => {
  it('the ₹1,500 bill belongs to the counter, and the shop rang none', async () => {
    const counter = await day(null)
    const bills = await db.sales.toArray()
    expect(bills).toHaveLength(1)
    expect(bills[0].location_id).toBe(counter)
    expect(bills[0].grand_total).toBe(1500)

    // the main shop rang nothing at all
    expect(bills.filter((b) => b.location_id === SYSTEM_IDS.MAIN_SHOP_LOC)).toHaveLength(0)

    // and the dashboard's headline is the whole firm, not the shop alone
    const rows = await locationReport(todayRange(), db)
    expect(rows.find((r) => r.location_id === SYSTEM_IDS.MAIN_SHOP_LOC)!.sales_total).toBe(0)
    expect(rows.find((r) => r.location_id === counter)!.sales_total).toBe(1500)
    const metrics = await dashboardMetrics(todayRange(), db)
    expect(metrics.net_sales).toBe(1500)
  })
})
