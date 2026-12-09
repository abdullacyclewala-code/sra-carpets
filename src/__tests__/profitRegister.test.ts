import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS, ensureShopDetails } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { postQuickBill } from '../services/quickBill'
import { profitRegister } from '../services/profitRegister'
import { createCounterLocation } from '../services/catalog'
import { recordCounterPayment, setUpCounterValue } from '../services/counterAmounts'

/**
 * The profit register: every bill's profit kept in one list, with counter
 * days beside it, and no figure invented along the way.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`pr_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

const RANGE = { from: '2000-01-01', to: '2999-12-31' }

async function bill(name: string, qty: number, cost: number, sell: number) {
  return postQuickBill(
    {
      location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      payment_lines: [{ method: 'cash', amount: qty * sell }],
      lines: [
        {
          product_id: '',
          variant_id: '',
          name,
          size_input: '4*6',
          cost_price: cost,
          cost_unit: 'piece',
          selling_price: sell,
          price_unit: 'piece',
          stock_unit: 'piece',
          qty,
          sale_unit: 'piece',
        },
      ],
    },
    owner,
    db
  )
}

describe('profit, bill by bill', () => {
  it('each bill keeps its own sales, cost and profit', async () => {
    await bill('Doormat A', 2, 850, 1200) // 2400 − 1700 = 700
    await bill('Doormat B', 1, 500, 900) // 900 − 500 = 400

    const reg = await profitRegister(RANGE, db)
    expect(reg.sales).toHaveLength(2)
    expect(reg.totals.sale_sales).toBe(3300)
    expect(reg.totals.sale_profit).toBe(1100)
    expect(reg.totals.profit).toBe(1100)
    for (const row of reg.sales) {
      expect(row.profit).toBe(row.net_sales - row.cogs)
    }
  })

  it('counter days sit beside the bills and add to the same total', async () => {
    await bill('Doormat', 1, 500, 900) // +400
    const { locationId } = await createCounterLocation(
      { name: 'Front', code: 'FR', stock_mode: 'independent' },
      owner,
      db
    )
    await setUpCounterValue({ location_id: locationId, selling_value: 10000 }, owner, db)
    await recordCounterPayment({ location_id: locationId, received: 1000, profit_pct: 0.15 }, owner, db) // +150

    const reg = await profitRegister(RANGE, db)
    expect(reg.totals.sale_profit).toBe(400)
    expect(reg.totals.counter_profit).toBe(150)
    expect(reg.totals.profit).toBe(550)
    expect(reg.counter_days).toHaveLength(1)
    expect(reg.counter_days[0].received).toBe(1000)
  })

  it('the register matches the dashboard to the rupee', async () => {
    await bill('Doormat', 3, 400, 700)
    const reg = await profitRegister(RANGE, db)
    const { dashboardMetrics } = await import('../services/reports')
    const m = await dashboardMetrics(RANGE as never, db)
    expect(reg.totals.sale_sales).toBe(m.net_sales)
    expect(reg.totals.profit).toBe(m.gross_profit)
  })

  it('a date window only shows its own bills', async () => {
    await bill('Old one', 1, 100, 200)
    const reg = await profitRegister({ from: '2999-01-01', to: '2999-12-31' }, db)
    expect(reg.sales).toHaveLength(0)
    expect(reg.totals.profit).toBe(0)
  })
})

describe('the shop’s own details on the bill', () => {
  it('fills in the pad’s number and address on a device that has none', async () => {
    const { getBusinessSettings } = await import('../db/dexie')
    const before = await getBusinessSettings(db)
    expect(before.phone).toBe('84337 38061')

    // an old device: a generic tagline and no contact details
    await db.app_meta.put({
      key: 'business_settings',
      value: { ...before, tagline: 'Carpets · Doormats · Runners — Wholesale & Retail', phone: '', address: '' },
      updated_at: new Date().toISOString(),
    })
    await ensureShopDetails(db)
    const after = await getBusinessSettings(db)
    expect(after.phone).toBe('84337 38061')
    expect(after.address).toContain('SHAIKH MEMON STREET')
    expect(after.tagline).toBe('Carpets & Doormat Wholesaler')

    // and it never overwrites what the owner typed himself
    await db.app_meta.put({
      key: 'business_settings',
      value: { ...after, phone: '99999 11111', address: 'My own address' },
      updated_at: new Date().toISOString(),
    })
    await ensureShopDetails(db)
    const kept = await getBusinessSettings(db)
    expect(kept.phone).toBe('99999 11111')
    expect(kept.address).toBe('My own address')
  })
})
