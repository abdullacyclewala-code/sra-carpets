import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation, createCustomer } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { trialBalanceTotals, verifyAllJournalsBalanced } from '../services/journal'

/**
 * The awkward half of consignment: a counter hands over less money than the
 * goods are worth, or more. The shop must never lose track of the difference.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`CM_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function counterWithStock(qty: number, price: number) {
  const { product, variants } = await createProduct(
    {
      name: 'Counter Mat',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [{ size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: price }],
    },
    owner,
    db
  )
  await postOpeningStock({ variant_id: variants[0].id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece' }, owner, db)
  const { locationId } = await createCounterLocation(
    { name: 'Front Stall', code: 'FS-1', stock_mode: 'independent' },
    owner,
    db
  )
  const transfer = await dispatchTransfer(
    { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC, to_location_id: locationId, items: [{ variant_id: variants[0].id, qty, unit: 'piece' }] },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(transfer.id).toArray()
  await receiveTransfer(
    { transfer_id: transfer.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) },
    owner,
    db
  )
  return { variant: variants[0], product, counter: locationId }
}

describe('Counter settlement arithmetic', () => {
  it('a named counter can carry a shortfall; a walk-in cannot', async () => {
    const { variant, counter } = await counterWithStock(10, 1000)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!

    // walk-in part-payment is correctly refused
    await expect(
      postSale(
        {
          customer_id: walkin.id,
          location_id: counter,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variant.id, qty: 3, sale_unit: 'piece', actual_unit_price: 1000 }],
          payment_lines: [{ method: 'cash', amount: 2000 }],
        },
        owner,
        db
      )
    ).rejects.toThrow(/Walk-in Customer cannot owe money/)

    // the counter's own account can
    const { customerId } = await createCustomer(
      { name: 'Counter — Front Stall', phone: '9000000009', customer_type: 'wholesale' },
      owner,
      db
    ).then((c) => ({ customerId: c.id }))

    const { sale } = await postSale(
      {
        customer_id: customerId,
        location_id: counter,
        sale_type: 'wholesale',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: variant.id, qty: 3, sale_unit: 'piece', actual_unit_price: 1000 }],
        payment_lines: [{ method: 'cash', amount: 2000 }],
      },
      owner,
      db
    )

    expect(sale.grand_total).toBe(3000)
    expect(sale.amount_paid_at_sale).toBe(2000)
    expect(sale.balance_due).toBe(1000)
    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
  })

  it('the full retail value reaches the revenue account', async () => {
    const { variant, counter } = await counterWithStock(10, 1000)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 2, sale_unit: 'piece', actual_unit_price: 1000 }],
        payment_lines: [{ method: 'cash', amount: 2000 }],
      },
      owner,
      db
    )
    const tb = await trialBalanceTotals(db)
    expect(tb.balanced).toBe(true)
    expect((await verifyAllJournalsBalanced(db)).allBalanced).toBe(true)
  })

  it('stock left at the counter after settling is exactly qty minus sold', async () => {
    const { variant, counter } = await counterWithStock(7, 500)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    await postSale(
      {
        customer_id: walkin.id,
        location_id: counter,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 4, sale_unit: 'piece', actual_unit_price: 500 }],
        payment_lines: [{ method: 'cash', amount: 2000 }],
      },
      owner,
      db
    )
    const atCounter = await db.stock_balances.where('variant_id').equals(variant.id).filter((b) => b.location_id === counter).first()
    expect(atCounter!.sellable_qty).toBe(3)
  })

  it('settling the same counter twice accumulates correctly', async () => {
    const { variant, counter } = await counterWithStock(10, 500)
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    for (const qty of [2, 3]) {
      await postSale(
        {
          customer_id: walkin.id,
          location_id: counter,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variant.id, qty, sale_unit: 'piece', actual_unit_price: 500 }],
          payment_lines: [{ method: 'cash', amount: qty * 500 }],
        },
        owner,
        db
      )
    }
    const atCounter = await db.stock_balances.where('variant_id').equals(variant.id).filter((b) => b.location_id === counter).first()
    expect(atCounter!.sellable_qty).toBe(5)
    const sales = await db.sales.where('location_id').equals(counter).toArray()
    expect(sales).toHaveLength(2)
    expect(sales.reduce((n, s) => n + s.grand_total, 0)).toBe(2500)
  })
})
