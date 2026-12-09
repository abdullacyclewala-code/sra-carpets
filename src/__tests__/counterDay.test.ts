import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { recordCounterDay, counterStock, counterMarkup } from '../services/counterDay'
import { counterAccount } from '../services/counterAccount'
import { accountBalances } from '../services/journal'
import { dashboardMetrics, locationReport, todayRange } from '../services/reports'

/**
 * The counter's day, in amounts only.
 *
 * The employee tells us two things and nothing else — what he sold, and what he
 * keeps. Everything downstream must follow from those two numbers:
 *
 *   his profit cannot be invented by the app, and must never reach the shop's books
 *   the payment is the loaded value of what left the shelf
 *   the shop's margin is the difference between that and the true cost
 *   and nothing may be counted twice
 */
let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`cday_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

const bal = async (id: string) => (await accountBalances(db)).find((x) => x.account_id === id)?.balance ?? 0

/** 200 rugs: cost 1,000, charged to the counter at 1,200. */
async function stocked() {
  const { variants } = await createProduct(
    { name: 'Rug A', category_id: SYSTEM_IDS.CAT_DOORMAT, track_rolls: false,
      variants: [{ size_input: '5x8', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1500 }] },
    owner, db)
  const v = variants[0]
  await postOpeningStock({ variant_id: v.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 200, unit: 'piece', unit_cost: 1000 }, owner, db)
  const { locationId } = await createCounterLocation({ name: 'Counter 1', code: 'C1', stock_mode: 'independent' }, owner, db)
  const t = await dispatchTransfer({ from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: locationId,
    items: [{ variant_id: v.id, qty: 200, unit: 'piece', counter_unit_cost: 1200 }] }, owner, db)
  const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
  await receiveTransfer({ transfer_id: t.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) }, owner, db)
  return { variantId: v.id, locationId }
}

describe('a counter day from two numbers', () => {
  it('sold 1,50,000, he keeps 30,000 — the shop gets its 200 per rug', async () => {
    const { locationId } = await stocked()
    const r = await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)

    expect(r.payment).toBe(120000)                 // 1,50,000 − 30,000
    expect(r.counter_inventory_used).toBe(120000)   // the loaded value that left
    expect(r.actual_inventory_used).toBe(100000)    // its true cost
    expect(r.shop_profit).toBe(20000)               // 200 × 100 rugs
    expect(r.estimated_pieces).toBeCloseTo(100, 6)  // 1,20,000 ÷ 1,200
    expect(r.still_owed).toBe(0)
  })

  it("the employee's 30,000 never reaches the shop's books", async () => {
    const { locationId } = await stocked()
    await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)
    // The shop books the money it was actually paid — 1,20,000 — never the
    // counter's 1,50,000 retail, and never his 30,000.
    expect(await bal(SYSTEM_IDS.ACC_REVENUE)).toBe(-120000)
    const m = await dashboardMetrics(todayRange(), db)
    expect(m.net_sales).toBe(120000)

    // The margin on goods sent to a counter is reported, never added to profit
    // before the counter has actually paid: under the simplified counter the
    // shop earns its percentage on the money received, not on the dispatch.
    expect(m.counter_margin).toBe(40000)
    expect(m.gross_profit).toBe(0)
  })

  it('both inventories move together, off the same pieces', async () => {
    const { locationId } = await stocked()
    const before = await counterStock(locationId, db)
    expect(before.loaded).toBe(240000)
    expect(before.actual).toBe(200000)

    const r = await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)
    const after = await counterStock(locationId, db)
    expect(after.loaded).toBe(120000)
    expect(after.actual).toBe(100000)
    expect(before.loaded - after.loaded).toBe(r.counter_inventory_used)
    expect(before.actual - after.actual).toBe(r.actual_inventory_used)
  })

  it('a part payment leaves exactly the gap owed', async () => {
    const { locationId } = await stocked()
    const r = await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 70000 },
      owner, db)
    expect(r.still_owed).toBe(50000)
    expect(await bal(SYSTEM_IDS.ACC_AR)).toBe(50000)
  })

  it('the day settles the counter account — no double charging', async () => {
    const { locationId } = await stocked()
    expect((await counterAccount(locationId, db)).owed).toBe(240000)
    await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)
    // 1,20,000 of goods settled; the other 1,20,000 is still on the shelf
    expect((await counterAccount(locationId, db)).owed).toBe(120000)
  })

  it('refuses a payment bigger than today’s goods', async () => {
    const { locationId } = await stocked()
    await expect(
      recordCounterDay(
        { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 150000 },
        owner, db)
    ).rejects.toThrow(/only come to/i)
  })

  it('refuses to take more off the shelf than is there', async () => {
    const { locationId } = await stocked()
    await expect(
      recordCounterDay(
        { location_id: locationId, sold_amount: 900000, employee_profit: 0, markup_pct: 0.2, cash_paid: 0, upi_paid: 0 },
        owner, db)
    ).rejects.toThrow(/only holding/i)
  })

  it('refuses a profit larger than the sale', async () => {
    const { locationId } = await stocked()
    await expect(
      recordCounterDay(
        { location_id: locationId, sold_amount: 1000, employee_profit: 5000, markup_pct: 0.2, cash_paid: 0, upi_paid: 0 },
        owner, db)
    ).rejects.toThrow(/cannot be more than/i)
  })

  it('the books balance and inventory equals what is really on the shelves', async () => {
    const { locationId } = await stocked()
    await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)
    // shop holds 0 pieces, counter holds 100 at a charged price of 1,200
    expect(await bal(SYSTEM_IDS.ACC_INVENTORY)).toBe(120000)
    const trial = await accountBalances(db)
    const dr = trial.reduce((n, a) => n + Math.max(0, a.balance), 0)
    const cr = trial.reduce((n, a) => n + Math.max(0, -a.balance), 0)
    expect(Math.abs(dr - cr)).toBeLessThan(0.01)
  })

  it('the places report shows the counter day, not a blank row', async () => {
    const { locationId } = await stocked()
    await recordCounterDay(
      { location_id: locationId, sold_amount: 150000, employee_profit: 30000, markup_pct: 0.2, cash_paid: 0, upi_paid: 120000 },
      owner, db)
    const row = (await locationReport(todayRange(), db)).find((r) => r.location_id === locationId)!
    expect(row.sales_total).toBe(120000)
    expect(row.cogs).toBe(120000)
    expect(row.profit).toBe(0)
    expect(row.sale_count).toBe(1)
    expect(row.owes_shop).toBe(120000)
    expect(row.shop_margin_on_this_counter).toBe(40000)
  })

  it('new counters default to a 20% markup', async () => {
    const { locationId } = await stocked()
    expect(await counterMarkup(locationId, db)).toBeCloseTo(0.2, 6)
  })
})

describe('catching up an old day', () => {
  it('a counter day entered for the 7th is stamped the 7th, not today', async () => {
    const { variantId, locationId } = await stocked()

    const result = await recordCounterDay(
      {
        location_id: locationId,
        sold_amount: 1000,
        employee_profit: 200,
        markup_pct: 0,
        cash_paid: 0,
        upi_paid: 800,
        sale_date: '2026-12-07',
      } as never,
      owner,
      db
    )

    // the settlement is filed under the chosen day
    const saved = await db.app_meta.get(`counter_day:${result.settlement_id}`)
    expect((saved?.value as { sale_date: string }).sale_date).toBe('2026-12-07')

    // and so are the book entries that came out of it
    const entries = await db.journal_entries.toArray()
    const dated = entries.filter((e) => String(e.entry_date).startsWith('2026-12-07'))
    expect(dated.length).toBeGreaterThan(0)

    void variantId
  })

  it('a day with no date still lands on today', async () => {
    const { locationId } = await stocked()
    const result = await recordCounterDay(
      {
        location_id: locationId,
        sold_amount: 1000,
        employee_profit: 200,
        markup_pct: 0,
        cash_paid: 0,
        upi_paid: 800,
      } as never,
      owner,
      db
    )
    const saved = await db.app_meta.get(`counter_day:${result.settlement_id}`)
    const today = new Date().toISOString().slice(0, 10)
    expect((saved?.value as { sale_date: string }).sale_date).toBe(today)
  })
})
