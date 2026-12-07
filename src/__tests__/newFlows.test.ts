import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCustomer, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale, recordCustomerCollection, customerOutstanding } from '../services/sales'
import { createProductsBulk, parseProductPaste } from '../services/bulk'
import { trialBalanceTotals, verifyAllJournalsBalanced } from '../services/journal'

/**
 * Integration tests for the flows added for day-to-day shop use: bulk product
 * entry, credit book collections, and the front-counter give/settle cycle.
 * These exercise the real service layer against a real (in-memory) database.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`New_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function stock(db: SraCarpetsDatabase, name: string, price: number, qty: number, cat = SYSTEM_IDS.CAT_DOORMAT) {
  const { variants } = await createProduct(
    {
      name,
      category_id: cat,
      track_rolls: false,
      variants: [{ size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: price }],
    },
    owner,
    db
  )
  await postOpeningStock(
    { variant_id: variants[0].id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece' },
    owner,
    db
  )
  return variants[0]
}

// ---------------------------------------------------------------- bulk entry

describe('Bulk product entry', () => {
  it('parallels the Excel format: pipe, tab and header rows all parse', () => {
    const piped = parseProductPaste('Kashmir Carpet | Carpet | 5x7 | 6500 | 5800')
    const tabbed = parseProductPaste('Doormat\tDoormat\t2x3\t250\t210')
    const withHeader = parseProductPaste('Name | Category | Size | Retail | Wholesale\nRunner | Runner | 2x6 | 1200 | 1050')

    expect(piped[0]).toMatchObject({ name: 'Kashmir Carpet', category: 'Carpet', retail: 6500, wholesale: 5800 })
    expect(tabbed[0]).toMatchObject({ name: 'Doormat', retail: 250 })
    expect(withHeader).toHaveLength(1)
    expect(withHeader[0].name).toBe('Runner')
  })

  it('cleans rupee symbols and commas from pasted prices', () => {
    const [row] = parseProductPaste('Luxury | Carpet | 6x9 | ₹12,500 | 11,000')
    expect(row.retail).toBe(12500)
    expect(row.wholesale).toBe(11000)
  })

  it('drops junk lines entirely rather than creating empty products', () => {
    // separators, punctuation and whitespace carry no product
    expect(parseProductPaste('   |   |   |   |   ')).toHaveLength(0)
    expect(parseProductPaste('|||')).toHaveLength(0)
    expect(parseProductPaste('!!!\n@@@')).toHaveLength(0)
  })

  it('keeps a real row that is missing its price', () => {
    const [row] = parseProductPaste('Just A Name')
    expect(row.name).toBe('Just A Name')
    expect(row.retail).toBeNull()
  })

  it('one bad row never stops the rest of the delivery', async () => {
    const cat = (await db.categories.toArray())[0]
    const result = await createProductsBulk(
      [
        { rowLabel: 'a', name: 'Good A', category_id: cat.id, track_rolls: false, variants: [{ size_input: '5x7', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 100 }] },
        { rowLabel: 'b', name: 'Broken', category_id: cat.id, track_rolls: false, variants: [{ size_input: '4*', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 100 }] },
        { rowLabel: 'c', name: 'Good C', category_id: cat.id, track_rolls: false, variants: [{ size_input: '3x5', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 200 }] },
      ],
      owner,
      db
    )
    expect(result.created.map((c) => c.name)).toEqual(['Good A', 'Good C'])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].row).toBe('b')
  })

  it('40 products land in one batch with unique SKUs', async () => {
    const cat = (await db.categories.toArray())[0]
    const rows = Array.from({ length: 40 }, (_, i) => ({
      rowLabel: `row ${i}`,
      name: `Batch Item ${i}`,
      category_id: cat.id,
      track_rolls: false,
      variants: [{ size_input: '2x3', base_unit: 'piece' as const, default_sale_unit: 'piece' as const, retail_price: 100 + i }],
    }))
    const result = await createProductsBulk(rows, owner, db)
    expect(result.created).toHaveLength(40)
    expect(result.failed).toHaveLength(0)
    const skus = new Set((await db.products.toArray()).map((p) => p.sku))
    expect(skus.size).toBe(40)
  })
})

// --------------------------------------------------------------- credit book

describe('Credit book', () => {
  it('a credit bill leaves exactly the unpaid remainder', async () => {
    const v = await stock(db, 'Credit Mat', 1000, 10)
    await createCustomer({ name: 'Ravi', phone: '9876543210' }, owner, db)
    const c = (await db.customers.toArray()).find((x) => x.name === 'Ravi')!

    const { sale } = await postSale(
      {
        customer_id: c.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        sale_type: 'wholesale',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 1000 }],
        payment_lines: [{ method: 'cash', amount: 500 }],
      },
      owner,
      db
    )

    expect(sale.grand_total).toBe(2000)
    expect(sale.amount_paid_at_sale).toBe(500)
    expect(sale.balance_due).toBe(1500)
    expect(await customerOutstanding(c.id, db)).toBe(1500)
  })

  it('collections apply oldest bill first', async () => {
    const v = await stock(db, 'Oldest Mat', 500, 20)
    await createCustomer({ name: 'Multiple Bills', phone: '9000000001' }, owner, db)
    const c = (await db.customers.toArray()).find((x) => x.name === 'Multiple Bills')!

    const first = await postSale({ customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, sale_type: 'wholesale', invoice_format: 'detailed_invoice', items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 500 }], payment_lines: [] }, owner, db)
    const second = await postSale({ customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, sale_type: 'wholesale', invoice_format: 'detailed_invoice', items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 500 }], payment_lines: [] }, owner, db)

    expect(await customerOutstanding(c.id, db)).toBe(1500)

    // pay off the older bill entirely
    await recordCustomerCollection(
      { customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, amount: 500, payment_method: 'cash', allocations: [{ sale_id: first.sale.id, amount: 500 }] },
      owner,
      db
    )

    expect((await db.sales.get(first.sale.id))!.balance_due).toBe(0)
    expect((await db.sales.get(second.sale.id))!.balance_due).toBe(1000)
    expect(await customerOutstanding(c.id, db)).toBe(1000)
  })

  it('over-payment becomes customer advance and the books still balance', async () => {
    const v = await stock(db, 'Advance Mat', 100, 10)
    await createCustomer({ name: 'Overpayer', phone: '9000000002' }, owner, db)
    const c = (await db.customers.toArray()).find((x) => x.name === 'Overpayer')!

    const { sale } = await postSale({ customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, sale_type: 'wholesale', invoice_format: 'detailed_invoice', items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 100 }], payment_lines: [] }, owner, db)

    const payment = await recordCustomerCollection(
      { customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, amount: 500, payment_method: 'cash', allocations: [{ sale_id: sale.id, amount: 100 }] },
      owner,
      db
    )

    expect(payment.amount).toBe(500)
    expect(await customerOutstanding(c.id, db)).toBe(0)
    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
  })

  it('refuses an allocation larger than the bill', async () => {
    const v = await stock(db, 'Tiny Mat', 100, 5)
    await createCustomer({ name: 'Small Bill', phone: '9000000003' }, owner, db)
    const c = (await db.customers.toArray()).find((x) => x.name === 'Small Bill')!
    const { sale } = await postSale({ customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, sale_type: 'wholesale', invoice_format: 'detailed_invoice', items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 100 }], payment_lines: [] }, owner, db)

    await expect(
      recordCustomerCollection(
        { customer_id: c.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, amount: 500, payment_method: 'cash', allocations: [{ sale_id: sale.id, amount: 500 }] },
        owner,
        db
      )
    ).rejects.toThrow()
  })
})

// ------------------------------------------------------------ counter stock

describe('Front counter: give goods, then settle', () => {
  it('stock moves shop -> counter without ever being double counted', async () => {
    const v = await stock(db, 'Counter Rug', 1000, 20)
    const counter = await createCounterLocation({ name: 'Market Stall', code: 'CTR-1', stock_mode: 'independent' }, owner, db).then((r) => ({ id: r.locationId }))

    await dispatchTransfer(
      { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: counter.id, items: [{ variant_id: v.id, qty: 5, unit: 'piece' }] },
      owner,
      db
    )

    const shop = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === SYSTEM_IDS.MAIN_SHOP_LOC).first()
    const atCounter = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === counter.id).first()

    expect(shop!.sellable_qty).toBe(15)
    expect(atCounter!.in_transit_qty).toBe(5)
    expect(shop!.sellable_qty + atCounter!.sellable_qty + atCounter!.in_transit_qty).toBe(20)
  })

  it('receipt turns in-transit into sellable at the counter only', async () => {
    const v = await stock(db, 'Receipt Rug', 1000, 10)
    const counter = await createCounterLocation({ name: 'Stall B', code: 'CTR-B', stock_mode: 'independent' }, owner, db).then((r) => ({ id: r.locationId }))
    const transfer = await dispatchTransfer(
      { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: counter.id, items: [{ variant_id: v.id, qty: 4, unit: 'piece' }] },
      owner,
      db
    )
    const items = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
    await receiveTransfer({ transfer_id: transfer.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) }, owner, db)

    const atCounter = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === counter.id).first()
    expect(atCounter!.sellable_qty).toBe(4)
    expect(atCounter!.in_transit_qty).toBe(0)
  })

  it('a salary-free full cycle: give 5, sell 2, 3 left, sale booked at the counter', async () => {
    const v = await stock(db, 'Cycle Rug', 1000, 20)
    const counter = await createCounterLocation({ name: 'Stall C', code: 'CTR-C', stock_mode: 'independent' }, owner, db).then((r) => ({ id: r.locationId }))

    const transfer = await dispatchTransfer(
      { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: counter.id, items: [{ variant_id: v.id, qty: 5, unit: 'piece' }] },
      owner,
      db
    )
    const items = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
    await receiveTransfer({ transfer_id: transfer.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) }, owner, db)

    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: counter.id,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 1000 }],
        payment_lines: [{ method: 'cash', amount: 2000 }],
      },
      owner,
      db
    )

    expect(sale.grand_total).toBe(2000)

    const atCounter = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === counter.id).first()
    const shop = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === SYSTEM_IDS.MAIN_SHOP_LOC).first()
    expect(atCounter!.sellable_qty).toBe(3)
    expect(shop!.sellable_qty).toBe(15)

    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
    expect((await verifyAllJournalsBalanced(db)).allBalanced).toBe(true)
  })

  it('cannot sell at a counter more than it holds', async () => {
    const v = await stock(db, 'Limited Rug', 500, 10)
    const counter = await createCounterLocation({ name: 'Stall D', code: 'CTR-D', stock_mode: 'independent' }, owner, db).then((r) => ({ id: r.locationId }))
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!

    await expect(
      postSale(
        {
          customer_id: walkin.id,
          location_id: counter.id,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 500 }],
          payment_lines: [{ method: 'cash', amount: 500 }],
        },
        owner,
        db
      )
    ).rejects.toThrow()
  })

  it('a second delivery to the same counter adds to what is already there', async () => {
    const v = await stock(db, 'Restock Rug', 400, 30)
    const counter = await createCounterLocation({ name: 'Stall E', code: 'CTR-E', stock_mode: 'independent' }, owner, db).then((r) => ({ id: r.locationId }))

    for (const qty of [5, 3]) {
      const t = await dispatchTransfer(
        { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: counter.id, items: [{ variant_id: v.id, qty, unit: 'piece' }] },
        owner,
        db
      )
      const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
      await receiveTransfer({ transfer_id: t.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) }, owner, db)
    }

    const atCounter = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === counter.id).first()
    const shop = await db.stock_balances.where('variant_id').equals(v.id).filter((b) => b.location_id === SYSTEM_IDS.MAIN_SHOP_LOC).first()
    expect(atCounter!.sellable_qty).toBe(8)
    expect(shop!.sellable_qty).toBe(22)
  })
})
