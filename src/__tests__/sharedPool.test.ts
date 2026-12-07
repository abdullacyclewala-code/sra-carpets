import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation, createStockPool } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { postSale } from '../services/sales'
import { verifyAllJournalsBalanced, trialBalanceTotals } from '../services/journal'

/**
 * A shared pool is for two counters that genuinely sell from one physical pile
 * of goods — for example two stalls next to the shop drawing off the same
 * shelf. The pile is counted once, every sale still records which counter made
 * it, and neither counter may sell more than the pile holds.
 *
 * This is deliberately the *unusual* case. A counter that keeps its own stock
 * is the normal one and is covered in counterCost.test.ts.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`pool_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

async function stockShop(qty: number, cost: number) {
  const { variants } = await createProduct(
    {
      name: 'Pool Rug',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        { size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1500 },
      ],
    },
    owner,
    db
  )
  await postOpeningStock(
    {
      variant_id: variants[0].id,
      location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      qty,
      unit: 'piece',
      unit_cost: cost,
    },
    owner,
    db
  )
  return variants[0]
}

async function twoCountersSharing(poolId: string) {
  const a = await createCounterLocation(
    { name: 'Counter A', code: 'CA', stock_mode: 'shared_pool', stock_pool_id: poolId },
    owner,
    db
  )
  const b = await createCounterLocation(
    { name: 'Counter B', code: 'CB', stock_mode: 'shared_pool', stock_pool_id: poolId },
    owner,
    db
  )
  return { a: a.locationId, b: b.locationId }
}

async function sendToPool(variantId: string, qty: number, intoLocationId: string) {
  const t = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: intoLocationId,
      items: [{ variant_id: variantId, qty, unit: 'piece' }],
    },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
  await receiveTransfer(
    {
      transfer_id: t.id,
      lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })),
    },
    owner,
    db
  )
}

async function sell(variantId: string, at: string, qty: number, price = 1500) {
  const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
  return postSale(
    {
      customer_id: walkin.id,
      location_id: at,
      sale_type: 'retail',
      invoice_format: 'cash_memo',
      items: [{ variant_id: variantId, qty, sale_unit: 'piece', actual_unit_price: price }],
      payment_lines: [{ method: 'cash', amount: qty * price }],
    },
    owner,
    db
  )
}

describe('shared pool', () => {
  it('counts one pile once, however many counters draw on it', async () => {
    const variant = await stockShop(10, 1000)
    const poolId = await createStockPool({ name: 'Front pile' }, owner, db)
    const { a } = await twoCountersSharing(poolId)

    await sendToPool(variant.id, 10, a)

    const balances = await db.stock_balances.toArray()
    // the goods live in the pool, not at either counter
    const poolRow = balances.find((b) => b.holder_key === `pool:${poolId}`)
    expect(poolRow?.sellable_qty).toBe(10)
    expect(balances.filter((b) => b.holder_key.startsWith('loc:') && b.sellable_qty > 0)).toHaveLength(0)
  })

  it('both counters can sell from the same pile, and stock falls once', async () => {
    const variant = await stockShop(10, 1000)
    const poolId = await createStockPool({ name: 'Front pile' }, owner, db)
    const { a, b } = await twoCountersSharing(poolId)
    await sendToPool(variant.id, 10, a)

    await sell(variant.id, a, 3)
    await sell(variant.id, b, 4)

    const poolRow = (await db.stock_balances.toArray()).find((x) => x.holder_key === `pool:${poolId}`)
    expect(poolRow?.sellable_qty).toBe(3) // 10 − 3 − 4, deducted once

    // both sales exist and each names the counter that made it
    const sales = await db.sales.toArray()
    expect(sales).toHaveLength(2)
    expect(new Set(sales.map((s) => s.location_id))).toEqual(new Set([a, b]))
    expect(sales.reduce((n, s) => n + s.grand_total, 0)).toBe(3 * 1500 + 4 * 1500)
  })

  it('neither counter can sell more than the pile holds', async () => {
    const variant = await stockShop(10, 1000)
    const poolId = await createStockPool({ name: 'Front pile' }, owner, db)
    const { a, b } = await twoCountersSharing(poolId)
    await sendToPool(variant.id, 10, a)
    await sell(variant.id, a, 3)
    await sell(variant.id, b, 4)

    await expect(sell(variant.id, b, 5)).rejects.toThrow(/Only 3 available/)
    expect(await db.sales.count()).toBe(2)
  })

  it('the pile is valued and reported once, not once per counter', async () => {
    const variant = await stockShop(10, 1000)
    const poolId = await createStockPool({ name: 'Front pile' }, owner, db)
    const { a } = await twoCountersSharing(poolId)
    await sendToPool(variant.id, 10, a)

    const lots = await db.stock_lots.where('holder_key').equals(`pool:${poolId}`).toArray()
    expect(lots.reduce((n, l) => n + l.remaining_qty, 0)).toBe(10)
    expect(lots[0].unit_cost).toBe(1000)
  })

  it('keeps the books balanced', async () => {
    const variant = await stockShop(10, 1000)
    const poolId = await createStockPool({ name: 'Front pile' }, owner, db)
    const { a, b } = await twoCountersSharing(poolId)
    await sendToPool(variant.id, 10, a)
    await sell(variant.id, a, 3)
    await sell(variant.id, b, 4)

    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    const tb = await trialBalanceTotals(db)
    expect(Math.abs(tb.debit - tb.credit)).toBeLessThan(0.005)
  })
})

describe('goods taken from the shop at a decided price', () => {
  it('moves stock out of the shop and books the shop margin once', async () => {
    // The owner's real case: a counter brings a customer to the shop, takes the
    // goods from the shop shelf, and owes the shop the decided price.
    const variant = await stockShop(10, 1000)
    const { locationId: counter } = await createCounterLocation(
      { name: 'Dadar', code: 'DDR', stock_mode: 'independent' },
      owner,
      db
    )

    // take 4 from the shop at a decided 1250 each
    const t = await dispatchTransfer(
      {
        from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        to_location_id: counter,
        items: [{ variant_id: variant.id, qty: 4, unit: 'piece', counter_unit_cost: 1250 }],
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

    // the shop no longer holds those four
    const shopLots = await db.stock_lots.where('holder_key').equals(`loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`).toArray()
    expect(shopLots.reduce((n, l) => n + l.remaining_qty, 0)).toBe(6)

    // the counter now owes the shop 4 × 1250
    const counterLots = await db.stock_lots.where('holder_key').equals(`loc:${counter}`).toArray()
    expect(counterLots[0].unit_cost).toBe(1250)
    const counterValue = counterLots.reduce((n, l) => n + l.remaining_qty * (l.unit_cost ?? 0), 0)
    expect(counterValue).toBe(5000)
  })
})

/**
 * A pool is one pile, so the price a counter is charged has to be the price of
 * the goods actually in that pile. Two counters sharing one pile at two
 * different prices would let one counter's sale consume the other's cheaper
 * layer — the shop would silently lose the difference. This proves the guard.
 */
