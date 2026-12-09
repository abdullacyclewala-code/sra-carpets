import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createCounterLocation, createProduct } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { counterStock, recordCounterPayment, setCounterOpeningValue, daySplit } from '../services/counterDaySimple'
import { dashboardMetrics } from '../services/reports'

/**
 * The counter, as the shop actually works it.
 *
 *   payment received          ₹1,000
 *   profit % for the day            15%
 *   the shop's profit           ₹150
 *   actual cost of the goods    ₹850
 *
 *   selling inventory  −₹1,000
 *   actual inventory     −₹850
 *
 * Nothing else. No employee, no per-item settlement.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`cs_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

/** A counter holding 10 pieces whose shop cost is ₹850 each, sold to the counter at ₹1,000. */
async function counterWithGoods() {
  const { locationId } = await createCounterLocation(
    { name: 'Front Counter', code: 'FC', stock_mode: 'independent' },
    owner,
    db
  )
  const { variants } = await createProduct(
    {
      name: 'Counter Rug',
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
  const t = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: locationId,
      items: [{ variant_id: v.id, qty: 10, unit: 'piece', counter_unit_cost: 1000 }],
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
  return { locationId, variantId: v.id }
}

describe('one number a day', () => {
  it('₹1,000 at 15% → ₹150 profit, ₹850 actual cost', () => {
    expect(daySplit(1000, 0.15)).toEqual({ received: 1000, profit: 150, actual_cost: 850 })
  })

  it('the two inventories come down by the two figures', async () => {
    const { locationId } = await counterWithGoods()
    const before = await counterStock(locationId, db)
    expect(before.selling).toBe(10000)
    expect(before.actual).toBe(8500)

    const result = await recordCounterPayment(
      { location_id: locationId, received: 1000, profit_pct: 0.15 },
      owner,
      db
    )

    expect(result.received).toBe(1000)
    expect(result.profit).toBe(150)
    expect(result.actual_cost).toBe(850)
    // selling falls by the money received; actual falls by the cost of those goods
    expect(result.selling_reduced).toBe(1000)
    expect(result.actual_reduced).toBe(850)

    const after = await counterStock(locationId, db)
    expect(after.selling).toBe(9000)
    expect(before.actual - after.actual).toBe(850)
  })

  it('the shop counts it as a sale of ₹1,000 with ₹150 profit', async () => {
    const { locationId } = await counterWithGoods()
    const range = { from: '2000-01-01', to: '2999-12-31' }
    const beforeMetrics = await dashboardMetrics(range as never, db)

    await recordCounterPayment({ location_id: locationId, received: 1000, profit_pct: 0.15 }, owner, db)

    const afterMetrics = await dashboardMetrics(range as never, db)
    expect(afterMetrics.net_sales - beforeMetrics.net_sales).toBe(1000)
    expect(afterMetrics.gross_profit - beforeMetrics.gross_profit).toBe(150)
  })

  it('refuses more money than the counter is holding', async () => {
    const { locationId } = await counterWithGoods()
    await expect(
      recordCounterPayment({ location_id: locationId, received: 99000, profit_pct: 0.15 }, owner, db)
    ).rejects.toThrow(/holds/i)
  })

  it('a past day is recorded on that day, not today', async () => {
    const { locationId } = await counterWithGoods()
    const r = await recordCounterPayment(
      { location_id: locationId, received: 1000, profit_pct: 0.15, day: '2026-12-07' },
      owner,
      db
    )
    expect(r.day).toBe('2026-12-07')
    const rows = await db.counter_days.toArray()
    expect(rows[0].day).toBe('2026-12-07')
  })
})

describe('stock value placed on a counter without a transfer', () => {
  it('₹1.2 lakh selling, 15% below at cost, and the shop carries the margin', async () => {
    const { locationId } = await createCounterLocation(
      { name: 'Value Counter', code: 'VC', stock_mode: 'independent' },
      owner,
      db
    )
    const r = await setCounterOpeningValue({ location_id: locationId, selling_value: 120000 }, owner, db)
    expect(r.selling).toBe(120000)
    expect(r.actual).toBe(102000)
    expect(r.margin).toBe(18000)

    const rows = await db.counter_opening_values.toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].selling_value).toBe(120000)
  })
})

describe('the shelf is always valued selling, and selling minus the %', () => {
  it('₹10,000 on the shelf is ₹8,500 actual; after ₹1,000 it is ₹9,000 and ₹7,650', async () => {
    const { locationId } = await createCounterLocation(
      { name: 'Plain Counter', code: 'PC', stock_mode: 'independent' },
      owner,
      db
    )
    const { variants } = await createProduct(
      {
        name: 'Plain Rug',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [
          { size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1000 },
        ],
      } as never,
      owner,
      db
    )
    const v = variants[0]
    await postOpeningStock(
      { variant_id: v.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 20, unit: 'piece', unit_cost: 1000 },
      owner,
      db
    )
    const t = await dispatchTransfer(
      {
        from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        to_location_id: locationId,
        items: [{ variant_id: v.id, qty: 10, unit: 'piece', counter_unit_cost: 1000 }],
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

    const before = await counterStock(locationId, db)
    expect(before.selling).toBe(10000)
    expect(before.actual).toBe(8500) // 15% less, always

    const r = await recordCounterPayment(
      { location_id: locationId, received: 1000, profit_pct: 0.15 },
      owner,
      db
    )
    expect(r.profit).toBe(150)
    expect(r.actual_cost).toBe(850)
    expect(r.selling_reduced).toBe(1000)
    expect(r.actual_reduced).toBe(850)

    const after = await counterStock(locationId, db)
    expect(after.selling).toBe(9000)
    expect(after.actual).toBe(7650) // 9,000 less 15%
    // physically: one piece left the shelf, not two
    expect(after.lines[0].qty).toBe(9)
  })
})

describe('nothing is booked before the money arrives', () => {
  it('sending goods earns no profit; the payment earns exactly the percentage', async () => {
    const { locationId } = await counterWithGoods()
    const rng = { from: '2000-01-01', to: '2999-12-31' } as never

    const afterSend = await dashboardMetrics(rng, db)
    // goods at a counter are not a sale and not profit yet
    expect(afterSend.net_sales).toBe(0)
    expect(afterSend.gross_profit).toBe(0)

    await recordCounterPayment({ location_id: locationId, received: 1000, profit_pct: 0.15 }, owner, db)

    const afterPay = await dashboardMetrics(rng, db)
    expect(afterPay.net_sales).toBe(1000)
    expect(afterPay.gross_profit).toBe(150)
    // and the margin on transfer is reported, never added on top
    expect(afterPay.counter_margin).toBe(1500)
  })
})
