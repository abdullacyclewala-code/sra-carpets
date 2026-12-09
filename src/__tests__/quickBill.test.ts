import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { postQuickBill, quickPendings, stockInQuickProduct, priceQuickLine } from '../services/quickBill'
import { dashboardMetrics } from '../services/reports'
import { getBusinessSettings } from '../db/dexie'
import { generateInvoicePdf } from '../services/invoicePdf'

/**
 * Quick bill — the morning's delivery, sold before anyone typed it in.
 *
 * The shop's own example: 10 pieces arrive, 2 are billed at once, the sale and
 * its profit land on today, and the remaining 8 can be added to stock later
 * from the saved record. Nothing is tied to a party.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`q_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

const RANGE = { from: '2000-01-01', to: '2999-12-31' } as never

describe('quick bill, goods not yet in stock', () => {
  it('2 of 10 sold straight away: sale and profit land today, the product is saved', async () => {
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 2400 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'New Doormat',
            size_input: '4*6',
            cost_price: 850,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 2,
            sale_unit: 'piece',
            quantity_on_hand: 10,
          },
        ],
      },
      owner,
      db
    )

    // the bill
    expect(res.sale.grand_total).toBe(2400)
    expect(res.sale.total_cogs).toBe(1700)
    expect(res.sale.gross_profit).toBe(700)
    expect(res.sale.balance_due).toBe(0)

    // it is counted as today's sale and today's profit
    const m = await dashboardMetrics(RANGE, db)
    expect(m.net_sales).toBe(2400)
    expect(m.gross_profit).toBe(700)

    // the product exists, under its own id, and is listed for later
    const pendings = await quickPendings(db)
    expect(pendings).toHaveLength(1)
    expect(pendings[0].product?.name).toBe('New Doormat')
    expect(pendings[0].qty_sold).toBe(2)

    // nothing was taken from stock: there is no stock yet
    const lots = await db.stock_lots.toArray()
    expect(lots).toHaveLength(0)
  })

  it('the remaining 8 pieces can then be added to stock, with both inventories moving', async () => {
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 2400 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'New Doormat',
            size_input: '4*6',
            cost_price: 850,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 2,
            sale_unit: 'piece',
            quantity_on_hand: 10,
          },
        ],
      },
      owner,
      db
    )

    const productId = res.lines[0].product_id
    await stockInQuickProduct({ product_id: productId, qty: 8, unit_cost: 850 }, owner, db)

    const lots = await db.stock_lots.toArray()
    expect(lots).toHaveLength(1)
    expect(lots[0].remaining_qty).toBe(8)
    expect(lots[0].landed_unit_cost ?? lots[0].unit_cost).toBe(850)

    const balance = await db.stock_balances
      .where('holder_key')
      .equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`)
      .first()
    expect(balance?.sellable_qty).toBe(8)

    // and the product is a normal, stocked product now
    const product = await db.products.get(productId)
    expect(product?.is_quick_bill).toBe(false)

    // today's sale and profit did not change just because the stock came in
    const m = await dashboardMetrics(RANGE, db)
    expect(m.net_sales).toBe(2400)
    expect(m.gross_profit).toBe(700)
  })

  it('per sq ft selling: 4*6 at ₹200 a piece, cost ₹85 a sq ft → profit is real', async () => {
    const priced = priceQuickLine({
      size_input: '4*6',
      cost_price: 85,
      cost_unit: 'sqft',
      selling_price: 200,
      price_unit: 'piece',
      qty: 1,
      sale_unit: 'piece',
    })
    expect(priced.area_sqft).toBe(24)
    expect(priced.total).toBe(200)
    // cost ₹85 a sq ft × 24 = ₹2,040 — the bill must show this, not ₹85
    expect(priced.cost_total).toBe(2040)

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 200 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'Cheap Square',
            size_input: '4*6',
            cost_price: 85,
            cost_unit: 'sqft',
            selling_price: 200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 1,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )
    expect(res.sale.total_cogs).toBe(2040)
    expect(res.sale.gross_profit).toBe(200 - 2040)
  })

  it('selling by sq ft from a per-piece price uses the area, and so does the cost', async () => {
    const priced = priceQuickLine({
      size_input: '4*6',
      cost_price: 850,
      selling_price: 1200,
      price_unit: 'piece',
      qty: 24, // 24 sq ft = one 4*6 piece
      sale_unit: 'sqft',
    })
    expect(priced.unit_price).toBe(50) // 1200 / 24
    expect(priced.total).toBe(1200)
    expect(priced.cost_total).toBe(850)
  })

  it('pieces already on the shelf are billed at their real stock cost, not the typed price', async () => {
    // first, a quick product with stock in it at ₹900
    const first = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 1200 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'Repeat Rug',
            size_input: '5*8',
            cost_price: 1000,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 1,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )
    await stockInQuickProduct({ product_id: first.lines[0].product_id, qty: 5, unit_cost: 900 }, owner, db)

    // now bill 2 more pieces, typing today's cost as ₹800 — the shelf's real ₹900 must win
    const second = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 2400 }],
        lines: [
          {
            product_id: first.lines[0].product_id,
            variant_id: first.lines[0].variant.id,
            name: 'Repeat Rug',
            size_input: '5*8',
            cost_price: 800,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 2,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )
    expect(second.lines[0].qty_consumed_from_stock).toBe(2)
    // 2 × ₹900 from the shelf
    expect(second.sale.total_cogs).toBe(1800)
  })

  it('a doormat written in inches stays a doormat — 22/16 is 2.44 sq ft, never 352', async () => {
    const priced = priceQuickLine({
      size_input: '22/16',
      size_unit: 'inch',
      cost_price: 45,
      cost_unit: 'sqft',
      selling_price: 65,
      price_unit: 'sqft',
      qty: 1,
      sale_unit: 'piece',
    })
    expect(priced.area_sqft).toBeCloseTo(2.4444, 3)
    // 2.44 sq ft × ₹65 = ₹159 for the doormat, not ₹22,880
    expect(priced.total).toBeCloseTo(158.89, 1)
    expect(priced.cost_total).toBeCloseTo(110, 0)

    // an unmarked 4*6 is still feet
    const carpet = priceQuickLine({
      size_input: '4*6',
      cost_price: 850,
      selling_price: 1200,
      price_unit: 'piece',
      qty: 1,
      sale_unit: 'piece',
    })
    expect(carpet.area_sqft).toBe(24)
  })

  it('a doormat sold by the pic never touches square feet', async () => {
    // 10 sada doormats at ₹65 each, cost ₹45 each
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 650 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'Sada Doormat',
            size_input: '22/16',
            size_unit: 'inch',
            cost_price: 45,
            cost_unit: 'piece',
            selling_price: 65,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 10,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )
    const item = res.items[0]
    expect(item.qty).toBe(10)
    expect(item.sale_unit).toBe('piece')
    expect(item.actual_unit_price).toBe(65) // the pic rate, untouched
    expect(item.line_total).toBe(650)
    expect(item.cogs_total).toBe(450)
    expect(res.sale.grand_total).toBe(650)
    expect(res.sale.gross_profit).toBe(200)
    // and the size is still the doormat's real size, not 352 sq ft
    expect(res.lines[0].area_sqft).toBeCloseTo(2.4444, 3)
  })

  it('a walk-in cannot take goods on credit', async () => {
    await expect(
      postQuickBill(
        {
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          payment_lines: [{ method: 'cash', amount: 1000 }],
          lines: [
            {
              product_id: '',
              variant_id: '',
              name: 'Credit Mat',
              size_input: '3*5',
              cost_price: 500,
              selling_price: 1200,
              price_unit: 'piece',
              stock_unit: 'piece',
              qty: 1,
              sale_unit: 'piece',
            },
          ],
        },
        owner,
        db
      )
    ).rejects.toThrow(/credit/i)
  })

  it('the books balance and the bill is a normal bill in the list', async () => {
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'upi', amount: 2400 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'New Doormat',
            size_input: '4*6',
            cost_price: 850,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 2,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )
    const entries = await db.journal_entries.toArray()
    const lines = await db.journal_lines.toArray()
    for (const e of entries) {
      const mine = lines.filter((l) => l.journal_entry_id === e.id)
      const d = mine.reduce((n, l) => n + (l.debit ?? 0), 0)
      const c = mine.reduce((n, l) => n + (l.credit ?? 0), 0)
      expect(Math.abs(d - c)).toBeLessThan(0.005)
    }
    const posted = await db.sales.where('status').equals('posted').toArray()
    expect(posted.map((s) => s.id)).toContain(res.sale.id)
    // the payment is on the books too
    const pays = await db.payments.toArray()
    expect(pays).toHaveLength(1)
    expect(pays[0].amount).toBe(2400)
  })

  it('two different names never merge into one product', async () => {
    await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 2000 }],
        lines: [
          { product_id: '', variant_id: '', name: 'Red Mat', size_input: '4*6', cost_price: 500, selling_price: 1000, price_unit: 'piece', stock_unit: 'piece', qty: 1, sale_unit: 'piece' },
          { product_id: '', variant_id: '', name: 'Blue Mat', size_input: '4*6', cost_price: 500, selling_price: 1000, price_unit: 'piece', stock_unit: 'piece', qty: 1, sale_unit: 'piece' },
        ],
      },
      owner,
      db
    )
    const products = await db.products.toArray()
    expect(products.filter((p) => p.is_quick_bill).map((p) => p.name).sort()).toEqual(['Blue Mat', 'Red Mat'])
  })

  it('the quick bill draws the same PDF bill as any other sale', async () => {
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 2400 }],
        lines: [
          {
            product_id: '',
            variant_id: '',
            name: 'New Doormat',
            size_input: '4*6',
            cost_price: 850,
            selling_price: 1200,
            price_unit: 'piece',
            stock_unit: 'piece',
            qty: 2,
            sale_unit: 'piece',
          },
        ],
      },
      owner,
      db
    )

    // exactly the call SaleDetail makes when the bill screen opens
    const settings = await getBusinessSettings(db)
    const blob = (await generateInvoicePdf(
      {
        sale: res.sale,
        items: res.items,
        settings,
        counterName: 'Main Shop',
      },
      'blob'
    )) as Blob

    expect(blob).toBeTruthy()
    expect(blob.size).toBeGreaterThan(1000)
    // a real PDF, not an empty page
    const head = new TextDecoder().decode(new Uint8Array(await blob.slice(0, 5).arrayBuffer()))
    expect(head).toBe('%PDF-')

    // and it carries this bill's own item, size and money
    expect(res.items[0].product_name_snapshot).toBe('New Doormat')
    expect(res.items[0].size_display_snapshot).toContain('4')
    expect(res.items[0].line_total).toBe(2400)
  }, 20000)
})