describe('one pile means one price', () => {
  it('refuses to put the same variant into one pool at two different counter prices', async () => {
    const variant = await stockShop(10, 1000)
    const { createStockPool } = await import('../services/catalog')
    const poolId = (await createStockPool({ name: 'Nearby pile' } as never, owner, db)) as unknown as string
    const a = await createCounterLocation(
      { name: 'Counter A', code: 'CA', stock_mode: 'shared_pool', stock_pool_id: poolId },
      owner,
      db
    )
    const b = await createCounterLocation(
      { name: 'Counter B', code: 'CB', stock_mode: 'shared_pool', stock_pool_id: poolId },
      owner,
      db
    )
    const send = async (loc: string, price: number) => {
      const t = await dispatchTransfer(
        {
          from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          to_location_id: loc,
          items: [{ variant_id: variant.id, qty: 1, unit: 'piece', counter_unit_cost: price }],
        },
        owner,
        db
      )
      const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
      await receiveTransfer(
        {
          transfer_id: t.id,
          lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })),
        },
        owner,
        db
      )
    }
    await send(a.locationId, 1100)
    await expect(send(b.locationId, 1400)).rejects.toThrow(/one price|already in this shared pile/i)
    // the same price is fine
    await send(b.locationId, 1100)
  })
})

describe('at-cost goods into a pool stay ordinary FIFO', () => {
  it('allows a second purchase at a different shop cost to join the same pile', async () => {
    const variant = await stockShop(5, 1000)
    const poolId = (await createStockPool({ name: 'Nearby pile' } as never, owner, db)) as unknown as string
    const a = await createCounterLocation(
      { name: 'Counter A', code: 'CA', stock_mode: 'shared_pool', stock_pool_id: poolId },
      owner,
      db
    )
    const sendAtCost = async () => {
      const t = await dispatchTransfer(
        {
          from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          to_location_id: a.locationId,
          items: [{ variant_id: variant.id, qty: 1, unit: 'piece' }],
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
    }
    await sendAtCost()
    // the shop buys more of the same item at a higher price — normal, allowed
    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 5, unit: 'piece', unit_cost: 1100 },
      owner,
      db
    )
    await expect(sendAtCost()).resolves.toBeUndefined()
  })
})
